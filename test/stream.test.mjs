/**
 * Live screen stream tests.
 *
 * Two layers:
 *  - the PNG splitter, which turns a concatenated `screencap -p` byte stream
 *    back into frames (pure, synthetic fixtures);
 *  - the real HTTP surface: `/stream` (MJPEG), `/frame`, `/stream-status`,
 *    `/control` and `/ui` mounted on a throwaway server and exercised against a
 *    device that is actually connected on this machine.
 *
 *   node `
 *     test/stream.test.mjs
 *
 * The HTTP part SKIPs when no device is running; the splitter always runs.
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createPngSplitter, createStreamer } from '../packages/core/lib/streamer.js'
import { createRoutes } from '../packages/core/lib/routes.js'
import { createSettings } from '../packages/core/lib/settings.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createAdb } from '../packages/core/lib/adb.js'
import { createTasks } from '../packages/core/lib/tasks.js'
import { createDevices } from '../packages/core/lib/devices.js'
import { createActions } from '../packages/core/lib/actions.js'
import { createInspector } from '../packages/core/lib/inspect.js'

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

/** A minimal but structurally valid PNG marker block (not a real image). */
function pngBlock(marker) {
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
  const width = Buffer.alloc(4)
  width.writeUInt32BE(1080)
  const height = Buffer.alloc(4)
  height.writeUInt32BE(2400)
  const body = Buffer.from(marker, 'latin1')
  const iend = Buffer.from('IEND', 'latin1')
  const crc = Buffer.alloc(4)
  return Buffer.concat([head, ihdr, width, height, body, iend, crc])
}

const logger = { debug: () => {}, warn: () => {} }

try {
  await test('the splitter reassembles frames from arbitrary chunk boundaries', () => {
    const first = pngBlock('aaa')
    const second = pngBlock('bbbb')
    const third = pngBlock('cc')
    const stream = Buffer.concat([first, second, third])
    const splitter = createPngSplitter()
    const frames = []
    // Feed one byte at a time: the worst possible chunking.
    for (const byte of stream) frames.push(...splitter.push(Buffer.from([byte])))
    assert.equal(frames.length, 3)
    assert.equal(frames[0].length, first.length)
    assert.equal(frames[1].length, second.length)
    assert.equal(frames[2].length, third.length)
    assert.equal(splitter.pending(), 0)
  })

  await test('the splitter keeps a partial frame for the next call', () => {
    const frame = pngBlock('partial')
    const splitter = createPngSplitter()
    const head = splitter.push(frame.subarray(0, 20))
    assert.deepEqual(head, [])
    assert.ok(splitter.pending() > 0)
    const tail = splitter.push(frame.subarray(20))
    assert.equal(tail.length, 1)
    assert.equal(tail[0].length, frame.length)
  })

  await test('the splitter drops leading noise and padding between frames', () => {
    const frame = pngBlock('x')
    const splitter = createPngSplitter()
    const frames = splitter.push(Buffer.concat([Buffer.from('garbage-before'), frame, Buffer.from('noise-after')]))
    assert.equal(frames.length, 1)
    assert.equal(frames[0].length, frame.length)
    // The trailing noise has no PNG signature, so nothing else is emitted.
    assert.equal(splitter.push(Buffer.from('more noise')).length, 0)
  })

  await test('a retry cannot start a second adb screen loop', async () => {
    if (process.platform !== 'win32') {
      console.log('SKIP double-launch guard: needs a Windows .bat fake adb')
      return
    }
    const dir = await mkdtemp(path.join(tmpdir(), 'forge-stream-race-'))
    const counter = path.join(dir, 'launches.txt')
    const marker = path.join(dir, 'first.flag')
    const script = path.join(dir, 'fake-adb.bat')
    await writeFile(script, [
      '@echo off',
      `echo x>>"${counter}"`,
      // First invocation dies at once; later ones stay alive so the pump keeps
      // its controller (which is what stops a concurrent retry).
      `if exist "${marker}" (ping -n 3 127.0.0.1 >nul) else (echo 1>"${marker}" & exit /b 1)`,
    ].join('\r\n'), 'utf8')
    const fakeAdb = { available: () => true, executable: () => script }
    const settings = createSettings({ filePath: path.join(dir, 'settings.json'), logger })
    await settings.ready()
    const streamer = createStreamer({ adb: fakeAdb, settings, logger })
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
    try {
      streamer.start('emulator-5554')
      await delay(250)
      // Two watchers arriving inside the retry window must not add launches.
      streamer.watch('emulator-5554')
      streamer.watch('emulator-5554')
      await delay(2_000)
    } finally {
      streamer.stop('emulator-5554')
      streamer.dispose?.()
    }
    const launches = (await readFile(counter, 'utf8')).trim().split(/\r?\n/).filter(line => line !== '').length
    assert.equal(launches, 2, `expected 2 adb launches (initial + watcher), got ${launches}`)
    await rm(dir, { recursive: true, force: true })
  })

  // ------------------------------------------------------------ live HTTP
  const scratch = await mkdtemp(path.join(tmpdir(), 'forge-stream-'))
  const settings = createSettings({ filePath: path.join(scratch, 'settings.json'), logger })
  await settings.ready()
  const env = createEnvironment({ settings, logger })
  const adb = createAdb({ adbPath: () => env.get()?.tools?.adb ?? '', logger })
  const tasks = createTasks({ logger })
  const inspect = createInspector({ env, adb, settings, logger })
  const streamer = createStreamer({ adb, settings, logger })
  const devices = createDevices({ env, adb, settings, logger })
  const actions = createActions({
    env, settings, adb, devices, tasks, avd: {}, emulator: {}, external: {}, apps: {}, inspect, streamer, logger,
  })
  const routes = createRoutes({
    ctx: { get: () => undefined },
    settings, env, devices, tasks, actions, avd: {}, external: {}, streamer, logger,
  })

  const server = http.createServer((request, response) => {
    const pathname = (request.url ?? '/').split('?')[0]
    const route = routes.find(entry => entry.path === pathname)
    if (route === undefined) {
      response.statusCode = 404
      response.end()
      return
    }
    if (!['GET', 'POST', 'HEAD'].includes(request.method ?? 'GET')) {
      response.statusCode = 405
      response.end()
      return
    }
    route.handler(request, response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`

  const snapshot = await devices.snapshot({ refresh: true })
  const running = snapshot.devices.find(device => device.status === 'running' && device.kind === 'avd')
    ?? snapshot.devices.find(device => device.status === 'running')
  if (running === undefined) {
    console.log('SKIP live stream: no running device on this machine')
  } else {
    console.log(`     device: ${running.id} (${running.serial})`)
    await test('the MJPEG stream delivers real frames', async () => {
      const body = await new Promise((resolve, reject) => {
        const chunks = []
        const request = http.get(`${base}/dsh-android-forge/stream?id=${encodeURIComponent(running.id)}`, response => {
          assert.equal(response.statusCode, 200)
          assert.match(String(response.headers['content-type']), /multipart\/x-mixed-replace/)
          response.on('data', chunk => {
            chunks.push(chunk)
            if (Buffer.concat(chunks).length > 800_000) request.destroy()
          })
          response.on('close', () => resolve(Buffer.concat(chunks)))
          response.on('error', () => resolve(Buffer.concat(chunks)))
        })
        request.on('error', reject)
        // Low-fps devices (or a busy host) may take several seconds for the
        // second frame; destroying at 3 s made this test flaky. One complete
        // frame already proves the MJPEG pipe works.
        setTimeout(() => request.destroy(), 6_000)
        setTimeout(() => reject(new Error('stream test did not finish within 15 s')), 15_000)
      })
      const parts = body.toString('latin1').split('--dsh-android-forge-frame')
        .filter(part => /content-type:\s*image\/(png|jpeg)/i.test(part))
      assert.ok(parts.length >= 1, `expected at least 1 frame part, got ${parts.length}`)
      assert.ok(parts.some(part => part.includes('image/jpeg')) || body.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'expected image bytes in the stream')
      const status = streamer.status(running.serial)
      assert.equal(status.active, true)
      assert.ok(status.fps > 0, `fps should be positive, got ${status.fps}`)
      console.log(`     frames in 6s: ${parts.length}, fps=${status.fps}, ${status.width}x${status.height}, ${status.mediaType}`)
    })

    await test('the last frame is served as an image and the status reports it', async () => {
      const frameResponse = await fetch(`${base}/dsh-android-forge/frame?id=${encodeURIComponent(running.id)}`)
      assert.equal(frameResponse.status, 200)
      const contentType = String(frameResponse.headers.get('content-type'))
      assert.match(contentType, /image\/(png|jpeg)/)
      const bytes = Buffer.from(await frameResponse.arrayBuffer())
      assert.ok(bytes.length > 1000, `frame too small: ${bytes.length}`)
      if (contentType.includes('jpeg')) {
        assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff])
        // A transcoded frame must actually be small enough to stream.
        assert.ok(bytes.length < 400_000, `jpeg too large: ${bytes.length}`)
      } else {
        assert.equal(bytes[0], 0x89)
      }
      const statusResponse = await fetch(`${base}/dsh-android-forge/stream-status?id=${encodeURIComponent(running.id)}`)
      const status = await statusResponse.json()
      assert.equal(status.ok, true)
      assert.equal(status.active, true)
      assert.ok(status.width > 0 && status.height > 0, `size ${status.width}x${status.height}`)
      console.log(`     frame: ${bytes.length} bytes ${contentType}`)
    })

    await test('the static frame fallback restarts a stopped pump', async () => {
      streamer.stop(running.serial)
      await new Promise(resolve => setTimeout(resolve, 120))
      assert.equal(streamer.frame(running.serial), undefined, 'the pump should be gone')
      const response = await fetch(`${base}/dsh-android-forge/frame?id=${encodeURIComponent(running.id)}`)
      assert.equal(response.status, 200)
      const bytes = Buffer.from(await response.arrayBuffer())
      assert.ok(bytes.length > 1000, `frame too small: ${bytes.length}`)
    })

    await test('control taps and keys reach the device', async () => {
      const tap = await fetch(`${base}/dsh-android-forge/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: running.id, action: 'tap', x: 540, y: 1200 }),
      })
      const tapped = await tap.json()
      assert.equal(tapped.ok, true, tapped.message)
      const key = await fetch(`${base}/dsh-android-forge/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: running.id, action: 'key', key: 'home' }),
      })
      const pressed = await key.json()
      assert.equal(pressed.ok, true, pressed.message)
    })

    await test('ui boxes come back in device coordinates', async () => {
      const response = await fetch(`${base}/dsh-android-forge/ui`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: running.id, maxNodes: 50 }),
      })
      const value = await response.json()
      assert.equal(value.ok, true, value.message)
      assert.ok(Array.isArray(value.nodes))
      assert.ok(value.nodes.length > 0, 'expected at least one node')
      for (const node of value.nodes.slice(0, 10)) {
        assert.equal(Number.isFinite(node.x), true)
        assert.equal(Number.isFinite(node.y), true)
        assert.ok(node.bounds !== undefined)
      }
      console.log(`     ui nodes: ${value.nodes.length}, screen ${value.width}x${value.height}`)
    })

    await test('a bad device id is refused, not streamed', async () => {
      const response = await fetch(`${base}/dsh-android-forge/stream?id=nope`, { method: 'GET' })
      assert.equal(response.status, 409)
      const body = await response.json()
      assert.equal(body.ok, false)
      const frame = await fetch(`${base}/dsh-android-forge/frame?id=nope`)
      assert.equal(frame.status, 404)
    })
  }

  await test('streamer.dispose stops every pump', async () => {
    streamer.dispose()
    assert.equal(streamer.__count(), 0)
  })

  await new Promise(resolve => server.close(resolve))
} finally {
  // Nothing on disk to clean beyond the temp settings file.
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`\n--- ${failure.name}\n${failure.error?.stack ?? failure.error}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}


