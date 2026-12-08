/**
 * Tests for lib/emulator.js.
 *
 * Most cases run against fake adb/env objects and a real child process (a small
 * `.bat` that either dies immediately or sleeps), which exercises the actual
 * detached spawn, log tail, state file and port allocation without needing an
 * emulator. The full create → headless boot → getprop → fresh state instance →
 * stop → delete cycle is gated behind FORGE_E2E=1 because it takes minutes.
 *
 * Run with:
 *   node test/emulator.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAdb } from '../packages/core/lib/adb.js'
import { createAvdManager } from '../packages/avd/avd.js'
import { createEmulator, buildStartArgs, explainEmulatorLog, normalizePortStart, parseEmuAvdName, parseEmulatorState, pickConsolePort, portFromSerial, serialForPort, splitExtraArgs, tailLines } from '../packages/avd/emulator.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { isProcessAlive, killTree, startDetached } from '../packages/core/lib/process.js'
import { createSettings } from '../packages/core/lib/settings.js'
import { createTasks } from '../packages/core/lib/tasks.js'
import { sleep } from '../packages/core/lib/util.js'

let passed = 0
let failed = 0
let skipped = 0

const quiet = { debug: () => {}, warn: () => {} }

/**
 * @param {string} name
 * @param {() => Promise<void> | void} run
 */
async function test(name, run) {
  try {
    await run()
    passed += 1
    process.stdout.write(`PASS ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`FAIL ${name}\n  ${String(/** @type {any} */ (error)?.message ?? error).split('\n').join('\n  ')}\n`)
  }
}

/** @param {string} name @param {string} why */
function skip(name, why) {
  skipped += 1
  process.stdout.write(`SKIP ${name}: ${why}\n`)
}

/** A fake settings document with the emulator section overridable. */
function fakeSettings(patch = {}) {
  const value = {
    emulator: {
      gpu: 'auto',
      headless: false,
      coldBoot: false,
      ramMb: 0,
      cores: 0,
      portStart: 5554,
      extraArgs: '',
      bootTimeoutMs: 300_000,
      wipeOnStart: false,
      startAfterCreate: false,
      ...patch,
    },
  }
  return {
    async ready() {},
    get() {
      return JSON.parse(JSON.stringify(value))
    },
  }
}

/** A fake environment report centred on the emulator fields. */
function fakeEnv({ emulator = '', avds = [], acceleration = null, adb = 'adb.exe', sdkDir = 'E:\\AndroidSDK' } = {}) {
  const report = {
    tools: { emulator, adb, avdmanager: '', sdkmanager: '' },
    sdk: {
      dir: sdkDir,
      emulator: { path: emulator, installed: emulator !== '', acceleration: { available: acceleration, detail: acceleration === false ? 'WHPX is not installed' : '' } },
      systemImages: [],
    },
    avds,
  }
  return {
    async probe() {
      return report
    },
    get() {
      return report
    },
    invalidate() {},
    async tool(name) {
      return report.tools[name] ?? ''
    },
    async sdkDir() {
      return sdkDir
    },
  }
}

/**
 * A fake adb. `devicesForCall(callIndex)` decides what each poll sees; the first
 * call happens during port allocation, the later ones during the boot wait.
 * `emuNames` maps a serial to the AVD name its console reports; any serial not
 * listed answers like MuMu does (a failed console connection).
 */
function fakeAdb({ devicesForCall, boot = '', onEmuKill, emuNames = {}, rows = [] } = {}) {
  const state = { devicesCalls: 0, emuKillCalls: [], shellCalls: [], runCalls: [], boot, rows }
  return {
    state,
    available() {
      return true
    },
    executable() {
      return 'adb.exe'
    },
    async devices() {
      state.devicesCalls += 1
      if (typeof devicesForCall === 'function') return devicesForCall(state.devicesCalls, state)
      return { ok: true, rows: state.rows, error: '' }
    },
    async run(args, options = {}) {
      state.runCalls.push([args, options.serial])
      if (args[0] === 'emu' && args[1] === 'avd' && args[2] === 'name') {
        const name = emuNames[options.serial]
        if (typeof name === 'string' && name !== '') {
          return { ok: true, stdout: `${name}\n\nOK\n`, stderr: '', code: 0 }
        }
        // The exact failure MuMu produces on this machine.
        return { ok: false, stdout: '', stderr: `error: could not connect to TCP port ${options.serial}: connection refused`, code: 1 }
      }
      return { ok: false, stdout: '', stderr: 'unsupported command', code: 1 }
    },
    async shell(serial, command) {
      state.shellCalls.push([serial, command])
      return { ok: true, stdout: `${state.boot}\n`, stderr: '' }
    },
    async emuKill(serial) {
      state.emuKillCalls.push(serial)
      if (typeof onEmuKill === 'function') await onEmuKill(serial)
      return { ok: true, stdout: 'OK: killing emulator, bye bye' }
    },
  }
}

/** AVD record with a present image by default. */
function avdRecord(name, extra = {}) {
  return {
    name,
    path: `C:\\Users\\Administrator\\.android\\avd\\${name}.avd`,
    iniPath: `C:\\Users\\Administrator\\.android\\avd\\${name}.ini`,
    apiLevel: 35,
    abi: 'x86_64',
    tag: 'google_apis',
    imageSysdir: 'system-images\\android-35\\google_apis\\x86_64\\',
    imageMissing: false,
    ...extra,
  }
}

async function workspace() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-emu-'))
  return {
    dir,
    stateFile: path.join(dir, 'emulators.json'),
    logDir: path.join(dir, 'emulators'),
  }
}

async function writeBat(directory, name, lines) {
  const target = path.join(directory, `${name}.bat`)
  await writeFile(target, ['@echo off', ...lines, ''].join('\r\n'), 'utf8')
  return target
}

/** Read a state entry's pid by calling the public API (no private access). */
async function firstEntry(emulator) {
  return (await emulator.state()).emulators[0]
}

async function main() {
  // --- pure helpers ---------------------------------------------------------
  await test('serialForPort / portFromSerial round-trip', () => {
    assert.equal(serialForPort(5556), 'emulator-5556')
    assert.equal(serialForPort(0), '')
    assert.equal(portFromSerial('emulator-5556'), 5556)
    assert.equal(portFromSerial('127.0.0.1:16384'), 0)
    assert.equal(portFromSerial('emulator-abc'), 0)
  })

  await test('normalizePortStart clamps to the console range and makes ports even', () => {
    assert.equal(normalizePortStart(5554), 5554)
    assert.equal(normalizePortStart(5555), 5556)
    assert.equal(normalizePortStart(1000), 5554)
    assert.equal(normalizePortStart(9999), 5680)
    assert.equal(normalizePortStart(5679), 5680)
    assert.equal(normalizePortStart(undefined), 5554)
  })

  await test('pickConsolePort skips MuMu\'s serial and listening ports', () => {
    assert.equal(pickConsolePort({ portStart: 5554 }), 5554)
    // MuMu occupies the serial emulator-5554 even though it does not listen on 5554.
    assert.equal(pickConsolePort({ portStart: 5554, takenSerials: ['emulator-5554', '127.0.0.1:16384'] }), 5556)
    // A listener on 5556 or on its adb neighbour 5557 moves the choice along.
    assert.equal(pickConsolePort({ portStart: 5554, takenSerials: ['emulator-5554'], takenPorts: [5556] }), 5558)
    assert.equal(pickConsolePort({ portStart: 5554, takenSerials: ['emulator-5554'], takenPorts: [5557] }), 5558)
    // With nothing taken the first console port is free.
    assert.equal(pickConsolePort({ portStart: 5554, takenPorts: [5556] }), 5554)
    assert.equal(pickConsolePort({ portStart: 5678, takenPorts: [5678, 5680] }), 0)
    assert.equal(pickConsolePort({ portStart: 5554, maxPort: 5556, takenSerials: ['emulator-5554', 'emulator-5556'] }), 0)
  })

  await test('buildStartArgs mirrors the documented emulator command line', () => {
    assert.deepEqual(
      buildStartArgs({ avd: 'phone', port: 5556, headless: true }),
      ['-avd', 'phone', '-port', '5556', '-no-boot-anim', '-no-audio', '-no-window', '-gpu', 'swiftshader_indirect'],
    )
    assert.deepEqual(
      buildStartArgs({ avd: 'phone', port: 5556, headless: true, gpu: 'host' }),
      ['-avd', 'phone', '-port', '5556', '-no-boot-anim', '-no-audio', '-no-window', '-gpu', 'host'],
    )
    assert.deepEqual(
      buildStartArgs({ avd: 'phone', port: 5556 }),
      ['-avd', 'phone', '-port', '5556', '-no-boot-anim', '-no-audio'],
    )
    const full = buildStartArgs({
      avd: 'phone',
      port: 5556,
      headless: false,
      gpu: 'off',
      coldBoot: true,
      wipeData: true,
      extraArgs: '-verbose',
    })
    assert.deepEqual(full.slice(-5), ['-gpu', 'off', '-no-snapshot', '-wipe-data', '-verbose'])
  })

  await test('splitExtraArgs honours quotes and caps its output', () => {
    assert.deepEqual(splitExtraArgs(''), [])
    assert.deepEqual(splitExtraArgs('--foo "a b" \'c d\''), ['--foo', 'a b', 'c d'])
    assert.deepEqual(splitExtraArgs('   '), [])
    const many = splitExtraArgs(Array.from({ length: 50 }, (_, index) => `-x${index}`).join(' '))
    assert.equal(many.length, 32)
  })

  await test('tailLines keeps the end and drops trailing blanks', () => {
    assert.equal(tailLines('a\nb\nc\n\n', 2), 'b\nc')
    assert.equal(tailLines('a\nb\nc', 10), 'a\nb\nc')
    assert.equal(tailLines('', 3), '')
    assert.equal(tailLines('one', 0), 'one')
  })

  await test('explainEmulatorLog names the common boot failures', () => {
    assert.equal(explainEmulatorLog('emulator: ERROR: x86_64 emulation currently requires hardware acceleration!').code, 'emulator/no-acceleration')
    assert.equal(explainEmulatorLog('HAXM is not installed').code, 'emulator/no-acceleration')
    assert.equal(explainEmulatorLog('PANIC: Broken AVD system path').code, 'emulator/crash')
    assert.equal(explainEmulatorLog('AVD "phone" is already running.').code, 'emulator/busy')
    assert.equal(explainEmulatorLog('cannot bind listener: Address already in use').code, 'emulator/port')
    assert.equal(explainEmulatorLog('image.sysdir.1 path is not found').code, 'emulator/image')
    assert.equal(explainEmulatorLog('Vulkan init failed').code, 'emulator/graphics')
    assert.deepEqual(explainEmulatorLog('something ordinary'), { code: '', hint: '' })
    assert.deepEqual(explainEmulatorLog(''), { code: '', hint: '' })
  })

  await test('parseEmuAvdName reads a real console reply and rejects noise', () => {
    // The exact shape a Google emulator prints on this machine.
    assert.equal(parseEmuAvdName('forge_test_phone\n\nOK\n'), 'forge_test_phone')
    assert.equal(parseEmuAvdName('forge_impl_avd\nOK\n'), 'forge_impl_avd')
    assert.equal(parseEmuAvdName(''), '')
    // The exact shape MuMu's borrowed emulator-5554 produces (console refused).
    assert.equal(parseEmuAvdName('error: could not connect to TCP port 5554: cannot connect to 127.0.0.1:5554'), '')
    assert.equal(parseEmuAvdName('KO: unknown command'), '')
    assert.equal(parseEmuAvdName('adb: device offline'), '')
  })

  await test('parseEmulatorState is tolerant and drops unusable records', () => {
    assert.deepEqual(parseEmulatorState('not json'), [])
    assert.deepEqual(parseEmulatorState(''), [])
    assert.deepEqual(parseEmulatorState('{"emulators":[]}'), [])

    const raw = JSON.stringify({
      version: 1,
      emulators: [
        { avd: 'phone', port: 5556, pid: 1234, startedAt: '2026-01-01T00:00:00Z', logPath: 'C:\\log', headless: true },
        { avd: 'phone2', port: 5556, pid: 1234 },
        { avd: '', port: 5560, pid: 5 },
        { avd: 'nopid', port: 5562 },
        { avd: 'badport', port: 'x', pid: 7 },
        null,
        'nope',
      ],
    })
    const records = parseEmulatorState(raw)
    assert.equal(records.length, 1)
    assert.equal(records[0].avd, 'phone')
    assert.equal(records[0].serial, 'emulator-5556')
    assert.equal(records[0].startedAt, 0)
    assert.equal(records[0].headless, true)

    const bareArray = parseEmulatorState(JSON.stringify([{ avd: 'phone', port: 5554, pid: 9, serial: 'emulator-5554' }]))
    assert.equal(bareArray.length, 1)
  })

  // --- failure modes that must not spawn anything --------------------------
  await test('start explains a missing emulator package', async () => {
    const space = await workspace()
    const emulator = createEmulator({
      env: fakeEnv({ emulator: '', avds: [avdRecord('forge_unit')] }),
      adb: fakeAdb(),
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.start({ avd: 'forge_unit' })
    assert.equal(result.ok, false)
    assert.match(result.message, /模拟器组件/)
    assert.equal(result.serial, '')
    assert.equal(result.booted, false)
  })

  await test('start explains an unknown AVD', async () => {
    const space = await workspace()
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [] }),
      adb: fakeAdb(),
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.start({ avd: 'nope' })
    assert.equal(result.ok, false)
    assert.match(result.message, /没有找到 AVD/)
  })

  await test('start explains missing AVD image files', async () => {
    const space = await workspace()
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit', { imageMissing: true })] }),
      adb: fakeAdb(),
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.start({ avd: 'forge_unit' })
    assert.equal(result.ok, false)
    assert.match(result.message, /系统镜像文件不在/)
  })

  await test('start refuses to boot without hardware acceleration', async () => {
    const space = await workspace()
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')], acceleration: false }),
      adb: fakeAdb(),
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.start({ avd: 'forge_unit' })
    assert.equal(result.ok, false)
    assert.match(result.message, /硬件加速/)
    assert.match(result.message, /WHPX/)
  })

  await test('start reports port exhaustion instead of guessing', async () => {
    const space = await workspace()
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')] }),
      adb: fakeAdb({ devicesForCall: () => ({ ok: true, rows: [{ serial: 'emulator-5680', state: 'device' }], error: '' }) }),
      settings: fakeSettings({ portStart: 5680 }),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.start({ avd: 'forge_unit' })
    assert.equal(result.ok, false)
    assert.match(result.message, /没有可用的模拟器端口/)
  })

  // --- real detached process ------------------------------------------------
  await test('an emulator that exits early fails with its last log lines', async () => {
    const space = await workspace()
    await mkdir(space.dir, { recursive: true })
    const fake = await writeBat(space.dir, 'die-fast', [
      'echo emulator: ERROR: x86_64 emulation currently requires hardware acceleration!',
      'echo INFO | fake second line',
      'exit /b 1',
    ])
    const emulator = createEmulator({
      env: fakeEnv({ emulator: fake, avds: [avdRecord('forge_unit')] }),
      adb: fakeAdb(),
      settings: fakeSettings({ portStart: 5660 }),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.start({ avd: 'forge_unit', headless: true, port: 5660, timeoutMs: 10_000, pollMs: 250 })
    assert.equal(result.ok, false)
    assert.match(result.message, /提前退出/)
    assert.match(result.message, /hardware acceleration/)
    assert.equal(typeof result.taskId, 'string')
    assert.ok(result.port >= 5554)
    assert.equal(existsSync(result.logPath), true)
    const state = await emulator.state()
    assert.deepEqual(state.emulators, [], 'a dead emulator must not stay in the durable state')
  })

  await test('a boot that never completes times out and keeps the record for inspection', async () => {
    const space = await workspace()
    await mkdir(space.dir, { recursive: true })
    const fake = await writeBat(space.dir, 'sleep-long', ['ping -n 40 127.0.0.1 >nul', 'exit /b 0'])
    const emulator = createEmulator({
      env: fakeEnv({ emulator: fake, avds: [avdRecord('forge_unit')] }),
      adb: fakeAdb(),
      settings: fakeSettings({ portStart: 5662 }),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    let entry
    try {
      const result = await emulator.start({ avd: 'forge_unit', headless: true, port: 5662, timeoutMs: 3_000, pollMs: 250 })
      assert.equal(result.ok, false)
      assert.match(result.message, /启动超时/)
      assert.equal(result.booted, false)
      entry = await firstEntry(emulator)
      assert.ok(entry !== undefined, 'the running process should still be tracked')
      assert.ok(entry.port >= 5554)
      assert.equal(entry.logPath, result.logPath)
    } finally {
      if (entry !== undefined) {
        killTree(entry.pid)
        const gone = await waitForPid(entry.pid, 10_000)
        assert.equal(gone, true, 'test cleanup could not kill the fake emulator')
      }
      // The dead pid must be reconciled away on the next read.
      const state = await emulator.state()
      assert.equal(state.emulators.some(item => item.avd === 'forge_unit'), false)
    }
  })

  await test('a booting emulator is reported by a fresh module instance (durable state)', async () => {
    const space = await workspace()
    await mkdir(space.dir, { recursive: true })
    const fake = await writeBat(space.dir, 'sleep-long', ['ping -n 40 127.0.0.1 >nul', 'exit /b 0'])
    // The console port is chosen at runtime, so the fake device list is derived
    // from the state file the module just wrote instead of guessing a port.
    const adb = fakeAdb({
      devicesForCall: call => {
        if (call === 1) return { ok: true, rows: [], error: '' }
        try {
          const parsed = JSON.parse(readFileSync(space.stateFile, 'utf8'))
          const serial = parsed?.emulators?.[0]?.serial
          return { ok: true, rows: serial ? [{ serial, state: 'device' }] : [], error: '' }
        } catch {
          return { ok: true, rows: [], error: '' }
        }
      },
      boot: '1',
    })
    const env = fakeEnv({ emulator: fake, avds: [avdRecord('forge_unit')] })
    const settings = fakeSettings({ portStart: 5670 })
    const first = createEmulator({ env, adb, settings, tasks: createTasks({ logger: quiet }), logger: quiet, ...space })
    const second = createEmulator({ env, adb, settings, tasks: createTasks({ logger: quiet }), logger: quiet, ...space })
    let entry
    try {
      const result = await first.start({ avd: 'forge_unit', headless: true, port: 5670, timeoutMs: 10_000, pollMs: 250 })
      assert.equal(result.ok, true, result.message)
      assert.equal(result.booted, true)
      assert.match(result.serial, /^emulator-\d+$/)
      assert.equal(typeof result.taskId, 'string')

      const surviving = await second.state()
      assert.equal(surviving.emulators.length, 1)
      assert.equal(surviving.emulators[0].serial, result.serial)
      assert.equal(surviving.emulators[0].port, result.port)
      assert.equal(surviving.emulators[0].avd, 'forge_unit')
      entry = surviving.emulators[0]
    } finally {
      if (entry !== undefined) {
        killTree(entry.pid)
        await waitForPid(entry.pid, 10_000)
      }
    }
  })

  await test('stop is idempotent and never touches a foreign serial', async () => {
    const space = await workspace()
    const adb = fakeAdb()
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')] }),
      adb,
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const foreign = await emulator.stop({ serial: 'emulator-5554' })
    assert.equal(foreign.ok, true)
    assert.match(foreign.message, /无需操作/)
    assert.deepEqual(adb.state.emuKillCalls, [])

    const unknownAvd = await emulator.stop({ avd: 'not_an_avd' })
    assert.equal(unknownAvd.ok, false)
    assert.match(unknownAvd.message, /没有找到 AVD/)

    const knownIdle = await emulator.stop({ avd: 'forge_unit' })
    assert.equal(knownIdle.ok, true)
    assert.match(knownIdle.message, /没有正在运行的模拟器/)
    assert.deepEqual(adb.state.emuKillCalls, [])

    const missing = await emulator.stop({})
    assert.equal(missing.ok, false)
    assert.match(missing.message, /需要给出/)
  })

  await test('stop can stop an untracked emulator console by serial', async () => {
    const space = await workspace()
    /** @type {any} */
    let adb
    adb = fakeAdb({
      emuNames: { 'emulator-5558': 'forge_unit' },
      rows: [{ serial: 'emulator-5558', state: 'device' }],
      onEmuKill: serial => {
        adb.state.rows = adb.state.rows.filter(row => row.serial !== serial)
      },
    })
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')] }),
      adb,
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.stop({ serial: 'emulator-5558' })
    assert.equal(result.ok, true, result.message)
    assert.match(result.message, /已停止「forge_unit」（emulator-5558）/)
    assert.deepEqual(adb.state.emuKillCalls, ['emulator-5558'])
    // The emulator was never tracked, so the durable state stays empty.
    assert.deepEqual((await emulator.state()).emulators, [])

    const again = await emulator.stop({ serial: 'emulator-5558' })
    assert.equal(again.ok, true)
    assert.match(again.message, /无需操作/)
    assert.equal(adb.state.emuKillCalls.length, 1, 'an already-stopped serial must not be killed again')
  })

  await test('stop by AVD finds the matching console among connected serials', async () => {
    const space = await workspace()
    /** @type {any} */
    let adb
    adb = fakeAdb({
      // 5554 answers like MuMu (no console); 5558 is the emulator for our AVD.
      emuNames: { 'emulator-5558': 'forge_unit' },
      rows: [{ serial: 'emulator-5554', state: 'device' }, { serial: 'emulator-5558', state: 'device' }],
      onEmuKill: serial => {
        adb.state.rows = adb.state.rows.filter(row => row.serial !== serial)
      },
    })
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')] }),
      adb,
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.stop({ avd: 'forge_unit' })
    assert.equal(result.ok, true, result.message)
    assert.match(result.message, /已停止「forge_unit」（emulator-5558）/)
    assert.deepEqual(adb.state.emuKillCalls, ['emulator-5558'])
  })

  await test('stop refuses MuMu\'s emulator-5554 instead of killing it', async () => {
    const space = await workspace()
    // No console name for 5554: the probe fails exactly like the live MuMu.
    const adb = fakeAdb({ rows: [{ serial: 'emulator-5554', state: 'device' }] })
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')] }),
      adb,
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const result = await emulator.stop({ serial: 'emulator-5554' })
    assert.equal(result.ok, true)
    assert.match(result.message, /不会停止/)
    assert.deepEqual(adb.state.emuKillCalls, [])

    // An AVD-scoped stop must not guess either: no console proves the name.
    const byAvd = await emulator.stop({ avd: 'forge_unit' })
    assert.equal(byAvd.ok, true)
    assert.match(byAvd.message, /没有正在运行的模拟器/)
    assert.deepEqual(adb.state.emuKillCalls, [])
  })

  await test('stop never kills a console whose AVD name does not match', async () => {
    const space = await workspace()
    const adb = fakeAdb({
      emuNames: { 'emulator-5558': 'someone_else' },
      rows: [{ serial: 'emulator-5558', state: 'device' }],
    })
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')] }),
      adb,
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    const mixed = await emulator.stop({ avd: 'forge_unit', serial: 'emulator-5558' })
    assert.equal(mixed.ok, false)
    assert.match(mixed.message, /不是「forge_unit」/)
    assert.deepEqual(adb.state.emuKillCalls, [])

    const byAvd = await emulator.stop({ avd: 'forge_unit' })
    assert.equal(byAvd.ok, true)
    assert.match(byAvd.message, /没有正在运行的模拟器/)
    assert.deepEqual(adb.state.emuKillCalls, [])
  })

  await test('stop kills a tracked emulator once and then reports nothing to do', async () => {
    const space = await workspace()
    await mkdir(space.logDir, { recursive: true })
    const fake = await writeBat(space.dir, 'sleep-long', ['ping -n 40 127.0.0.1 >nul', 'exit /b 0'])
    const launched = startDetached({ command: fake, args: [], logFile: path.join(space.logDir, 'sleep.log') })
    assert.ok(typeof launched.pid === 'number' && launched.pid > 0, launched.error)
    const serial = 'emulator-5672'
    await writeFile(space.stateFile, JSON.stringify({
      version: 1,
      emulators: [{
        avd: 'forge_unit',
        serial,
        port: 5672,
        pid: launched.pid,
        startedAt: Date.now(),
        logPath: path.join(space.logDir, 'sleep.log'),
        headless: true,
      }],
    }), 'utf8')

    const adb = fakeAdb({
      devicesForCall: () => ({ ok: true, rows: [{ serial, state: 'device' }], error: '' }),
      onEmuKill: () => killTree(launched.pid),
    })
    const emulator = createEmulator({
      env: fakeEnv({ emulator: 'C:\\sdk\\emulator\\emulator.exe', avds: [avdRecord('forge_unit')] }),
      adb,
      settings: fakeSettings(),
      tasks: createTasks({ logger: quiet }),
      logger: quiet,
      ...space,
    })
    try {
      const result = await emulator.stop({ avd: 'forge_unit' })
      assert.equal(result.ok, true, result.message)
      assert.match(result.message, /已停止/)
      assert.deepEqual(adb.state.emuKillCalls, [serial])
      assert.equal(isProcessAlive(launched.pid), false)
      assert.deepEqual((await emulator.state()).emulators, [])

      const again = await emulator.stop({ avd: 'forge_unit' })
      assert.equal(again.ok, true)
      assert.match(again.message, /无需操作/)
      assert.equal(adb.state.emuKillCalls.length, 1, 'a second stop must not kill again')
    } finally {
      if (isProcessAlive(launched.pid)) killTree(launched.pid)
    }
  })

  // --- gated real cycle -----------------------------------------------------
  if (process.env.FORGE_E2E !== '1') {
    skip('E2E create → boot → getprop → state → stop → delete', 'FORGE_E2E is not 1')
  } else {
    const realTmp = await mkdtemp(path.join(os.tmpdir(), 'forge-emu-e2e-'))
    const stateFile = path.join(realTmp, 'emulators.json')
    const logDir = path.join(realTmp, 'emulators')
    const settings = createSettings({ filePath: path.join(realTmp, 'settings.json'), logger: quiet })
    const env = createEnvironment({ settings, logger: quiet })
    const avdName = 'forge_impl_avd'
    let report
    try {
      report = await env.probe({ refresh: true })
    } catch (error) {
      report = undefined
      process.stdout.write(`E2E probe failed: ${String(/** @type {any} */ (error)?.message ?? error)}\n`)
    }
    const canRun = report !== undefined
      && report.tools.avdmanager !== ''
      && report.tools.emulator !== ''
      && report.tools.adb !== ''
      && Array.isArray(report.sdk.systemImages)
      && report.sdk.systemImages.length > 0
      && report.sdk.emulator.acceleration.available !== false

    if (!canRun) {
      skip('E2E create → boot → getprop → state → stop → delete', 'emulator/avdmanager/system image/acceleration not available')
    } else {
      const adb = createAdb({ adbPath: () => report.tools.adb, logger: quiet })
      const tasks = createTasks({ logger: quiet })
      const emulator = createEmulator({ env, adb, settings, tasks, logger: quiet, stateFile, logDir })
      const avdManager = createAvdManager({
        env,
        settings,
        logger: quiet,
        isRunning: async name => (await emulator.listRunning()).some(entry => entry.avd.toLowerCase() === name.toLowerCase()),
      })
      let createdOk = false
      let startedOk = false
      let started
      const beganAt = Date.now()

      try {
        await test('E2E create forge_impl_avd from an installed system image', async () => {
          const image = report.sdk.systemImages[0]
          process.stdout.write(`  image: ${image.packageId}\n`)
          const result = await avdManager.create({ name: avdName, image: image.packageId, device: 'medium_phone', force: true })
          assert.equal(result.ok, true, result.message)
          assert.equal(existsSync(result.path), true)
          createdOk = true
          process.stdout.write(`  avd path: ${result.path}\n`)
        })

        if (createdOk) {
          await test('E2E headless boot reaches sys.boot_completed=1 within 6 minutes', async () => {
            const startBegan = Date.now()
            started = await emulator.start({ avd: avdName, headless: true, wait: true, timeoutMs: 360_000 })
            const wallMs = Date.now() - startBegan
            process.stdout.write(`  start: ok=${started.ok} serial=${started.serial} port=${started.port} pid=${started.pid}\n`)
            process.stdout.write(`  start: booted=${started.booted} waitedMs=${started.waitedMs} wallMs=${wallMs} taskId=${started.taskId}\n`)
            assert.equal(started.ok, true, started.message)
            assert.equal(started.booted, true)
            assert.match(started.serial, /^emulator-\d+$/)
            assert.notEqual(started.serial, 'emulator-5554', 'must not collide with the MuMu device')
            startedOk = true
          })
        } else {
          skip('E2E headless boot', 'AVD create failed')
        }

        if (startedOk) {
          await test('E2E adb reads sys.boot_completed=1 from the new emulator', async () => {
            const result = await adb.shell(started.serial, ['getprop', 'sys.boot_completed'], { timeoutMs: 10_000 })
            const value = String(result.stdout ?? '').trim()
            process.stdout.write(`  adb -s ${started.serial} shell getprop sys.boot_completed -> ${value}\n`)
            assert.equal(value, '1')
          })

          await test('E2E a fresh module instance still sees the live emulator', async () => {
            const fresh = createEmulator({ env, adb, settings, tasks, logger: quiet, stateFile, logDir })
            const state = await fresh.state()
            process.stdout.write(`  state file: ${stateFile}\n`)
            const entry = state.emulators.find(item => item.serial === started.serial)
            assert.ok(entry !== undefined, JSON.stringify(state))
            assert.equal(entry.avd, avdName)
            assert.ok(entry.pid > 0)
            assert.equal(entry.port, started.port)
          })

          await test('E2E stop by serial works after the plugin loses its tracking', async () => {
            // Simulate a plugin reload that lost the durable state: the page must
            // still be able to stop the running AVD it shows.
            await rm(stateFile, { force: true })
            const forgetful = createEmulator({ env, adb, settings, tasks, logger: quiet, stateFile, logDir })
            assert.deepEqual((await forgetful.state()).emulators, [])
            const result = await forgetful.stop({ serial: started.serial })
            process.stdout.write(`  stop(serial): ${result.message}\n`)
            assert.equal(result.ok, true, result.message)
            assert.match(result.message, /已停止/)
            const rows = (await adb.devices()).rows
            assert.equal(rows.some(row => String(row.serial) === started.serial), false)
            assert.deepEqual((await forgetful.state()).emulators, [])
            startedOk = false
          })

          await test('E2E stop is idempotent', async () => {
            const again = await emulator.stop({ avd: avdName })
            assert.equal(again.ok, true, again.message)
            assert.match(again.message, /无需操作|没有正在运行的模拟器/)
          })
        } else {
          skip('E2E adb getprop / fresh state / stop', 'emulator did not boot')
        }

        // A third-party emulator that borrows an emulator-* serial must never be
        // killed. Guarded by a console probe so this never fires at a real one.
        const e2eRows = await adb.devices()
        const mumuRow = e2eRows.rows.find(row => String(row.serial) === 'emulator-5554')
        const mumuProbe = mumuRow === undefined
          ? undefined
          : await adb.run(['emu', 'avd', 'name'], { serial: 'emulator-5554', timeoutMs: 10_000, mustSucceed: false })
        if (mumuRow === undefined) {
          skip('E2E MuMu emulator-5554 refusal', 'emulator-5554 is not connected')
        } else if (mumuProbe.ok && parseEmuAvdName(mumuProbe.stdout) !== '') {
          skip('E2E MuMu emulator-5554 refusal', 'emulator-5554 answers a real emulator console')
        } else {
          await test('E2E MuMu emulator-5554 is refused, not killed', async () => {
            const result = await emulator.stop({ serial: 'emulator-5554' })
            process.stdout.write(`  stop(5554): ${result.message}\n`)
            assert.equal(result.ok, true)
            assert.match(result.message, /不会停止/)
            const still = (await adb.devices()).rows.some(row => String(row.serial) === 'emulator-5554')
            assert.equal(still, true, 'MuMu must still be running after the refusal')
          })
        }

        await test('E2E delete removes the AVD', async () => {
          assert.equal(createdOk, true, 'nothing was created')
          const result = await avdManager.delete({ name: avdName })
          assert.equal(result.ok, true, result.message)
          createdOk = false
        })
      } finally {
        // Never leave a process or an AVD behind, whatever failed above.
        try {
          for (const entry of await emulator.listRunning()) {
            const stopped = await emulator.stop({ avd: entry.avd })
            if (stopped.ok !== true || isProcessAlive(entry.pid)) killTree(entry.pid)
          }
          if (startedOk && started !== undefined && isProcessAlive(started.pid)) killTree(started.pid)
        } catch (error) {
          process.stdout.write(`WARN cleanup stop: ${String(/** @type {any} */ (error)?.message ?? error)}\n`)
        }
        if (createdOk) {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const deleted = await avdManager.delete({ name: avdName })
            if (deleted.ok === true) {
              createdOk = false
              break
            }
            await sleep(1_500)
          }
          if (createdOk) process.stdout.write(`WARN cleanup delete failed for ${avdName}\n`)
        }
        await rm(realTmp, { recursive: true, force: true }).catch(() => {})
        process.stdout.write(`  E2E wall time: ${Date.now() - beganAt}ms\n`)
      }
    }
  }

  process.stdout.write(`\n${passed} passed, ${failed} failed, ${skipped} skipped\n`)
  if (failed > 0) {
    process.stdout.write('FAILURES\n')
    process.exitCode = 1
  } else {
    process.stdout.write('ALL PASS\n')
  }
}

/** Poll (bounded) until a pid disappears. */
async function waitForPid(pid, timeoutMs) {
  const began = Date.now()
  for (;;) {
    if (!isProcessAlive(pid)) return true
    if (Date.now() - began >= timeoutMs) return false
    await sleep(250)
  }
}

await main()


