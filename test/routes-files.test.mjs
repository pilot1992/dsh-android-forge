/**
 * Route-level regression tests for the file surface.
 *
 * These mount the *real* route handlers on a real HTTP server and only stub the
 * services below them. That is deliberate: the bugs they cover (an object
 * instead of a device id, the 512 KiB body cap, a dead `/frame` fallback) were
 * invisible to the client tests because those use a fake fetch.
 *
 *   node `
 *     test/routes-files.test.mjs
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createRoutes } from '../packages/core/lib/routes.js'

let passed = 0
let failed = 0
const failures = []
async function test(name, body) {
  try {
    await body()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`FAIL ${name}\n     ${String(error?.message ?? error).split('\n').join('\n     ')}`)
  }
}

const scratch = await mkdtemp(path.join(tmpdir(), 'forge-routes-files-'))
const logger = { debug: () => {}, warn: () => {} }

/** A fake file manager writing real temp files (the route streams them). */
function fakeFiles() {
  const calls = []
  return {
    calls,
    async stat(input) {
      calls.push({ kind: 'stat', ...input })
      const devicePath = String(input.path)
      if (devicePath.includes('missing')) return { ok: false, message: '设备上找不到这个文件。' }
      const name = devicePath.replace(/\/+$/, '').split('/').pop() || 'download.bin'
      const isDir = /\/dir(\/|$)/.test(devicePath) || devicePath.endsWith('/sdcard/Download')
      return { ok: true, entry: { name, type: isDir ? 'dir' : 'file', bytes: 21, size: 21 }, message: '' }
    },
    async pullToTemp(input) {
      calls.push(input)
      const name = path.basename(String(input.nameHint ?? 'file.bin'))
      const dir = await mkdtemp(path.join(scratch, 'req-'))
      // Real pullToTemp names the temp file `f-<shortId>-<name>`; match it so
      // the Content-Disposition logic is tested against the true shape.
      const file = path.join(dir, `f-deadbeef-${name}`)
      await writeFile(file, Buffer.from('hello from the device', 'utf8'))
      return { ok: true, path: file, bytes: 21, remote: input.remote, cleanup: async () => { await rm(dir, { recursive: true, force: true }) } }
    },
  }
}

function build() {
  const fileCalls = []
  const frameState = { frame: undefined, watches: 0, unwatches: 0 }
  const files = fakeFiles()
  const actions = {
    async liveDevice(reference) {
      // The bug was passing an object; assert the route passes a string.
      assert.equal(typeof reference, 'string', `liveDevice got ${typeof reference}`)
      if (reference === '') return { ok: false, message: '需要给出设备 id 或 serial。' }
      if (reference !== 'avd:pixel' && reference !== 'emulator-5554') {
        return { ok: false, message: `没有找到设备「${reference}」。` }
      }
      return { ok: true, serial: 'emulator-5554', device: { id: 'avd:pixel', serial: 'emulator-5554' } }
    },
    async fileAction(body) {
      fileCalls.push(body)
      if (body.action === 'upload' || body.action === 'mkdir' || body.action === 'remove') {
        return { ok: true, message: 'ok' }
      }
      return { ok: true, path: body.path ?? '/sdcard', entries: [], count: 0, message: '' }
    },
    shotFor() { return undefined },
  }
  const streamer = {
    frame() { return frameState.frame },
    watch() {
      frameState.watches += 1
      setTimeout(() => {
        frameState.frame = { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', at: Date.now(), width: 1080, height: 2400 }
      }, 60)
      return 'emulator-5554'
    },
    unwatch() { frameState.unwatches += 1 },
  }
  const routes = createRoutes({
    ctx: { get: () => ({ requestRejection: () => undefined }) },
    settings: {}, env: {}, devices: {}, tasks: {}, actions, avd: {}, emulator: {}, external: {}, streamer, files, logger,
  })
  const server = http.createServer((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0]
    const route = routes.find(entry => entry.path === pathname)
    if (route === undefined) {
      response.statusCode = 404
      response.end()
      return
    }
    route.handler(request, response)
  })
  return { routes, server, fileCalls, files, frameState }
}

const built = build()
await new Promise(resolve => built.server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${built.server.address().port}`

try {
  await test('GET /file streams the pulled bytes and passes a device id string', async () => {
    const response = await fetch(`${base}/dsh-android-forge/file?id=avd:pixel&path=/sdcard/a.txt`)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'hello from the device')
    assert.equal(response.headers.get('content-length'), '21')
    assert.match(String(response.headers.get('content-disposition')), /attachment/)
  })

  await test('GET /file keeps a UTF-8 filename (RFC 5987) with an ASCII fallback', async () => {
    const response = await fetch(`${base}/dsh-android-forge/file?id=emulator-5554&path=/sdcard/中文 文件.txt`)
    assert.equal(response.status, 200)
    const header = String(response.headers.get('content-disposition'))
    assert.match(header, /filename\*=UTF-8''%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6\.txt/)
    assert.match(header, /filename="[^"]*\.txt"/)
    await response.text()
  })

  await test('HEAD /file answers with headers and no body', async () => {
    const before = built.files.calls.length
    const response = await fetch(`${base}/dsh-android-forge/file?id=avd:pixel&path=/sdcard/a.txt`, { method: 'HEAD' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-length'), '21')
    assert.equal((await response.text()).length, 0)
    const added = built.files.calls.slice(before)
    assert.ok(added.some(call => call.kind === 'stat'), 'HEAD must ask stat for the size')
    assert.equal(added.filter(call => call.kind !== 'stat').length, 0, 'HEAD must not pull the file')
  })

  await test('GET /file rejects a missing path and an unknown device with JSON', async () => {
    const missing = await fetch(`${base}/dsh-android-forge/file?id=avd:pixel&path=`)
    assert.equal(missing.status, 400)
    assert.equal((await missing.json()).code, 'files/no-path')
    const unknown = await fetch(`${base}/dsh-android-forge/file?id=avd:nope&path=/sdcard/a.txt`)
    assert.equal(unknown.status, 404)
    assert.equal((await unknown.json()).code, 'files/no-device')
  })

  await test('POST /files accepts a multi-megabyte upload instead of the 512 KiB cap', async () => {
    const payload = 'A'.repeat(2 * 1024 * 1024)
    const response = await fetch(`${base}/dsh-android-forge/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upload', id: 'avd:pixel', path: '/sdcard', name: 'big.bin', dataBase64: payload }),
    })
    assert.equal(response.status, 200)
    const value = await response.json()
    assert.equal(value.ok, true)
    const upload = built.fileCalls.find(call => call.action === 'upload')
    assert.ok(upload !== undefined, 'fileAction must receive the upload')
    assert.equal(upload.dataBase64.length, payload.length)
  })

  await test('POST /files over the upload ceiling answers 413 JSON, not ECONNRESET', async () => {
    const payload = 'A'.repeat(25 * 1024 * 1024)
    const response = await fetch(`${base}/dsh-android-forge/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'upload', id: 'avd:pixel', name: 'huge.bin', dataBase64: payload }),
    })
    assert.equal(response.status, 413)
    const value = await response.json()
    assert.equal(value.code, 'body/too-large')
    assert.match(value.error, /过大/)
  })

  await test('POST /files rejects malformed JSON with 400', async () => {
    const response = await fetch(`${base}/dsh-android-forge/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, 'body/invalid')
  })

  await test('GET /file refuses a directory with a clear 400', async () => {
    const head = await fetch(`${base}/dsh-android-forge/file?id=avd:pixel&path=/sdcard/dir`, { method: 'HEAD' })
    assert.equal(head.status, 400)
    const response = await fetch(`${base}/dsh-android-forge/file?id=avd:pixel&path=/sdcard/dir`)
    assert.equal(response.status, 400)
    const value = await response.json()
    assert.equal(value.code, 'files/not-a-file')
    assert.match(value.error, /目录/)
  })

  await test('GET /frame wakes a stopped stream before answering', async () => {
    const response = await fetch(`${base}/dsh-android-forge/frame?id=avd:pixel`)
    assert.equal(response.status, 200)
    assert.match(String(response.headers.get('content-type')), /image\/png/)
    assert.equal(built.frameState.watches, 1)
    assert.equal(built.frameState.unwatches, 1)
  })

  await test('GET /shot without a capture answers JSON 404', async () => {
    const response = await fetch(`${base}/dsh-android-forge/shot?id=avd:pixel`)
    assert.equal(response.status, 404)
    const value = await response.json()
    assert.equal(value.code, 'shot/missing')
  })
} finally {
  await new Promise(resolve => built.server.close(resolve))
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`\n--- ${failure.name}\n${failure.error?.stack ?? failure.error}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}


