/**
 * Tests for lib/touch.js.
 *
 * The transport is a persistent `adb shell`; these tests replace `spawn` with a
 * fake child so the exact commands written to the pipe are asserted without a
 * device and without a process.
 *
 * Run with:
 *   node test/touch.test.mjs
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createTouchChannel } from '../packages/core/lib/touch.js'

let passed = 0
let failed = 0
const failures = []

async function check(name, body) {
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

/** A minimal child process: records stdin lines and exposes the event surface. */
function fakeChild() {
  const child = new EventEmitter()
  child.pid = 4242
  child.written = []
  child.killed = false
  child.stdin = new EventEmitter()
  child.stdin.write = line => { child.written.push(String(line)) }
  child.stdin.end = () => {}
  child.stderr = new EventEmitter()
  child.kill = () => { child.killed = true }
  return child
}

function build(options = {}) {
  const children = []
  const channel = createTouchChannel({
    adbPath: options.adbPath ?? (() => 'C:\\Android\\adb.exe'),
    logger: {},
    scrcpy: options.scrcpy,
    spawnProcess: () => {
      if (options.spawnThrows === true) throw new Error('spawn failed')
      const child = fakeChild()
      children.push(child)
      return child
    },
  })
  return { channel, children }
}

await check('begin opens one shell and writes DOWN', async () => {
  const { channel, children } = build()
  assert.equal(await channel.begin('emulator-5554', { x: 540, y: 1200 }), true)
  assert.equal(children.length, 1)
  assert.deepEqual(children[0].written, ['input motionevent DOWN 540 1200\n'])
  assert.equal(channel.active('emulator-5554'), true)
  channel.dispose()
})

await check('move keeps only the newest points and end writes UP', async () => {
  const { channel, children } = build()
  await channel.begin('s', { x: 1, y: 2 })
  assert.equal(await channel.move('s', [{ x: 3, y: 4 }, { x: 5, y: 6 }]), true)
  assert.equal(await channel.end('s', { x: 7, y: 8 }), true)
  assert.deepEqual(children[0].written.slice(1), [
    'input motionevent MOVE 3 4\n',
    'input motionevent MOVE 5 6\n',
    'input motionevent UP 7 8\n',
  ])
  channel.dispose()
})

await check('a second gesture reuses the shell and releases the old finger first', async () => {
  const { channel, children } = build()
  await channel.begin('s', { x: 10, y: 10 })
  channel.end('s', { x: 10, y: 10 })
  await channel.begin('s', { x: 20, y: 20 })
  assert.equal(children.length, 1, 'the shell must be reused for a quick double tap')
  assert.deepEqual(children[0].written, [
    'input motionevent DOWN 10 10\n',
    'input motionevent UP 10 10\n',
    'input motionevent DOWN 20 20\n',
  ])
  channel.dispose()
})

await check('cancel releases at the last known point', async () => {
  const { channel, children } = build()
  await channel.begin('s', { x: 1, y: 1 })
  channel.move('s', [{ x: 9, y: 9 }])
  assert.equal(await channel.cancel('s'), true)
  assert.equal(children[0].written[children[0].written.length - 1], 'input motionevent UP 9 9\n')
  channel.dispose()
})

await check('invalid points and a missing adb are refused instead of writing junk', async () => {
  const { channel, children } = build()
  assert.equal(await channel.begin('s', { x: 'a', y: 2 }), false)
  assert.equal(children.length, 0)
  const missing = build({ adbPath: () => '' })
  assert.equal(await missing.channel.begin('s', { x: 1, y: 2 }), false)
  channel.dispose()
  missing.channel.dispose()
})

await check('pinch warms a cold scrcpy backend before forwarding', async () => {
  const calls = []
  let active = false
  const scrcpy = {
    active: () => active,
    touch: async () => true,
    pinch: async (...args) => { calls.push(args); return true },
    warm: () => { active = true },
    dispose: () => {},
  }
  const channel = createTouchChannel({ adbPath: () => 'adb', logger: {}, scrcpy })
  assert.equal(await channel.pinch('s', { x: 10, y: 20 }, 2, { width: 1080, height: 2400 }), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].scale, 2)
  assert.deepEqual(calls[0][2], { width: 1080, height: 2400 })
  channel.dispose()
})

await check('pinch refuses when scrcpy never becomes ready', async () => {
  const scrcpy = { active: () => false, touch: async () => false, pinch: async () => false, warm: () => {}, dispose: () => {} }
  const channel = createTouchChannel({ adbPath: () => 'adb', logger: {}, scrcpy })
  assert.equal(await channel.pinch('s', { x: 1, y: 2 }, 1.5, { width: 100, height: 200 }), false)
  channel.dispose()
})

await check('dispose closes every shell and forgets the sessions', async () => {
  const { channel, children } = build()
  await channel.begin('a', { x: 1, y: 2 })
  await channel.begin('b', { x: 3, y: 4 })
  channel.dispose()
  await new Promise(resolve => { setTimeout(resolve, 200) })
  assert.equal(children.length, 2)
  assert.equal(children.every(child => child.killed === true), true)
  assert.equal(channel.active('a'), false)
})

await check('a warm scrcpy backend carries the gesture without an adb shell', async () => {
  const calls = []
  const scrcpy = {
    active: () => true,
    touch: async (...args) => { calls.push(args); return true },
    warm: () => {},
    dispose: () => {},
  }
  const spawned = []
  const channel = createTouchChannel({
    adbPath: () => 'adb',
    logger: {},
    scrcpy,
    spawnProcess: () => { spawned.push(1); throw new Error('adb must not be used') },
  })
  assert.equal(await channel.begin('s', { x: 10, y: 20 }, { width: 1080, height: 2400 }), true)
  assert.equal(await channel.move('s', [{ x: 30, y: 40 }], { width: 1080, height: 2400 }), true)
  assert.equal(await channel.end('s', { x: 30, y: 40 }, { width: 1080, height: 2400 }), true)
  assert.equal(spawned.length, 0, 'no adb shell when scrcpy is active')
  assert.deepEqual(calls.map(call => call[1]), ['begin', 'move', 'end'])
  assert.deepEqual(calls[0][3], { width: 1080, height: 2400 })
  channel.dispose()
})

await check('a cold scrcpy backend falls back to adb and warms in background', async () => {
  let warmed = 0
  const scrcpy = { active: () => false, touch: async () => false, warm: () => { warmed += 1 }, dispose: () => {} }
  const { channel, children } = build({ scrcpy })
  assert.equal(await channel.begin('s', { x: 1, y: 2 }, { width: 100, height: 200 }), true)
  assert.equal(warmed, 1)
  assert.equal(children[0].written[0], 'input motionevent DOWN 1 2\n')
  channel.dispose()
})

console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed}: ${failures.map(entry => entry.name).join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases`)



