/**
 * HTTP routes behind the two browser surfaces.
 *
 * The device page polls `/state`, the settings section writes `/settings`, and
 * both call the same operations the agent tools use (`lib/actions.js`), so the
 * page can never do something the model cannot, and vice versa.
 *
 * Authentication is not invented here: `connection.requestRejection()` is the
 * Host's single authority on origin and cookie checks, exactly like every other
 * management page in the product.
 *
 * @module dsh-android-forge/lib/routes
 */

import { createReadStream } from 'node:fs'
import path from 'node:path'

/** Largest accepted request body: a settings patch or an adb command line. */
const MAX_BODY_BYTES = 512 * 1024

/**
 * Upload bodies are base64 JSON: a 16 MiB file becomes ~21.4 MiB of base64, so
 * this route gets its own ceiling. Keep in sync with `UPLOAD_MAX_BYTES` in
 * client.js and the check in actions.js.
 */
const FILE_BODY_BYTES = 24 * 1024 * 1024

/** Sections a settings write may target; anything else is a client bug. */
const SETTINGS_SECTIONS = new Set(['paths', 'emulator', 'defaults', 'build', 'screenshots', 'ui', 'stream', 'control', 'toolchains', 'signing'])

/** Route prefix, resolved against the document by the client. */
export const ROUTE_PREFIX = '/dsh-android-forge'

/** Boundary token for the MJPEG live stream. */
const MJPEG_BOUNDARY = 'dsh-android-forge-frame'

/** Rejection status for a request the Host connection does not trust. */
function rejectionOf(ctx, request) {
  try {
    const connection = ctx.get('connection')
    if (connection === undefined || typeof connection.requestRejection !== 'function') return undefined
    return connection.requestRejection(request)
  } catch {
    return undefined
  }
}

/** Write a small JSON response. */
function sendJson(response, status, value) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.end(`${JSON.stringify(value)}\n`)
}

/** Reject a method the route does not serve. */
function methodNotAllowed(response, allowed) {
  response.statusCode = 405
  response.setHeader('allow', allowed.join(', '))
  response.setHeader('content-type', 'text/plain; charset=utf-8')
  response.end(`只接受 ${allowed.join(' / ')}。`)
}

/**
 * Build an attachment header with an ASCII fallback and the real UTF-8 name.
 * Kept in one place so HEAD and GET answer with the same filename.
 */
function dispositionFor(name) {
  const ascii = String(name ?? '').replace(/[^\x20-\x7E]+/g, '_').replace(/["\\]/g, '_') || 'download.bin'
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(String(name ?? 'download.bin'))}`
}

/**
 * Collect and parse a bounded JSON request body.
 *
 * `maxBytes` is per route: settings and adb commands stay small, while the
 * file upload route carries base64 and needs a much larger ceiling. Oversize
 * bodies are drained instead of destroying the socket, so the client actually
 * receives the 413/400 answer rather than a bare ECONNRESET.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {{ maxBytes?: number }} [options]
 */
async function readJsonBody(request, options = {}) {
  const limit = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_BODY_BYTES
  const declared = Number(request.headers?.['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > limit) {
    request.resume()
    throw Object.assign(new Error('请求体过大。'), { code: 'body/too-large', status: 413 })
  }
  const chunks = []
  let bytes = 0
  const buffer = await new Promise((resolve, reject) => {
    let settled = false
    request.on('data', chunk => {
      if (settled) return
      bytes += chunk.length
      if (bytes > limit) {
        settled = true
        // Drain the rest so the response can be written on a live socket.
        request.resume()
        reject(Object.assign(new Error('请求体过大。'), { code: 'body/too-large', status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks))
    })
    request.on('error', error => {
      if (!settled) {
        settled = true
        reject(error)
      }
    })
    request.on('aborted', () => {
      if (!settled) {
        settled = true
        reject(Object.assign(new Error('请求被中断。'), { code: 'body/aborted' }))
      }
    })
  })
  const raw = buffer.toString('utf8').trim()
  if (raw === '') return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON。'), { code: 'body/invalid' })
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
}

/**
 * Build every route.
 *
 * @param {{
 *   ctx: any,
 *   settings: any,
 *   env: any,
 *   devices: any,
 *   tasks: any,
 *   actions: any,
 *   avd: any,
 *   external: any,
 *   streamer: any,
 *   logger?: { warn?: (message: string) => void },
 * }} options
 */
export function createRoutes(options) {
  const { ctx, settings, env, devices, tasks, actions, avd, emulator, external, streamer, files } = options
  const logger = options.logger ?? {}

  /** Shared guard: trust, method, and uniform error reporting. */
  function handle(methods, work) {
    return (request, response) => {
      const rejected = rejectionOf(ctx, request)
      if (rejected !== undefined) {
        response.statusCode = rejected
        response.end()
        return
      }
      if (!methods.includes(request.method)) {
        methodNotAllowed(response, methods)
        return
      }
      Promise.resolve()
        .then(() => work(request, response))
        .catch(error => {
          const code = /** @type {any} */ (error)?.code
          if (response.headersSent) {
            response.destroy()
            return
          }
          if (code === 'body/too-large') {
            sendJson(response, 413, { ok: false, code, error: /** @type {any} */ (error).message })
            return
          }
          if (code === 'body/invalid') {
            sendJson(response, 400, { ok: false, code, error: /** @type {any} */ (error).message })
            return
          }
          logger.warn?.(`android-forge: route failed: ${String(error)}`)
          sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        })
    }
  }

  return [
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/state`,
      handler: handle(['GET', 'HEAD'], async (request, response) => {
        if (request.method === 'HEAD') {
          response.statusCode = 200
          response.setHeader('content-type', 'application/json; charset=utf-8')
          response.end()
          return
        }
        const url = new URL(request.url ?? '/', 'http://localhost')
        const refresh = url.searchParams.get('refresh') === '1'
        sendJson(response, 200, await actions.state({ refresh }))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/settings`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        const section = typeof body.section === 'string' ? body.section : ''
        const patch = typeof body.patch === 'object' && body.patch !== null ? body.patch : undefined
        if (patch === undefined) {
          sendJson(response, 400, { ok: false, code: 'settings/no-patch', error: '需要给出要修改的字段（patch）。' })
          return
        }
        if (section !== '' && !SETTINGS_SECTIONS.has(section)) {
          sendJson(response, 400, { ok: false, code: 'settings/unknown-section', error: `不认识的设置分组「${section}」。` })
          return
        }
        try {
          const next = section === ''
            ? await settings.update(patch)
            : await settings.updateSection(section, patch)
          env.invalidate()
          devices.refresh()
          sendJson(response, 200, { ok: true, settings: next })
        } catch (error) {
          sendJson(response, 400, {
            ok: false,
            code: 'settings/rejected',
            error: error instanceof Error ? error.message : String(error),
            settings: settings.get(),
          })
        }
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/probe`,
      handler: handle(['POST'], async (_request, response) => {
        env.invalidate()
        devices.refresh()
        sendJson(response, 200, await actions.state({ refresh: true }))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/device`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        const result = await actions.deviceAction(body)
        sendJson(response, 200, result)
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/avd`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        const action = String(body.action ?? '')
        if (action === 'create') {
          sendJson(response, 200, await actions.createAvd(body))
          return
        }
        if (action === 'profiles') {
          const profiles = await avd.deviceProfiles({ refresh: body.refresh === true })
          // The AVD component can be disabled; its proxy answers with
          // `{ ok:false, message }` instead of an array. Do not report that as
          // a successful empty profile list.
          if (!Array.isArray(profiles)) {
            sendJson(response, 200, profiles)
            return
          }
          sendJson(response, 200, { ok: true, profiles })
          return
        }
        if (action === 'images') {
          const report = await env.probe({ refresh: body.refresh === true })
          sendJson(response, 200, { ok: true, images: report.sdk.systemImages })
          return
        }
        if (action === 'list') {
          const report = await env.probe({ refresh: body.refresh === true })
          const snapshot = await devices.snapshot({ refresh: body.refresh === true })
          sendJson(response, 200, {
            ok: true,
            avds: report.avds.map(record => ({
              ...record,
              running: snapshot.devices.some(device => device.kind === 'avd' && device.avdName === record.name && device.status !== 'stopped'),
            })),
          })
          return
        }
        const name = String(body.avd ?? body.name ?? '').trim()
        if (name === '') {
          sendJson(response, 400, { ok: false, code: 'avd/no-name', error: '需要给出 AVD 名称。' })
          return
        }
        if (action === 'delete') {
          sendJson(response, 200, await avd.delete({ name }))
          return
        }
        if (action === 'wipe') {
          const result = await avd.wipe({ name })
          devices.refresh()
          sendJson(response, 200, result)
          return
        }
        if (action === 'config') {
          sendJson(response, 200, await avd.config({ name }))
          return
        }
        if (action === 'config-set') {
          const changes = body.config !== null && typeof body.config === 'object' ? body.config : {}
          const result = await avd.updateConfig({ name, changes })
          if (result.ok === true) devices.refresh()
          sendJson(response, 200, result)
          return
        }
        if (action === 'snapshots') {
          sendJson(response, 200, await emulator.snapshots({ avd: name }))
          return
        }
        if (action === 'snapshot-save' || action === 'snapshot-load' || action === 'snapshot-delete') {
          const snapshot = String(body.snapshot ?? '').trim()
          if (snapshot === '') {
            sendJson(response, 400, { ok: false, code: 'avd/no-snapshot', error: '需要给出快照名 snapshot。' })
            return
          }
          const target = { avd: name, name: snapshot }
          const result = action === 'snapshot-save'
            ? await emulator.snapshotSave(target)
            : action === 'snapshot-load'
              ? await emulator.snapshotLoad(target)
              : await emulator.snapshotDelete(target)
          sendJson(response, 200, result)
          return
        }
        sendJson(response, 400, { ok: false, code: 'avd/unknown-action', error: `不认识的操作「${action}」。` })
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/external`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        const action = String(body.action ?? 'connect')
        if (action === 'connect') {
          sendJson(response, 200, await actions.connectExternal(body))
          return
        }
        if (action === 'start') {
          sendJson(response, 200, await actions.startExternal(body))
          return
        }
        if (action === 'stop') {
          const snapshot = await devices.snapshot()
          const record = snapshot.external.find(entry => entry.id === body.id)
          if (record === undefined) {
            sendJson(response, 404, { ok: false, message: `没有找到外部模拟器「${body.id ?? ''}」。` })
            return
          }
          const result = await external.stop(record)
          devices.refresh()
          sendJson(response, 200, result)
          return
        }
        sendJson(response, 400, { ok: false, message: `不认识的操作「${action}」。` })
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/task`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        const action = String(body.action ?? 'get')
        const id = String(body.id ?? '')
        if (action === 'list') {
          sendJson(response, 200, { ok: true, tasks: tasks.list({ limit: 20 }) })
          return
        }
        if (id === '') {
          sendJson(response, 400, { ok: false, code: 'task/no-id', error: '需要给出任务 id。' })
          return
        }
        if (action === 'cancel') {
          const cancelled = tasks.cancel(id)
          const task = tasks.get(id)
          if (cancelled !== true) {
            sendJson(response, 200, {
              ok: false,
              code: 'task/not-cancelable',
              error: '任务已经结束或不存在，取消不了。',
              task,
            })
            return
          }
          sendJson(response, 200, { ok: true, task })
          return
        }
        if (action === 'wait') {
          const task = await tasks.wait(id, { timeoutMs: Number.isFinite(body.timeoutMs) ? body.timeoutMs : 30_000 })
          sendJson(response, 200, { ok: task !== undefined, task })
          return
        }
        const task = tasks.get(id)
        if (task === undefined) {
          sendJson(response, 404, { ok: false, code: 'task/missing', error: '没有这个任务。' })
          return
        }
        sendJson(response, 200, { ok: true, task })
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/adb`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.adbCommand(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/shot`,
      handler: handle(['GET', 'HEAD'], async (request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const id = url.searchParams.get('id') ?? ''
        const cached = id === '' ? undefined : actions.shotFor(id)
        if (cached === undefined || !Buffer.isBuffer(cached.png) || cached.png.length === 0) {
          sendJson(response, 404, { ok: false, code: 'shot/missing', error: '没有这个设备的截图。' })
          return
        }
        response.statusCode = 200
        response.setHeader('content-type', 'image/png')
        response.setHeader('cache-control', 'no-store')
        response.setHeader('content-length', String(cached.png.length))
        if (request.method === 'HEAD') {
          response.end()
          return
        }
        response.end(cached.png)
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/frame`,
      handler: handle(['GET', 'HEAD'], async (request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const id = url.searchParams.get('id') ?? ''
        const resolved = id === '' ? { ok: false, message: '需要给出设备 id。' } : await actions.liveDevice(id)
        if (resolved.ok !== true) {
          sendJson(response, 404, { ok: false, code: 'stream/no-device', error: resolved.message })
          return
        }
        if (streamer === undefined) {
          sendJson(response, 503, { ok: false, code: 'stream/unavailable', error: '画面流不可用。' })
          return
        }
        let frame = streamer.frame(resolved.serial)
        if (frame === undefined && typeof streamer.watch === 'function') {
          // A stalled or stopped pump has no frame; the static fallback must be
          // able to wake it up, otherwise the button can only ever 404.
          streamer.watch(resolved.serial)
          const deadline = Date.now() + 2_500
          while (frame === undefined && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 80))
            frame = streamer.frame(resolved.serial)
          }
          streamer.unwatch(resolved.serial)
        }
        if (frame === undefined) {
          sendJson(response, 404, { ok: false, code: 'stream/no-frame', error: '这个设备现在没有画面帧。' })
          return
        }
        response.statusCode = 200
        // Frames are PNG unless the host compressed them with ffmpeg.
        response.setHeader('content-type', frame.mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png')
        response.setHeader('cache-control', 'no-store')
        response.setHeader('content-length', String(frame.buffer.length))
        response.setHeader('x-frame-at', String(frame.at))
        if (request.method === 'HEAD') {
          response.end()
          return
        }
        response.end(frame.buffer)
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/stream-status`,
      handler: handle(['GET'], async (request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const id = url.searchParams.get('id') ?? ''
        const resolved = id === '' ? { ok: false, message: '需要给出设备 id。' } : await actions.liveDevice(id)
        if (resolved.ok !== true) {
          sendJson(response, 200, { ok: false, code: 'stream/no-device', active: false, fps: 0, error: resolved.message })
          return
        }
        const status = streamer === undefined
          ? { active: false, fps: 0, error: '画面流不可用。' }
          : streamer.status(resolved.serial)
        sendJson(response, 200, { ok: true, serial: resolved.serial, ...status })
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/stream`,
      handler: handle(['GET'], async (request, response) => {
        if (streamer === undefined) {
          sendJson(response, 503, { ok: false, code: 'stream/unavailable', error: '画面流不可用。' })
          return
        }
        const url = new URL(request.url ?? '/', 'http://localhost')
        const id = url.searchParams.get('id') ?? ''
        if (typeof streamer.supported === 'function' && streamer.supported() !== true) {
          sendJson(response, 503, { ok: false, code: 'stream/no-adb', error: '没有可用的 adb，无法取实时画面。' })
          return
        }
        const resolved = id === '' ? { ok: false, message: '需要给出设备 id。' } : await actions.liveDevice(id)
        if (resolved.ok !== true) {
          sendJson(response, 409, { ok: false, code: 'stream/no-device', error: resolved.message ?? '设备不可用。' })
          return
        }
        const serial = resolved.serial
        const watching = streamer.watch(serial)
        if (watching === undefined) {
          sendJson(response, 409, { ok: false, code: 'stream/no-device', error: '设备不可用。' })
          return
        }
        response.statusCode = 200
        response.setHeader('content-type', `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`)
        response.setHeader('cache-control', 'no-store, no-cache, must-revalidate')
        response.setHeader('pragma', 'no-cache')
        response.setHeader('connection', 'keep-alive')
        response.setHeader('x-content-type-options', 'nosniff')
        if (typeof response.flushHeaders === 'function') response.flushHeaders()
        let closed = false
        let lastSent = 0
        let blocked = false
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(timer)
          streamer.unwatch(serial)
          try {
            response.end()
          } catch {
            /* the socket is already gone */
          }
        }
        const timer = setInterval(() => {
          if (closed) return
          const frame = streamer.frame(serial)
          if (frame === undefined || frame.at <= lastSent) return
          if (blocked) return
          lastSent = frame.at
          try {
            response.write(`--${MJPEG_BOUNDARY}\r\ncontent-type: ${frame.mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png'}\r\ncontent-length: ${frame.buffer.length}\r\nx-frame-at: ${frame.at}\r\n\r\n`)
            const drained = response.write(frame.buffer)
            response.write('\r\n')
            if (drained === false) {
              // Slow client: skip frames until the socket drains.
              blocked = true
              response.once('drain', () => { blocked = false })
            }
          } catch {
            cleanup()
          }
        }, 60)
        timer.unref?.()
        request.on('close', cleanup)
        request.on('aborted', cleanup)
        response.on('close', cleanup)
        response.on('error', cleanup)
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/control`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.input(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/ui`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.uiBoxes(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/toolchain`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.toolchainAction(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/debug`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.debugAction(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/tests`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.testAction(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/files`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request, { maxBytes: FILE_BODY_BYTES })
        sendJson(response, 200, await actions.fileAction(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/file`,
      handler: handle(['GET', 'HEAD'], async (request, response) => {
        if (files === undefined) {
          sendJson(response, 503, { ok: false, code: 'files/unavailable', error: '文件管理不可用。' })
          return
        }
        const url = new URL(request.url ?? '/', 'http://localhost')
        // `liveDevice` takes a reference, not an object: passing `{ id }` here
        // made every download resolve the literal string "[object Object]".
        const target = await actions.liveDevice(url.searchParams.get('id') ?? '')
        if (target.ok !== true) {
          sendJson(response, 404, { ok: false, code: 'files/no-device', error: target.message })
          return
        }
        const remote = url.searchParams.get('path') ?? ''
        if (remote.trim() === '') {
          sendJson(response, 400, { ok: false, code: 'files/no-path', error: '需要给出设备上的文件路径。' })
          return
        }
        const remoteName = path.basename(remote.replace(/\/+$/, ''))
        // One stat serves both methods: HEAD needs the size, GET needs to
        // refuse a directory before pulling it, and the device-side name is
        // the correct download filename (Windows `path.basename` also splits
        // on `\`, which is a legal character on the device).
        const info = await files.stat({ serial: target.serial, path: remote })
        if (info.ok !== true) {
          sendJson(response, 404, { ok: false, code: 'files/stat-failed', error: info.message ?? '设备上找不到这个文件。' })
          return
        }
        const entry = info.entry ?? {}
        if (entry.type === 'dir') {
          sendJson(response, 400, { ok: false, code: 'files/not-a-file', error: `「${remote}」是目录，不能当成一个文件下载。` })
          return
        }
        const deviceName = String(entry.name ?? '').trim() || remoteName || 'download.bin'
        // A HEAD must not pull the whole file: the stat above already has its size.
        if (request.method === 'HEAD') {
          const bytes = Number(entry.bytes ?? entry.size ?? 0) || 0
          response.statusCode = 200
          response.setHeader('content-type', 'application/octet-stream')
          response.setHeader('content-length', String(bytes))
          response.setHeader('content-disposition', dispositionFor(deviceName))
          response.end()
          return
        }
        const pulled = await files.pullToTemp({ serial: target.serial, remote, nameHint: path.basename(remote) })
        if (pulled.ok !== true) {
          sendJson(response, 404, { ok: false, code: 'files/pull-failed', error: pulled.message ?? '下载失败。' })
          return
        }
        const name = deviceName
        response.statusCode = 200
        response.setHeader('content-type', 'application/octet-stream')
        response.setHeader('content-length', String(pulled.bytes ?? 0))
        // RFC 6266/5987: keep an ASCII fallback plus the real UTF-8 name, so a
        // Chinese filename is saved as Chinese instead of percent escapes.
        response.setHeader('content-disposition', dispositionFor(name))
        const stream = createReadStream(pulled.path)
        stream.on('error', () => {
          pulled.cleanup?.()
          response.destroy()
        })
        response.on('close', () => { pulled.cleanup?.() })
        stream.pipe(response)
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/signing`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.signingAction(body))
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/perf`,
      handler: handle(['POST'], async (request, response) => {
        const body = await readJsonBody(request)
        sendJson(response, 200, await actions.perfAction(body))
      }),
    },
  ]
}


