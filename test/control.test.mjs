/**
 * Control-plane tests: the actions the viewer calls for every gesture.
 *
 * Fakes record the exact adb calls so the tests assert the *contract* (which
 * command, which coordinates, which order) without a device.
 *
 *   node `
 *     test/control.test.mjs
 */

import assert from 'node:assert/strict'
import path from 'node:path'

import { createActions } from '../packages/core/lib/actions.js'
import { createSettings } from '../packages/core/lib/settings.js'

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

const DEVICE = {
  id: 'avd:pixel',
  serial: 'emulator-5554',
  name: 'Pixel',
  status: 'running',
  resolution: '1080x2400',
  width: 1080,
  height: 2400,
  aliases: [],
}

function build(device = DEVICE) {
  const calls = []
  const adb = {
    async shell(serial, args, options) {
      calls.push({ kind: 'shell', serial, args })
      return { ok: true, stdout: '', stderr: '', code: 0 }
    },
    async tap(serial, x, y) {
      calls.push({ kind: 'tap', serial, x, y })
      return { ok: true, stdout: '', stderr: '' }
    },
    async swipe(serial, x, y, x2, y2, duration) {
      calls.push({ kind: 'swipe', serial, x, y, x2, y2, duration })
      return { ok: true, stdout: '', stderr: '' }
    },
    async keyEvent(serial, key) {
      calls.push({ kind: 'key', serial, key })
      return { ok: true, stdout: '', stderr: '' }
    },
    async inputText(serial, text) {
      calls.push({ kind: 'text', serial, text })
      return { ok: true, dropped: 0, message: '' }
    },
    async currentFocus(serial) {
      calls.push({ kind: 'focus', serial })
      return 'com.example.quickbuild/.MainActivity'
    },
  }
  const devices = {
    async snapshot() {
      return { devices: device === null ? [] : [device], at: 1, avds: [], external: [], adbError: '' }
    },
    async resolveRunning(reference) {
      if (device === null) return { ok: false, error: '没有运行中的设备。' }
      const wanted = reference?.id ?? reference?.serial ?? ''
      if (wanted !== '' && wanted !== device.id && wanted !== device.serial) return { ok: false, error: '没有找到设备。' }
      return { ok: true, device }
    },
    refresh() {},
  }
  const settings = createSettings({ filePath: path.join(process.env.TEMP ?? '.', `forge-control-${Date.now()}-${Math.random()}.json`) })
  const inspect = {
    async ui() {
      return { ok: true, mode: 'flat', nodes: [], nodeCount: 0, screen: { width: 1080, height: 2400 } }
    },
    async cliInput() {
      return { ok: true, message: 'typed' }
    },
  }
  const recorderCalls = []
  const touchCalls = []
  const touch = {
    async begin(serial, point, dimensions, pointerId) { touchCalls.push({ kind: 'begin', serial, point, pointerId }); return touch.beginOk !== false },
    move(serial, points, dimensions, pointerId) { touchCalls.push({ kind: 'move', serial, points, pointerId }); return touch.moveOk !== false },
    end(serial, point, dimensions, pointerId) { touchCalls.push({ kind: 'end', serial, point, pointerId }); return true },
    cancel(serial) { touchCalls.push({ kind: 'cancel', serial }); return true },
    pinch(serial, center, scale, dimensions) {
      touchCalls.push({ kind: 'pinch', serial, center, scale, dimensions })
      return touch.pinchOk === true
    },
    scroll(serial, direction, amount, center, dimensions) {
      touchCalls.push({ kind: 'scroll', serial, direction, amount, center, dimensions })
      return touch.scrollOk === true
    },
    warm() {},
  }
  const recorder = {
    async record(input) {
      recorderCalls.push(input)
      return { ok: true, path: path.join(process.env.TEMP ?? '.', 'record.mp4'), bytes: 1234, seconds: input.seconds ?? 10, durationMs: 10, message: '' }
    },
  }
  const actions = createActions({
    env: {}, settings, adb, devices, tasks: {}, avd: {}, emulator: {}, external: {}, apps: {}, inspect, recorder, touch, logger: {},
  })
  return { calls, recorderCalls, touchCalls, touch, actions, settings }
}

try {
  await test('tap forwards device coordinates', async () => {
    const { calls, actions } = build()
    const result = await actions.input({ id: DEVICE.id, action: 'tap', x: 540, y: 1200 })
    assert.equal(result.ok, true)
    assert.deepEqual(calls.find(call => call.kind === 'tap'), { kind: 'tap', serial: DEVICE.serial, x: 540, y: 1200 })
  })

  await test('scroll uses the native backend when it is available', async () => {
    const { actions, touch, touchCalls } = build()
    touch.scrollOk = true
    const result = await actions.input({ id: DEVICE.id, action: 'scroll', direction: 'down', amount: 0.2 })
    assert.equal(result.ok, true)
    assert.equal(result.native, true)
    const scroll = touchCalls.find(call => call.kind === 'scroll')
    assert.ok(scroll !== undefined, 'no native scroll call')
    assert.equal(scroll.direction, 'down')
    assert.equal(scroll.dimensions.width, 1080)
    assert.equal(scroll.dimensions.height, 2400)
  })

  await test('touch streams begin, move and end through the channel', async () => {
    const { actions, touchCalls } = build()
    assert.equal((await actions.input({ id: DEVICE.id, action: 'touch', phase: 'begin', x: 10, y: 20, pointerId: 7 })).ok, true)
    assert.equal((await actions.input({ id: DEVICE.id, action: 'touch', phase: 'move', x: 30, y: 40 })).ok, true)
    assert.equal((await actions.input({ id: DEVICE.id, action: 'touch', phase: 'end', x: 30, y: 40 })).ok, true)
    assert.deepEqual(touchCalls, [
      { kind: 'begin', serial: DEVICE.serial, point: { x: 10, y: 20 }, pointerId: 7 },
      { kind: 'move', serial: DEVICE.serial, points: [{ x: 30, y: 40 }], pointerId: undefined },
      { kind: 'end', serial: DEVICE.serial, point: { x: 30, y: 40 }, pointerId: undefined },
    ])
  })

  await test('pinch reports when the scrcpy channel is unavailable', async () => {
    const { actions, touch } = build()
    const refused = await actions.input({ id: DEVICE.id, action: 'pinch', scale: 2 })
    assert.equal(refused.ok, false)
    assert.match(refused.message, /scrcpy/)
    touch.pinchOk = true
    const accepted = await actions.input({ id: DEVICE.id, action: 'pinch', scale: 2, x: 100, y: 200 })
    assert.equal(accepted.ok, true)
  })

  await test('touch reports fallback when the channel cannot open', async () => {
    const { actions, touch } = build()
    touch.beginOk = false
    const result = await actions.input({ id: DEVICE.id, action: 'touch', phase: 'begin', x: 10, y: 20 })
    assert.equal(result.ok, false)
    assert.equal(result.fallback, true)
  })

  await test('tap refuses an unknown device instead of guessing', async () => {
    const { actions } = build()
    const result = await actions.input({ id: 'nope', action: 'tap', x: 1, y: 2 })
    assert.equal(result.ok, false)
    assert.match(result.message, /没有找到设备/)
  })

  await test('tap on a stopped device explains why', async () => {
    const { actions } = build({ ...DEVICE, status: 'stopped' })
    const result = await actions.input({ id: DEVICE.id, action: 'tap', x: 1, y: 2 })
    assert.equal(result.ok, false)
    assert.match(result.message, /stopped|不能操作/)
  })

  await test('swipe and long press map to the right adb gestures', async () => {
    const { calls, actions } = build()
    await actions.input({ id: DEVICE.id, action: 'swipe', x: 100, y: 200, x2: 300, y2: 400, durationMs: 250 })
    await actions.input({ id: DEVICE.id, action: 'long_press', x: 500, y: 600, durationMs: 900 })
    const swipes = calls.filter(call => call.kind === 'swipe')
    assert.equal(swipes.length, 2)
    assert.deepEqual([swipes[0].x, swipes[0].y, swipes[0].x2, swipes[0].y2, swipes[0].duration], [100, 200, 300, 400, 250])
    assert.deepEqual([swipes[1].x, swipes[1].y, swipes[1].x2, swipes[1].y2, swipes[1].duration], [500, 600, 500, 600, 900])
  })

  await test('key names become keycodes', async () => {
    const { calls, actions } = build()
    await actions.input({ id: DEVICE.id, action: 'key', key: 'home' })
    await actions.input({ id: DEVICE.id, action: 'key', key: 'back' })
    assert.deepEqual(calls.filter(call => call.kind === 'key').map(call => call.key), [3, 4])
  })

  await test('double tap sends exactly two taps', async () => {
    const { calls, actions } = build()
    const result = await actions.input({ id: DEVICE.id, action: 'double_tap', x: 10, y: 20 })
    assert.equal(result.ok, true)
    assert.deepEqual(calls.filter(call => call.kind === 'tap').map(call => [call.x, call.y]), [[10, 20], [10, 20]])
  })

  await test('gesture sends DOWN, MOVEs and UP in order', async () => {
    const { calls, actions } = build()
    const points = [{ x: 100, y: 100 }, { x: 200, y: 200 }, { x: 300, y: 300 }, { x: 400, y: 400 }]
    const result = await actions.input({ id: DEVICE.id, action: 'gesture', points, durationMs: 300 })
    assert.equal(result.ok, true)
    const events = calls.filter(call => call.kind === 'shell').map(call => call.args.join(' '))
    assert.deepEqual(events, [
      'input motionevent DOWN 100 100',
      'input motionevent MOVE 200 200',
      'input motionevent MOVE 300 300',
      'input motionevent UP 400 400',
    ])
  })

  await test('gesture falls back to swipe when motionevent is unsupported', async () => {
    const { calls, actions, settings } = build()
    void settings
    // Replace adb.shell so the DOWN call fails like an old input binary.
    const shell = calls
    const original = actions
    void original
    const failing = build()
    // Rebuild with a shell that rejects motionevent only.
    const adb = {
      async shell(serial, args) {
        if (args.includes('motionevent')) return { ok: false, stderr: 'Unknown command: motionevent', stdout: '' }
        shell.push({ kind: 'shell', serial, args })
        return { ok: true, stdout: '', stderr: '' }
      },
      async swipe(serial, x, y, x2, y2, duration) {
        shell.push({ kind: 'swipe', serial, x, y, x2, y2, duration })
        return { ok: true, stdout: '', stderr: '' }
      },
    }
    const devices = { async snapshot() { return { devices: [DEVICE] } }, refresh() {} }
    const settings2 = createSettings({ filePath: path.join(process.env.TEMP ?? '.', `forge-control-fb-${Date.now()}.json`) })
    const actions2 = createActions({
      env: {}, settings: settings2, adb, devices, tasks: {}, avd: {}, emulator: {}, external: {}, apps: {},
      inspect: { async ui() { return { ok: true, nodes: [] } } }, logger: {},
    })
    const result = await actions2.input({ id: DEVICE.id, action: 'gesture', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], durationMs: 200 })
    assert.equal(result.ok, true)
    assert.match(result.message, /swipe/)
    assert.equal(shell.filter(call => call.kind === 'swipe').length, 1)
  })

  await test('scroll swipes across the device screen in the right direction', async () => {
    const { calls, actions } = build()
    const down = await actions.input({ id: DEVICE.id, action: 'scroll', direction: 'down', amount: 0.5 })
    const up = await actions.input({ id: DEVICE.id, action: 'scroll', direction: 'up', amount: 0.5 })
    assert.equal(down.ok, true)
    assert.equal(up.ok, true)
    const swipes = calls.filter(call => call.kind === 'swipe')
    assert.equal(swipes.length, 2)
    // `direction` is where the content moves; the finger moves the other way.
    assert.ok(swipes[0].y2 < swipes[0].y, `down: ${swipes[0].y} → ${swipes[0].y2}`)
    assert.ok(swipes[1].y2 > swipes[1].y, `up: ${swipes[1].y} → ${swipes[1].y2}`)
    // All coordinates stay inside the 1080x2400 screen.
    for (const swipe of swipes) {
      for (const value of [swipe.x, swipe.x2]) assert.ok(value >= 0 && value <= 1080, `x ${value}`)
      for (const value of [swipe.y, swipe.y2]) assert.ok(value >= 0 && value <= 2400, `y ${value}`)
    }
  })

  await test('current reports the component and the bare package', async () => {
    const { actions } = build()
    const result = await actions.deviceAction({ action: 'current', id: DEVICE.id })
    assert.equal(result.ok, true)
    assert.equal(result.focus, 'com.example.quickbuild/.MainActivity')
    assert.equal(result.package, 'com.example.quickbuild')
    assert.equal(result.component, 'com.example.quickbuild/.MainActivity')
  })

  await test('record resolves the device and forwards seconds', async () => {
    const { recorderCalls, actions } = build()
    const result = await actions.deviceAction({ action: 'record', id: DEVICE.id, seconds: 12 })
    assert.equal(result.ok, true)
    assert.equal(recorderCalls.length, 1)
    assert.equal(recorderCalls[0].serial, DEVICE.serial)
    assert.equal(recorderCalls[0].seconds, 12)
  })

  await test('ASCII text goes through adb and non-ASCII asks for a focus field', async () => {
    const { calls, actions } = build()
    const ascii = await actions.input({ id: DEVICE.id, action: 'text', text: 'hello' })
    assert.equal(ascii.ok, true)
    assert.equal(calls.filter(call => call.kind === 'text').length, 1)
    const cjk = await actions.input({ id: DEVICE.id, action: 'text', text: '中文' })
    // The fake inspect has no editable node, so the honest answer is a hint.
    assert.equal(cjk.ok, false)
    assert.match(cjk.message, /输入框/)
  })
} finally {
  // temp settings files are tiny; the OS temp dir owns them
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`\n--- ${failure.name}\n${failure.error?.stack ?? failure.error}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}


