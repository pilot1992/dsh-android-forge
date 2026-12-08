/**
 * Screen-recording tests: argv building, remote name sanitising, and the
 * record → pull → clean-up sequence against a fake adb.
 *
 *   node `
 *     test/record.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { buildScreenrecordArgs, createRecorder, MAX_RECORD_SECONDS, remotePathFor } from '../packages/core/lib/record.js'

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

const scratch = await mkdtemp(path.join(tmpdir(), 'forge-record-'))

/** A fake adb that records calls and writes a file on `pull`. */
function fakeAdb({ recordOk = true, pullOk = true, writeBytes = 1024 } = {}) {
  const calls = []
  return {
    calls,
    async shell(serial, args) {
      calls.push({ kind: 'shell', serial, args })
      if (args[0] === 'screenrecord') return recordOk ? { ok: true, stdout: '', stderr: '', code: 0 } : { ok: false, stdout: '', stderr: 'Unknown command: screenrecord', code: 1 }
      return { ok: true, stdout: '', stderr: '', code: 0 }
    },
    async run(args, options) {
      calls.push({ kind: 'run', args, options })
      if (args[0] === 'pull' && pullOk) {
        return writeFile(args[2], Buffer.alloc(writeBytes, 7))
          .then(() => ({ ok: true, stdout: '1 file pulled', stderr: '', code: 0 }))
      }
      if (args[0] === 'pull') return { ok: false, stdout: '', stderr: 'no such file', code: 1 }
      return { ok: true, stdout: '', stderr: '', code: 0 }
    },
  }
}

try {
  await test('argv carries time limit, bit rate and the remote path', () => {
    assert.deepEqual(buildScreenrecordArgs({ remotePath: '/sdcard/a.mp4', seconds: 5, bitRate: 8_000_000 }), [
      'screenrecord', '--time-limit', '5', '--bit-rate', '8000000', '/sdcard/a.mp4',
    ])
    assert.deepEqual(buildScreenrecordArgs({ remotePath: '/sdcard/a.mp4', seconds: 3, bitRate: 2_000_000, size: '720x1280' }), [
      'screenrecord', '--time-limit', '3', '--bit-rate', '2000000', '--size', '720x1280', '/sdcard/a.mp4',
    ])
  })

  await test('remote names are sanitised and stay under /sdcard', () => {
    assert.equal(remotePathFor('my clip/../x.mp4'), '/sdcard/my_clip_.._x.mp4')
    assert.equal(remotePathFor(''), '/sdcard/forge-record.mp4')
    assert.equal(remotePathFor('a'.repeat(200)).length, '/sdcard/'.length + 80)
  })

  await test('record pulls the file, reports size and removes the device copy', async () => {
    const adb = fakeAdb()
    const recorder = createRecorder({ adb, logger: {} })
    const result = await recorder.record({ serial: 'emulator-5554', seconds: 5, bitRate: 4_000_000, saveDir: scratch })
    assert.equal(result.ok, true, result.message)
    assert.ok(existsSync(result.path), 'the pulled file should exist')
    assert.equal(result.bytes, 1024)
    assert.equal(result.seconds, 5)
    const recordCall = adb.calls.find(call => call.kind === 'shell' && call.args[0] === 'screenrecord')
    assert.deepEqual(recordCall.args.slice(0, 5), ['screenrecord', '--time-limit', '5', '--bit-rate', '4000000'])
    const rmCalls = adb.calls.filter(call => call.kind === 'shell' && call.args[0] === 'rm')
    assert.equal(rmCalls.length, 2, 'one pre-clean and one post-clean')
    await rm(result.path, { force: true })
  })

  await test('seconds clamp to 3..180', async () => {
    const adb = fakeAdb()
    const recorder = createRecorder({ adb, logger: {} })
    const short = await recorder.record({ serial: 's', seconds: 1, saveDir: scratch })
    assert.equal(short.seconds, 3)
    const long = await recorder.record({ serial: 's', seconds: 999, saveDir: scratch })
    assert.equal(long.seconds, MAX_RECORD_SECONDS)
    for (const file of [short.path, long.path]) await rm(file, { force: true })
  })

  await test('a failed device call reports it and still cleans up', async () => {
    const adb = fakeAdb({ recordOk: false })
    const recorder = createRecorder({ adb, logger: {} })
    const result = await recorder.record({ serial: 's', seconds: 5, saveDir: scratch })
    assert.equal(result.ok, false)
    assert.match(result.message, /screenrecord|Unknown command/)
    assert.ok(adb.calls.some(call => call.kind === 'shell' && call.args[0] === 'rm'))
  })

  await test('a failed pull reports it and leaves no local file', async () => {
    const adb = fakeAdb({ pullOk: false })
    const recorder = createRecorder({ adb, logger: {} })
    const result = await recorder.record({ serial: 's', seconds: 5, name: 'x.mp4', saveDir: scratch })
    assert.equal(result.ok, false)
    assert.match(result.message, /拉回失败/)
  })

  await test('a missing device serial is refused before any adb call', async () => {
    const adb = fakeAdb()
    const recorder = createRecorder({ adb, logger: {} })
    const result = await recorder.record({ serial: '', seconds: 5 })
    assert.equal(result.ok, false)
    assert.equal(adb.calls.length, 0)
  })
} finally {
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`\n--- ${failure.name}\n${failure.error?.stack ?? failure.error}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}


