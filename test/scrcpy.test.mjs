/**
 * Tests for the scrcpy control message encoders.
 *
 * The byte layout is the contract with scrcpy-server v5.0.1
 * (`app/src/control_msg.c`); these assertions pin the offsets that are easy to
 * get wrong: big-endian pointer id, fixed-point pressure and scroll.
 *
 * Run with:
 *   node test/scrcpy.test.mjs
 */

import assert from 'node:assert/strict'
import { encodeScroll, encodeTouch, SCRCPY_VERSION } from '../packages/core/lib/scrcpy.js'

let passed = 0
let failed = 0
const failures = []

function check(name, body) {
  try {
    body()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`FAIL ${name}\n     ${String(error?.message ?? error).split('\n').join('\n     ')}`)
  }
}

check('the pinned server version is 5.0.1', () => {
  assert.equal(SCRCPY_VERSION, '5.0.1')
})

check('touch DOWN has the 32-byte big-endian layout', () => {
  const buffer = encodeTouch({ action: 0, x: 540, y: 1200, width: 1080, height: 2400 })
  assert.equal(buffer.length, 32)
  assert.equal(buffer.readUInt8(0), 2)
  assert.equal(buffer.readUInt8(1), 0)
  assert.equal(buffer.readBigUInt64BE(2), 0xfffffffffffffffen)
  assert.equal(buffer.readInt32BE(10), 540)
  assert.equal(buffer.readInt32BE(14), 1200)
  assert.equal(buffer.readUInt16BE(18), 1080)
  assert.equal(buffer.readUInt16BE(20), 2400)
  assert.equal(buffer.readUInt16BE(22), 0xffff, 'pressure 1.0 is 0xffff')
  assert.equal(buffer.readUInt32BE(24), 0)
  assert.equal(buffer.readUInt32BE(28), 0)
})

check('touch actions and fractional pressure are encoded', () => {
  const up = encodeTouch({ action: 1, x: -5, y: 7, width: 100, height: 200, pressure: 0.5 })
  assert.equal(up.readUInt8(1), 1)
  assert.equal(up.readInt32BE(10), -5)
  assert.equal(up.readUInt16BE(22), 0x8000)
})

check('scroll is 21 bytes and normalizes wheel units', () => {
  const buffer = encodeScroll({ x: 540, y: 1200, width: 1080, height: 2400, h: 0, v: 16 })
  assert.equal(buffer.length, 21)
  assert.equal(buffer.readUInt8(0), 3)
  assert.equal(buffer.readInt32BE(1), 540)
  assert.equal(buffer.readInt32BE(5), 1200)
  assert.equal(buffer.readUInt16BE(9), 1080)
  assert.equal(buffer.readUInt16BE(11), 2400)
  assert.equal(buffer.readInt16BE(13), 0)
  assert.equal(buffer.readInt16BE(15), 0x7fff, 'v=16 clamps to 1.0')
  const negative = encodeScroll({ x: 1, y: 2, width: 3, height: 4, v: -8 })
  assert.equal(negative.readInt16BE(15), -0x4000)
})

console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed}: ${failures.map(entry => entry.name).join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases`)


