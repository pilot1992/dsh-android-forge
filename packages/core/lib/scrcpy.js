/**
 * scrcpy-server control backend: real MotionEvents over a socket.
 *
 * `adb shell input motionevent` starts a Java process per event (~20 ms on the
 * device) and cannot express multi-touch. scrcpy's server injects
 * `MotionEvent`s through `InputManager` from one long-lived process: each touch
 * is one 32-byte write, scroll is a 21-byte message, and up to ten pointers are
 * supported. This module runs that server with `video=false audio=false`, so no
 * video socket or decoder is involved.
 *
 * Protocol reference: scrcpy v5.0.1
 * `app/src/control_msg.c` (serializer) and
 * `server/.../control/ControlMessageReader.java` (parser).
 *
 * The server jar is Apache-2.0, downloaded once and cached by version + SHA-256.
 * When it cannot be downloaded or started, callers fall back to `lib/touch.js`.
 *
 * @module dsh-android-forge/lib/scrcpy
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

/** Pinned server version; the server rejects any other version string. */
export const SCRCPY_VERSION = '5.0.1'

/** Release asset SHA-256, verified after download. */
const SERVER_SHA256 = '764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536'

/** Download URL for the pinned release asset (no `.jar` suffix upstream). */
const SERVER_URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}`

/** Where the server runs on the device (scrcpy's own convention). */
const DEVICE_JAR = '/data/local/tmp/scrcpy-server.jar'

/** The server shipped inside this plugin, so a fresh machine works offline. */
const VENDORED_JAR = fileURLToPath(new URL('../vendor/scrcpy-server-5.0.1', import.meta.url))

/** Touch message actions, matching android.view.MotionEvent. */
const ACTION = { DOWN: 0, UP: 1, MOVE: 2, CANCEL: 3 }

/** `SC_POINTER_ID_GENERIC_FINGER`. */
const FINGER = 0xfffffffffffffffen

/** Close a backend after this long without input. */
const IDLE_MS = 120_000

/** One connection attempt may take this long. */
const CONNECT_TIMEOUT_MS = 1_500

/** The server needs a few seconds to boot `app_process`. */
const START_TIMEOUT_MS = 20_000

function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/** 32-byte scrcpy touch message, big-endian. */
export function encodeTouch({ action, x, y, width, height, pointerId = FINGER, pressure = 1 }) {
  const buffer = Buffer.alloc(32)
  buffer.writeUInt8(2, 0)
  buffer.writeUInt8(action, 1)
  buffer.writeBigUInt64BE(BigInt.asUintN(64, BigInt(pointerId)), 2)
  buffer.writeInt32BE(Math.round(x), 10)
  buffer.writeInt32BE(Math.round(y), 14)
  buffer.writeUInt16BE(Math.min(0xffff, Math.max(0, Math.round(width))), 18)
  buffer.writeUInt16BE(Math.min(0xffff, Math.max(0, Math.round(height))), 20)
  buffer.writeUInt16BE(Math.min(0xffff, Math.round(pressure * 0x10000)), 22)
  buffer.writeUInt32BE(0, 24)
  buffer.writeUInt32BE(0, 28)
  return buffer
}

/** 21-byte scrcpy scroll message; h/v are -16..16 wheel units. */
export function encodeScroll({ x, y, width, height, h = 0, v = 0 }) {
  const buffer = Buffer.alloc(21)
  buffer.writeUInt8(3, 0)
  buffer.writeInt32BE(Math.round(x), 1)
  buffer.writeInt32BE(Math.round(y), 5)
  buffer.writeUInt16BE(Math.min(0xffff, Math.max(0, Math.round(width))), 9)
  buffer.writeUInt16BE(Math.min(0xffff, Math.max(0, Math.round(height))), 11)
  const fixed = value => Math.max(-0x8000, Math.min(0x7fff, Math.round(Math.max(-1, Math.min(1, value / 16)) * 0x8000)))
  buffer.writeInt16BE(fixed(h), 13)
  buffer.writeInt16BE(fixed(v), 15)
  buffer.writeUInt32BE(0, 17)
  return buffer
}

export function createScrcpyControl(options = {}) {
  const logger = options.logger ?? {}
  const adbPath = options.adbPath ?? (() => '')
  const spawnProcess = options.spawnProcess ?? spawn
  const cacheDir = options.cacheDir ?? path.join(process.env.DSH_HOME ?? path.join(homedir(), '.dsh'), 'android-forge', 'scrcpy')
  const idleMs = Number.isFinite(options.idleMs) ? options.idleMs : IDLE_MS
  /** @type {Map<string, any>} */
  const sessions = new Map()
  /** @type {Set<string>} */
  const pushed = new Set()
  let jarPromise

  function executable() {
    try {
      return String(adbPath() ?? '')
    } catch {
      return ''
    }
  }

  function adbRun(args, timeoutMs = 20_000) {
    return new Promise(resolve => {
      const exe = executable()
      if (exe === '') { resolve({ ok: false, code: -1, stdout: '', stderr: 'adb missing' }); return }
      const child = spawnProcess(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = value => { if (!settled) { settled = true; resolve(value) } }
      child.stdout?.on('data', chunk => { stdout += chunk })
      child.stderr?.on('data', chunk => { stderr += chunk })
      child.on('error', error => finish({ ok: false, code: -1, stdout, stderr: String(error) }))
      child.on('exit', code => finish({ ok: code === 0, code: code ?? -1, stdout, stderr }))
      if (timeoutMs > 0) setTimeout(() => { try { child.kill() } catch { /* gone */ } finish({ ok: false, code: -1, stdout, stderr: 'timeout' }) }, timeoutMs).unref?.()
    })
  }

  async function sha256(file) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return hash.digest('hex')
  }

  /** Download the pinned server jar once; verify size and SHA-256. */
  async function ensureJar() {
    if (jarPromise !== undefined) return await jarPromise
    jarPromise = (async () => {
      const file = path.join(cacheDir, `scrcpy-server-${SCRCPY_VERSION}`)
      try {
        const info = await stat(file)
        if (info.size > 100_000 && await sha256(file) === SERVER_SHA256) return file
        await unlink(file).catch(() => {})
      } catch {
        /* not cached yet */
      }
      // The bundled copy is the offline path: no network, no version drift.
      try {
        const info = await stat(VENDORED_JAR)
        if (info.size === 733_930 && await sha256(VENDORED_JAR) === SERVER_SHA256) {
          logger.debug?.(`scrcpy: using bundled server ${VENDORED_JAR}`)
          return VENDORED_JAR
        }
      } catch {
        /* vendored copy missing: fall through to the release download */
      }
      if (options.allowDownload === false) return undefined
      try {
        await mkdir(cacheDir, { recursive: true })
        const partial = `${file}.part`
        const response = await fetch(SERVER_URL, { redirect: 'follow' })
        if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
        await pipeline(response.body, createWriteStream(partial))
        if (await sha256(partial) !== SERVER_SHA256) throw new Error('SHA-256 mismatch')
        await unlink(file).catch(() => {})
        const { rename } = await import('node:fs/promises')
        await rename(partial, file)
        logger.debug?.(`scrcpy: server ${SCRCPY_VERSION} cached at ${file}`)
        return file
      } catch (error) {
        logger.warn?.(`scrcpy: 下载 server 失败，回退到 adb 触控：${error?.message ?? error}`)
        return undefined
      }
    })()
    return await jarPromise
  }

  /** In-flight start per serial; two warm/move calls must not spawn two servers. */
  const starting = new Map()

  function close(session) {
    if (session.closed === true) return
    session.closed = true
    if (sessions.get(session.serial) === session) sessions.delete(session.serial)
    if (session.timer !== null) clearTimeout(session.timer)
    // A finger may still be down when the idle timer fires. Release the
    // pointers before closing the socket so Android does not keep them pressed.
    if (session.socket !== null && session.pointers?.size > 0) {
      for (const [pointerId, point] of session.pointers) {
        try {
          session.socket.write(encodeTouch({
            action: ACTION.UP,
            pointerId,
            x: point.x,
            y: point.y,
            width: session.width,
            height: session.height,
          }))
        } catch { /* socket already gone */ }
      }
      session.pointers.clear()
    }
    try {
      if (session.socket !== null) {
        session.socket.end()
        const socket = session.socket
        const timer = setTimeout(() => { try { socket.destroy() } catch { /* gone */ } }, 100)
        timer.unref?.()
      }
    } catch { /* gone */ }
    try { session.server?.kill() } catch { /* gone */ }
    if (session.port !== undefined) {
      void adbRun(['-s', session.serial, 'forward', '--remove', `tcp:${session.port}`], 5_000)
    }
  }

  function touchIdle(session) {
    if (session.timer !== null) clearTimeout(session.timer)
    session.timer = setTimeout(() => { close(session) }, idleMs)
    session.timer.unref?.()
  }

  async function start(serial) {
    const jar = await ensureJar()
    if (jar === undefined) return undefined
    // `/data/local/tmp` is cleared on reboot and the jar may have been removed
    // by another tool. A process-wide "pushed" flag would then skip the push
    // forever, so verify the file when the flag says it is already there.
    if (pushed.has(serial)) {
      const probe = await adbRun(['-s', serial, 'shell', 'test', '-f', DEVICE_JAR], 5_000)
      if (!probe.ok) pushed.delete(serial)
    }
    if (!pushed.has(serial)) {
      const pushedResult = await adbRun(['-s', serial, 'push', jar, DEVICE_JAR], 30_000)
      if (!pushedResult.ok) {
        logger.warn?.(`scrcpy: push 失败：${pushedResult.stderr.trim()}`)
        return undefined
      }
      pushed.add(serial)
    }
    const scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, '0')
    // Try a few ports: 27183-27199 may already be taken by another scrcpy or a
    // stale forward, and a single random pick would give up immediately.
    let port = 0
    let forward
    for (let attempt = 0; attempt < 8; attempt += 1) {
      port = 27183 + Math.floor(Math.random() * 17)
      forward = await adbRun(['-s', serial, 'forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`], 10_000)
      if (forward.ok) break
    }
    if (forward?.ok !== true) return undefined
    const args = [
      `CLASSPATH=${DEVICE_JAR}`,
      'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_VERSION,
      `scid=${scid}`, 'log_level=info',
      'video=false', 'audio=false', 'control=true',
      'tunnel_forward=true', 'send_dummy_byte=true', 'send_device_meta=true',
      'cleanup=false', 'power_on=false', 'clipboard_autosync=false',
    ]
    let server
    try {
      server = spawnProcess(executable(), ['-s', serial, 'shell', args.join(' ')], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch {
      void adbRun(['-s', serial, 'forward', '--remove', `tcp:${port}`], 5_000)
      return undefined
    }
    const session = { serial, scid, port, server, socket: null, closed: false, timer: null, width: 0, height: 0, ready: false, pointers: new Map() }
    server.stderr?.on('data', chunk => { logger.debug?.(`scrcpy[${serial}]: ${String(chunk).trim()}`) })
    server.on('exit', () => { close(session) })
    server.on('error', () => { close(session) })
    sessions.set(serial, session)

    // Connect repeatedly: adb forward accepts before the server listens, but
    // such an early socket is closed again, so the dummy byte is the signal.
    const deadline = Date.now() + START_TIMEOUT_MS
    while (Date.now() < deadline && !session.closed) {
      const socket = await new Promise(resolve => {
        const candidate = net.connect({ host: '127.0.0.1', port })
        candidate.setNoDelay(true)
        let timer
        const settle = value => {
          if (timer !== undefined) clearTimeout(timer)
          resolve(value)
        }
        candidate.once('connect', () => settle(candidate))
        candidate.once('error', () => settle(null))
        timer = setTimeout(() => { try { candidate.destroy() } catch { /* gone */ } settle(null) }, CONNECT_TIMEOUT_MS)
        timer.unref?.()
      })
      if (socket === null) { await sleep(250); continue }
      const handshake = await new Promise(resolve => {
        let bytes = 0
        const timer = setTimeout(() => resolve(false), CONNECT_TIMEOUT_MS)
        socket.on('data', chunk => {
          bytes += chunk.length
          if (bytes >= 65) { clearTimeout(timer); resolve(true) }
        })
        socket.once('close', () => { clearTimeout(timer); resolve(false) })
        socket.once('error', () => { clearTimeout(timer); resolve(false) })
      })
      if (!handshake) {
        socket.destroy()
        await sleep(250)
        continue
      }
      session.socket = socket
      session.ready = true
      socket.on('error', () => { close(session) })
      socket.on('close', () => { close(session) })
      touchIdle(session)
      logger.debug?.(`scrcpy: control ready on ${serial} (port ${port})`)
      return session
    }
    close(session)
    return undefined
  }

  async function ensure(serial, dimensions) {
    const existing = sessions.get(serial)
    if (existing !== undefined && existing.ready === true && existing.closed !== true) {
      if (dimensions !== undefined) {
        existing.width = Number(dimensions.width) || existing.width
        existing.height = Number(dimensions.height) || existing.height
      }
      touchIdle(existing)
      return existing
    }
    const inflight = starting.get(serial)
    if (inflight !== undefined) return await inflight
    const pending = start(serial).then(session => {
      if (session !== undefined && dimensions !== undefined) {
        session.width = Number(dimensions.width) || session.width
        session.height = Number(dimensions.height) || session.height
      }
      return session
    }).finally(() => { starting.delete(serial) })
    starting.set(serial, pending)
    return await pending
  }

  function write(session, buffer) {
    if (session === undefined || session.socket === null || session.closed === true) return false
    try {
      session.socket.write(buffer)
      touchIdle(session)
      return true
    } catch {
      close(session)
      return false
    }
  }

  const isTouch = value => ['begin', 'move', 'end', 'cancel'].includes(value)

  /**
   * One touch phase. `begin/move/end` mirror the pointer stream; `cancel`
   * releases whatever pointer is down.
   */
  async function touch(serial, phase, point, dimensions, pointerId = FINGER) {
    if (!isTouch(phase)) return false
    const session = await ensure(serial, dimensions)
    if (session === undefined) return false
    const action = phase === 'begin' ? ACTION.DOWN : phase === 'end' ? ACTION.UP : phase === 'cancel' ? ACTION.CANCEL : ACTION.MOVE
    const x = point?.x ?? 0
    const y = point?.y ?? 0
    const ok = write(session, encodeTouch({
      action,
      pointerId,
      x,
      y,
      width: session.width || Number(dimensions?.width) || 0,
      height: session.height || Number(dimensions?.height) || 0,
    }))
    if (ok) {
      if (action === ACTION.DOWN || action === ACTION.MOVE) session.pointers.set(pointerId, { x, y })
      // CANCEL alone does not clear scrcpy's PointersState; keep the entry so
      // the caller's explicit UP (or close) can release it.
      else if (action === ACTION.UP) session.pointers.delete(pointerId)
    }
    return ok
  }

  /**
   * Two-finger pinch around `center`. `scale > 1` zooms in (fingers move
   * apart), `scale < 1` zooms out. Uses two independent pointer ids so the
   * server keeps both fingers down in one gesture; adb has no equivalent.
   */
  async function pinch(serial, options, dimensions) {
    const session = await ensure(serial, dimensions)
    if (session === undefined) return false
    const width = session.width || Number(options?.width) || 0
    const height = session.height || Number(options?.height) || 0
    const x = Number(options?.x) || Math.round(width / 2)
    const y = Number(options?.y) || Math.round(height / 2)
    const scale = Math.max(0.3, Math.min(3, Number(options?.scale) || 1))
    const base = Math.max(24, Math.min(width || 1080, height || 1920) * 0.12)
    // Symmetric around the resting distance so scale=1 is a no-op: fingers
    // start at base/√scale and end at base*√scale (apart for zoom-in, together
    // for zoom-out).
    const factor = Math.sqrt(scale)
    const startGap = base / factor
    const endGap = base * factor
    const durationMs = Math.max(80, Math.min(1_500, Number(options?.durationMs) || 260))
    const steps = 8
    const pause = Math.max(10, Math.floor(durationMs / steps))
    const press = (action, pointerId, gap) => {
      const ok = write(session, encodeTouch({
        action,
        pointerId,
        x: x + gap,
        y,
        width,
        height,
      }))
      if (ok) {
        if (action === ACTION.DOWN || action === ACTION.MOVE) session.pointers.set(pointerId, { x: x + gap, y })
        else session.pointers.delete(pointerId)
      }
      return ok
    }
    const release = gap => {
      press(ACTION.UP, 1, -gap)
      press(ACTION.UP, 2, gap)
    }
    if (!press(ACTION.DOWN, 1, -startGap)) return false
    if (!press(ACTION.DOWN, 2, startGap)) {
      release(startGap)
      return false
    }
    let failed = false
    for (let index = 1; index <= steps; index += 1) {
      await new Promise(resolve => { setTimeout(resolve, pause) })
      const gap = startGap + (endGap - startGap) * (index / steps)
      if (!press(ACTION.MOVE, 1, -gap) || !press(ACTION.MOVE, 2, gap)) {
        failed = true
        break
      }
    }
    const released = press(ACTION.UP, 1, -endGap) && press(ACTION.UP, 2, endGap)
    return !failed && released
  }

  /** Mouse-wheel scroll, the same ACTION_SCROLL scrcpy sends. */
  async function scroll(serial, point, dimensions) {
    const session = await ensure(serial, dimensions)
    if (session === undefined) return false
    return write(session, encodeScroll({
      x: point?.x ?? 0,
      y: point?.y ?? 0,
      width: session.width || Number(dimensions?.width) || 0,
      height: session.height || Number(dimensions?.height) || 0,
      h: point?.h ?? 0,
      v: point?.v ?? 0,
    }))
  }

  function active(serial) {
    const session = sessions.get(serial)
    return session !== undefined && session.ready === true && session.closed !== true
  }

  /** Start the backend in the background; the next gesture can use it. */
  function warm(serial, dimensions) {
    if (active(serial)) return
    void ensure(serial, dimensions).catch(() => undefined)
  }

  function dispose() {
    for (const session of [...sessions.values()]) close(session)
  }

  return { touch, pinch, scroll, warm, active, disable: () => {}, dispose, ensureJar, version: SCRCPY_VERSION }
}
