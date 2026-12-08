/**
 * Tests for the two additions that are easy to get wrong: AVD snapshots
 * (`lib/emulator.js`) and hardware-config editing (`lib/avd.js`).
 *
 * Everything here runs against temporary directories and fake adb/env objects,
 * so it works without a device. The one case that needs a real emulator — the
 * complete create → boot → snapshot save → load → restart from snapshot →
 * delete → stop → delete AVD cycle — is gated behind FORGE_E2E=1 because it
 * boots an AVD and takes a couple of minutes.
 *
 * The console command words asserted below were verified against emulator
 * 37.3.10 on this machine: `adb -s <serial> emu avd snapshot save|load|delete
 * <name>` (the console also accepts `del`), and the `avd snapshot get` reply
 * that marks the loaded snapshot. Failures print `KO: …` while still exiting 0,
 * which is why every reply is parsed instead of trusting the exit code.
 *
 * Run with:
 *   node test/avd-extra.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAdb } from '../packages/core/lib/adb.js'
import { createAvdManager, parseSizeMb, validateConfigChanges } from '../packages/avd/avd.js'
import {
  buildStartArgs,
  createEmulator,
  listSnapshots,
  validateSnapshotName,
} from '../packages/avd/emulator.js'
import { createEnvironment } from '../packages/core/lib/env.js'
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

/** A fake environment report centred on the fields the emulator reads. */
function fakeEnv({ emulator = 'C:\\sdk\\emulator\\emulator.exe', avds = [], acceleration = null, adb = 'adb.exe', sdkDir = 'E:\\AndroidSDK' } = {}) {
  const report = {
    tools: { emulator, adb, avdmanager: '', sdkmanager: '' },
    sdk: {
      dir: sdkDir,
      emulator: {
        path: emulator,
        installed: emulator !== '',
        acceleration: { available: acceleration, detail: acceleration === false ? 'WHPX is not installed' : '' },
      },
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
 * A fake adb that answers the console calls snapshot code makes.
 *
 * `snapshotReplies` is keyed by the console verb (`save`, `load`, `delete`,
 * `get`) so a test can hand back a real `KO: …` reply without a device.
 */
function fakeAdb({ emuNames = {}, snapshotReplies = {}, rows = [], boot = '1', avdPath = '' } = {}) {
  const state = { runCalls: [], shellCalls: [], rows }
  const ok = stdout => ({ ok: true, stdout, stderr: '', code: 0 })
  return {
    state,
    available() {
      return true
    },
    executable() {
      return 'adb.exe'
    },
    async devices() {
      return { ok: true, rows: state.rows, error: '' }
    },
    async run(args, options = {}) {
      state.runCalls.push({ args: [...args], serial: options.serial ?? '' })
      if (args[0] === 'emu' && args[1] === 'avd' && args[2] === 'name') {
        const name = emuNames[options.serial]
        if (typeof name === 'string' && name !== '') return ok(`${name}\n\nOK\n`)
        // The exact failure MuMu produces on this machine.
        return { ok: false, stdout: '', stderr: `error: could not connect to TCP port ${options.serial}: connection refused`, code: 1 }
      }
      if (args[0] === 'emu' && args[1] === 'avd' && args[2] === 'path') {
        if (avdPath === '') return { ok: false, stdout: '', stderr: 'KO: not implemented', code: 0 }
        return ok(`${avdPath}\n\nOK\n`)
      }
      if (args[0] === 'emu' && args[1] === 'avd' && args[2] === 'snapshot') {
        const reply = snapshotReplies[args[3]]
        if (reply === undefined) return ok('OK\n')
        return typeof reply === 'function' ? reply(args[4]) : reply
      }
      return { ok: false, stdout: '', stderr: 'unsupported command', code: 1 }
    },
    async shell(serial, command) {
      state.shellCalls.push([serial, command])
      return ok(`${boot}\n`)
    },
    async emuKill() {
      return ok('OK: killing emulator, bye bye\n')
    },
  }
}

/** Build an emulator controller around a fake environment and a temp state dir. */
async function makeEmulator({ avds = [], adb, settingsPatch, emulator = 'C:\\sdk\\emulator\\emulator.exe' } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-emu-'))
  const controller = createEmulator({
    env: fakeEnv({ emulator, avds }),
    adb: adb ?? fakeAdb(),
    settings: fakeSettings(settingsPatch),
    tasks: createTasks({ logger: quiet }),
    logger: quiet,
    stateFile: path.join(dir, 'emulators.json'),
    logDir: path.join(dir, 'emulators'),
  })
  return { controller, dir }
}

/** Write an AVD record's folder with a snapshot of the given files. */
async function makeSnapshot(avdDir, name, files = { 'ram.bin': 1000 }, mtimeMs) {
  const folder = path.join(avdDir, 'snapshots', name)
  await mkdir(folder, { recursive: true })
  for (const [file, bytes] of Object.entries(files)) {
    await writeFile(path.join(folder, file), Buffer.alloc(bytes, 7))
  }
  if (Number.isFinite(mtimeMs)) {
    const date = new Date(mtimeMs)
    for (const file of Object.keys(files)) await utimes(path.join(folder, file), date, date)
    await utimes(folder, date, date)
  }
  return folder
}

/** Create `<root>/<name>.ini` + `<name>.avd/config.ini` and return both paths. */
async function makeAvd(root, name, configText) {
  const dir = path.join(root, `${name}.avd`)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(root, `${name}.ini`), `path=${dir}\n`, 'utf8')
  if (typeof configText === 'string') await writeFile(path.join(dir, 'config.ini'), configText, 'utf8')
  return { dir, iniPath: path.join(root, `${name}.ini`), configPath: path.join(dir, 'config.ini') }
}

/**
 * Run a test inside a temporary ANDROID_AVD_HOME so `scanAvdFiles` only sees
 * the AVDs that test writes (avd-files.js re-reads the variable on every scan).
 */
async function withAvdHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-home-'))
  const previous = process.env.ANDROID_AVD_HOME
  process.env.ANDROID_AVD_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.ANDROID_AVD_HOME
    else process.env.ANDROID_AVD_HOME = previous
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

/** An AVD manager backed by a temp ANDROID_AVD_HOME. */
function makeAvdManager(home, options = {}) {
  return createAvdManager({
    env: fakeEnv({ tools: {}, sdk: { systemImages: [] }, avds: [] }),
    settings: createSettings({ filePath: path.join(home, 'settings.json'), logger: quiet }),
    logger: quiet,
    ...options,
  })
}

const EXAMPLE_CONFIG = [
  '# generated by avdmanager; hand edits are preserved',
  'hw.ramSize=2G',
  'vm.heapSize=228M',
  'hw.gps=yes',
  'hw.keyboard=no',
  'hw.camera.back=emulated',
  'hw.camera.front=none',
  'disk.dataPartition.size=10G',
  'showDeviceFrame=yes',
  'hw.cpu.ncore=4',
  '',
].join('\n')

async function main() {
  // --- snapshot names -------------------------------------------------------
  await test('validateSnapshotName accepts ordinary names', () => {
    for (const name of ['quick', 'before_upgrade', 'Pixel.7', 'a-b_c.1', 'default_boot', 'x'.repeat(64)]) {
      assert.equal(validateSnapshotName(name).ok, true, name)
    }
    // Surrounding whitespace is trimmed, the name itself is not rewritten.
    assert.equal(validateSnapshotName('  quick  ').name, 'quick')
  })

  await test('validateSnapshotName rejects empty, spaced, traversal and long names', () => {
    for (const name of ['', '   ', 'has space', '../evil', 'a/b', 'a\\b', '.', '..', '名字', 'x'.repeat(65)]) {
      const result = validateSnapshotName(name)
      assert.equal(result.ok, false, `should reject ${JSON.stringify(name)}`)
      assert.match(result.message, /不合法|需要/, JSON.stringify(name))
    }
  })

  // --- listSnapshots (pure filesystem) -------------------------------------
  await test('listSnapshots sizes folders, sorts newest first and sums bytes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-list-'))
    const avdDir = path.join(root, 'fake.avd')
    await mkdir(path.join(avdDir, 'snapshots'), { recursive: true })
    const now = Date.now()
    await makeSnapshot(avdDir, 'older', { 'ram.bin': 1000, 'snapshot.pb': 24 }, now - 60_000)
    await makeSnapshot(avdDir, 'newer', { 'ram.bin': 2000 }, now)
    // Junk that must not show up as a snapshot: a stray file and a folder
    // whose name the console/filesystem would never accept.
    await writeFile(path.join(avdDir, 'snapshots', 'snapshots.img'), 'legacy', 'utf8')
    await mkdir(path.join(avdDir, 'snapshots', 'bad name'), { recursive: true })

    const listed = await listSnapshots({ name: 'fake', path: avdDir })
    assert.equal(listed.ok, true, listed.message)
    assert.equal(listed.name, 'fake')
    assert.equal(listed.path, path.join(avdDir, 'snapshots'))
    assert.deepEqual(listed.items.map(item => item.name), ['newer', 'older'])
    assert.equal(listed.items[0].bytes, 2000)
    assert.equal(listed.items[1].bytes, 1024)
    assert.equal(listed.totalBytes, 3024)
    assert.equal(listed.items.every(item => item.mtimeMs > 0), true)
    assert.equal(listed.items.every(item => item.current === false), true)
    assert.match(listed.message, /2 个快照/)
    await rm(root, { recursive: true, force: true })
  })

  await test('listSnapshots reports an empty dir, a missing dir and a bad record', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-list2-'))
    const empty = path.join(root, 'empty.avd')
    await mkdir(empty, { recursive: true })
    const noDir = await listSnapshots({ name: 'empty', path: empty })
    assert.equal(noDir.ok, true)
    assert.deepEqual(noDir.items, [])
    assert.equal(noDir.totalBytes, 0)
    assert.match(noDir.message, /还没有快照/)

    const missing = await listSnapshots({ name: 'gone', path: path.join(root, 'gone.avd') })
    assert.equal(missing.ok, true)
    assert.deepEqual(missing.items, [])

    const broken = await listSnapshots({ name: 'broken', path: '' })
    assert.equal(broken.ok, false)
    assert.match(broken.message, /没有目录/)
    await rm(root, { recursive: true, force: true })
  })

  // --- start/buildStartArgs snapshot support -------------------------------
  await test('buildStartArgs adds -snapshot and drops it for a cold boot', () => {
    assert.deepEqual(
      buildStartArgs({ avd: 'phone', port: 5556, snapshot: 'quick' }),
      ['-avd', 'phone', '-port', '5556', '-no-boot-anim', '-no-audio', '-snapshot', 'quick'],
    )
    // A cold boot deliberately discards quickboot state: the flag is skipped.
    const cold = buildStartArgs({ avd: 'phone', port: 5556, coldBoot: true, snapshot: 'quick' })
    assert.equal(cold.includes('-snapshot'), false)
    assert.equal(cold.includes('-no-snapshot'), true)
    // Headless keeps the software renderer, and the snapshot stays last before extraArgs.
    const headless = buildStartArgs({ avd: 'phone', port: 5556, headless: true, snapshot: 'quick' })
    assert.deepEqual(headless.slice(-4), ['-gpu', 'swiftshader_indirect', '-snapshot', 'quick'])
    assert.equal(buildStartArgs({ avd: 'phone', port: 5556, snapshot: '   ' }).includes('-snapshot'), false)
    const withExtra = buildStartArgs({ avd: 'phone', port: 5556, snapshot: 'quick', extraArgs: '-verbose' })
    assert.deepEqual(withExtra.slice(-3), ['-snapshot', 'quick', '-verbose'])
  })

  await test('start refuses snapshot together with a cold boot', async () => {
    const space = await makeEmulator({ avds: [{ name: 'forge_unit', path: 'C:\\avd\\forge_unit.avd', imageMissing: false }] })
    const explicit = await space.controller.start({ avd: 'forge_unit', coldBoot: true, snapshot: 'quick' })
    assert.equal(explicit.ok, false)
    assert.match(explicit.message, /冷启动/)
    assert.match(explicit.message, /snapshot/)

    const fromSetting = await makeEmulator({
      avds: [{ name: 'forge_unit', path: 'C:\\avd\\forge_unit.avd', imageMissing: false }],
      settingsPatch: { coldBoot: true },
    })
    const viaSettings = await fromSetting.controller.start({ avd: 'forge_unit', snapshot: 'quick' })
    assert.equal(viaSettings.ok, false)
    assert.match(viaSettings.message, /冷启动/)
    // Neither attempt may spawn a process or write durable state.
    assert.deepEqual((await space.controller.state()).emulators, [])
    assert.deepEqual((await fromSetting.controller.state()).emulators, [])
  })

  await test('start refuses a snapshot that is not on disk and lists the real ones', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-start-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    await makeSnapshot(avdDir, 'known', { 'ram.bin': 128 })
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }] })
    const result = await space.controller.start({ avd: 'snap_unit', snapshot: 'typo' })
    assert.equal(result.ok, false)
    assert.match(result.message, /没有名为「typo」/)
    assert.match(result.message, /known/)
    assert.deepEqual((await space.controller.state()).emulators, [])
    await rm(root, { recursive: true, force: true })
  })

  // --- console save/load/delete --------------------------------------------
  await test('snapshotSave sends the verified console command and reports it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-save-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    await mkdir(avdDir, { recursive: true })
    const adb = fakeAdb({ emuNames: { 'emulator-5598': 'snap_unit' } })
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    // The real emulator writes the folder; create it so the settle check passes.
    await makeSnapshot(avdDir, 'quick', { 'ram.bin': 512 })
    const result = await space.controller.snapshotSave({ avd: 'snap_unit', serial: 'emulator-5598', name: 'quick', settleMs: 0 })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.name, 'quick')
    assert.deepEqual(adb.state.runCalls[0].args, ['emu', 'avd', 'snapshot', 'save', 'quick'])
    assert.equal(adb.state.runCalls[0].serial, 'emulator-5598')
    assert.match(result.message, /已保存快照「quick」/)

    // A console that answers OK without writing anything must not be reported
    // as a snapshot on disk (emulator writes can lag behind the reply).
    const missing = await space.controller.snapshotSave({ avd: 'snap_unit', serial: 'emulator-5598', name: 'quick2', settleMs: 0 })
    assert.equal(missing.ok, true)
    assert.match(missing.message, /没在磁盘上看到/)
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshotSave refuses when no emulator is running', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-save2-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    await mkdir(avdDir, { recursive: true })
    const adb = fakeAdb()
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    const result = await space.controller.snapshotSave({ avd: 'snap_unit', name: 'quick' })
    assert.equal(result.ok, false)
    assert.match(result.message, /没有在运行/)
    assert.match(result.message, /action=start/)
    assert.deepEqual(adb.state.runCalls, [])
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshotSave rejects an invalid name before any adb call', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-save3-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    await mkdir(avdDir, { recursive: true })
    const adb = fakeAdb({ emuNames: { 'emulator-5598': 'snap_unit' } })
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    for (const name of ['bad name', '../evil', '']) {
      const result = await space.controller.snapshotSave({ avd: 'snap_unit', serial: 'emulator-5598', name })
      assert.equal(result.ok, false, JSON.stringify(name))
      assert.match(result.message, /不合法|需要/)
    }
    assert.deepEqual(adb.state.runCalls, [])
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshotLoad sends the console load command and surfaces its KO text', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-load-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    await makeSnapshot(avdDir, 'gone', { 'ram.bin': 64 })
    const adb = fakeAdb({
      snapshotReplies: {
        // The exact two lines emulator 37.3.10 prints for a missing snapshot,
        // with exit code 0.
        load: {
          ok: true,
          code: 0,
          stderr: '',
          stdout: "KO: Device 'cache' does not have the requested snapshot 'gone'\nKO: Snapshot load failure: snapshot doesn't exist\n",
        },
      },
    })
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    const result = await space.controller.snapshotLoad({ avd: 'snap_unit', serial: 'emulator-5598', name: 'gone', waitMs: 0 })
    assert.equal(result.ok, false)
    assert.match(result.message, /does not have the requested snapshot/)
    const call = adb.state.runCalls.find(entry => entry.args[2] === 'snapshot')
    assert.deepEqual(call.args, ['emu', 'avd', 'snapshot', 'load', 'gone'])
    assert.equal(call.serial, 'emulator-5598')
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshotLoad checks the folder and names what does exist', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-load2-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    await makeSnapshot(avdDir, 'other', { 'ram.bin': 64 })
    const adb = fakeAdb()
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    const result = await space.controller.snapshotLoad({ avd: 'snap_unit', serial: 'emulator-5598', name: 'nope' })
    assert.equal(result.ok, false)
    assert.match(result.message, /没有名为「nope」/)
    assert.match(result.message, /other/)
    assert.deepEqual(adb.state.runCalls, [], 'a missing snapshot must not reach the console')
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshotDelete uses the console while the emulator runs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-del-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    await makeSnapshot(avdDir, 'quick', { 'ram.bin': 64 })
    const adb = fakeAdb({ emuNames: { 'emulator-5598': 'snap_unit' } })
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    const result = await space.controller.snapshotDelete({ avd: 'snap_unit', serial: 'emulator-5598', name: 'quick', settleMs: 0 })
    assert.equal(result.ok, true, result.message)
    assert.deepEqual(adb.state.runCalls[0].args, ['emu', 'avd', 'snapshot', 'delete', 'quick'])
    assert.match(result.message, /已删除快照「quick」/)
    // The fake console does not touch the disk: the result says so instead of
    // pretending the folder is gone.
    assert.match(result.message, /还没消失/)
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshotDelete deletes the folder directly while stopped', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-del2-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    const folder = await makeSnapshot(avdDir, 'gone', { 'ram.bin': 64, 'snapshot.pb': 8 })
    const adb = fakeAdb()
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    const result = await space.controller.snapshotDelete({ avd: 'snap_unit', name: 'gone', settleMs: 0 })
    assert.equal(result.ok, true, result.message)
    assert.equal(existsSync(folder), false)
    assert.match(result.message, /直接删的/)
    assert.deepEqual(adb.state.runCalls, [], 'a stopped AVD needs no console command')
    // Deleting again is a no-op that still reports success.
    const again = await space.controller.snapshotDelete({ avd: 'snap_unit', name: 'gone', settleMs: 0 })
    assert.equal(again.ok, true)
    assert.match(again.message, /没有名为|已经删掉/)
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshotDelete warns about the quickboot snapshot', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-del3-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    const folder = await makeSnapshot(avdDir, 'default_boot', { 'ram.bin': 64 })
    const adb = fakeAdb()
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })
    const result = await space.controller.snapshotDelete({ avd: 'snap_unit', name: 'default_boot', settleMs: 0 })
    assert.equal(result.ok, true, result.message)
    assert.match(result.message, /快速启动/)
    assert.match(result.message, /冷启动/)
    assert.equal(existsSync(folder), false)
    await rm(root, { recursive: true, force: true })
  })

  await test('snapshots lists disk snapshots and marks the one the console loaded', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-snap-'))
    const avdDir = path.join(root, 'snap_unit.avd')
    const now = Date.now()
    await makeSnapshot(avdDir, 'older', { 'ram.bin': 1000 }, now - 60_000)
    await makeSnapshot(avdDir, 'newer', { 'ram.bin': 2000 }, now)
    const adb = fakeAdb({ emuNames: { 'emulator-5598': 'snap_unit' }, snapshotReplies: { get: { ok: true, stdout: 'newer\n\nOK\n', stderr: '', code: 0 } } })
    const space = await makeEmulator({ avds: [{ name: 'snap_unit', path: avdDir, imageMissing: false }], adb })

    const stopped = await space.controller.snapshots({ avd: 'snap_unit' })
    assert.equal(stopped.ok, true, stopped.message)
    assert.deepEqual(stopped.items.map(item => item.name), ['newer', 'older'])
    assert.equal(stopped.items.every(item => item.current === false), true)
    assert.match(stopped.message, /模拟器没在运行/)
    assert.deepEqual(adb.state.runCalls, [])

    const running = await space.controller.snapshots({ avd: 'snap_unit', serial: 'emulator-5598' })
    assert.equal(running.ok, true, running.message)
    assert.equal(running.name, 'snap_unit')
    assert.equal(running.path, path.join(avdDir, 'snapshots'))
    assert.equal(running.items[0].name, 'newer')
    assert.equal(running.items[0].current, true)
    assert.equal(running.items[1].current, false)
    assert.equal(running.totalBytes, 3000)
    assert.deepEqual(adb.state.runCalls[0].args, ['emu', 'avd', 'snapshot', 'get'])
    await rm(root, { recursive: true, force: true })
  })

  // --- hardware config ------------------------------------------------------
  await test('config reads config.ini and types the curated fields', async () => {
    await withAvdHome(async home => {
      const avd = await makeAvd(home, 'cfg_unit', EXAMPLE_CONFIG)
      const manager = makeAvdManager(home)
      const result = await manager.config({ name: 'cfg_unit' })
      assert.equal(result.ok, true, result.message)
      assert.equal(result.name, 'cfg_unit')
      assert.equal(result.path, avd.configPath)
      assert.equal(result.values['hw.ramSize'], '2G')
      assert.equal(result.values['hw.cpu.ncore'], '4')
      assert.match(result.message, /常用项/)

      const byKey = Object.fromEntries(result.editable.map(field => [field.key, field]))
      assert.equal(byKey['hw.ramSize'].kind, 'number')
      assert.equal(byKey['hw.ramSize'].min, 512)
      assert.equal(byKey['hw.ramSize'].max, 8192)
      assert.equal(byKey['hw.ramSize'].current, 2048, 'hw.ramSize=2G must be reported as 2048 MB')
      assert.equal(byKey['vm.heapSize'].current, 228)
      assert.equal(byKey['hw.gps'].kind, 'boolean')
      assert.equal(byKey['hw.gps'].current, true)
      assert.equal(byKey['hw.keyboard'].current, false)
      assert.equal(byKey['hw.camera.back'].kind, 'enum')
      assert.deepEqual(byKey['hw.camera.back'].values, ['none', 'emulated', 'webcam0'])
      assert.equal(byKey['hw.camera.back'].current, 'emulated')
      assert.equal(byKey['disk.dataPartition.size'].kind, 'size')
      assert.equal(byKey['disk.dataPartition.size'].current, '10G')
      assert.equal(byKey['disk.dataPartition.size'].min, '256M')
      assert.equal(byKey['disk.dataPartition.size'].max, '64G')
      assert.equal(byKey['showDeviceFrame'].current, true)
      // An absent key is null, not a made-up default.
      assert.equal(byKey['hw.audioInput'].current, null)
      // Every entry is renderable on its own.
      assert.equal(result.editable.length, 12)
      for (const field of result.editable) {
        assert.ok(typeof field.key === 'string' && field.key !== '')
        assert.ok(typeof field.label === 'string' && field.label !== '')
        assert.ok(typeof field.description === 'string' && field.description !== '')
        assert.ok(['boolean', 'number', 'enum', 'size'].includes(field.kind))
      }
    })
  })

  await test('config explains a missing AVD and a missing config.ini', async () => {
    await withAvdHome(async home => {
      const manager = makeAvdManager(home)
      const missingAvd = await manager.config({ name: 'nope_unit' })
      assert.equal(missingAvd.ok, false)
      assert.match(missingAvd.message, /没有找到/)
      assert.deepEqual(missingAvd.editable, [])

      await makeAvd(home, 'broken_unit', undefined)
      const broken = await manager.config({ name: 'broken_unit' })
      assert.equal(broken.ok, false)
      assert.match(broken.message, /没有 config\.ini/)
    })
  })

  await test('validateConfigChanges coerces numbers, sizes and booleans', () => {
    const good = validateConfigChanges({
      'hw.ramSize': '4096',
      'vm.heapSize': 512,
      'hw.gps': true,
      'hw.keyboard': 'no',
      'hw.camera.back': 'webcam0',
      'disk.dataPartition.size': '4G',
    })
    assert.equal(good.ok, true, JSON.stringify(good.errors))
    assert.deepEqual(good.cleaned, {
      'hw.ramSize': '4096',
      'vm.heapSize': '512',
      'hw.gps': 'yes',
      'hw.keyboard': 'no',
      'hw.camera.back': 'webcam0',
      'disk.dataPartition.size': '4096M',
    })
    assert.deepEqual(good.errors, [])

    // Both size spellings are honoured by the emulator (measured on 37.3.10:
    // plain 4096 and 4096M each booted a 3920 MB guest), so a number can be
    // given either way. A 1536 MB request was clamped to ~2.5 GB by the API 36
    // Play Store image — that is the image's minimum, not a parse failure.
    assert.equal(validateConfigChanges({ 'hw.ramSize': '2G' }).cleaned['hw.ramSize'], '2048')
    assert.equal(validateConfigChanges({ 'vm.heapSize': '228M' }).cleaned['vm.heapSize'], '228')
    assert.equal(validateConfigChanges({ 'disk.dataPartition.size': '800m' }).cleaned['disk.dataPartition.size'], '800M')
    assert.equal(validateConfigChanges({ 'disk.dataPartition.size': 1024 }).cleaned['disk.dataPartition.size'], '1024M')
    assert.equal(validateConfigChanges({ 'hw.gps': 'YES' }).cleaned['hw.gps'], 'yes')
    assert.equal(validateConfigChanges({ 'hw.gps': 0 }).cleaned['hw.gps'], 'no')
    assert.equal(validateConfigChanges({ 'hw.camera.front': 'NONE' }).cleaned['hw.camera.front'], 'none')
  })

  await test('validateConfigChanges rejects unknown and invalid values as a whole', () => {
    const unknown = validateConfigChanges({ 'hw.ramSize': 4096, 'hw.wifi': 'yes' })
    assert.equal(unknown.ok, false)
    assert.deepEqual(unknown.cleaned, {}, 'a rejected set must not leak partial values')
    assert.equal(unknown.errors.length, 1)
    assert.equal(unknown.errors[0].key, 'hw.wifi')
    assert.match(unknown.errors[0].message, /不认识/)
    assert.match(unknown.errors[0].message, /hw\.ramSize/)

    const outOfRange = validateConfigChanges({ 'hw.ramSize': 128, 'vm.heapSize': 4096 })
    assert.equal(outOfRange.ok, false)
    assert.equal(outOfRange.errors.length, 2)
    assert.match(outOfRange.errors[0].message, /512–8192/)
    assert.match(outOfRange.errors[1].message, /16–1024/)

    assert.match(validateConfigChanges({ 'disk.dataPartition.size': '100M' }).errors[0].message, /256M–64G/)
    assert.equal(validateConfigChanges({ 'disk.dataPartition.size': '65G' }).errors.length, 1)
    assert.equal(validateConfigChanges({ 'disk.dataPartition.size': 'big' }).errors.length, 1)
    assert.equal(validateConfigChanges({ 'hw.camera.back': 'telephoto' }).errors.length, 1)
    assert.match(validateConfigChanges({ 'hw.camera.back': 'telephoto' }).errors[0].message, /none \/ emulated \/ webcam0/)
    assert.match(validateConfigChanges({ 'hw.gps': 'maybe' }).errors[0].message, /yes 或 no/)
    assert.match(validateConfigChanges({ 'hw.ramSize': 'abc' }).errors[0].message, /数字/)

    for (const bad of [{}, null, undefined, [], 'hw.gps=yes']) {
      const result = validateConfigChanges(bad)
      assert.equal(result.ok, false, JSON.stringify(bad))
      assert.equal(result.errors.length > 0, true)
    }
  })

  await test('parseSizeMb understands the spellings config.ini uses', () => {
    assert.equal(parseSizeMb('2G'), 2048)
    assert.equal(parseSizeMb('4g'), 4096)
    assert.equal(parseSizeMb('800M'), 800)
    assert.equal(parseSizeMb('1024'), 1024)
    assert.equal(parseSizeMb('1.5G'), 1536)
    assert.equal(parseSizeMb('2 GB'), 2048)
    assert.equal(parseSizeMb(2048), 2048)
    assert.equal(parseSizeMb(''), undefined)
    assert.equal(parseSizeMb('big'), undefined)
    assert.equal(parseSizeMb('-5'), undefined)
    assert.equal(parseSizeMb(0), undefined)
    assert.equal(parseSizeMb(null), undefined)
  })

  await test('updateConfig rewrites config.ini, backs up once and refreshes config()', async () => {
    await withAvdHome(async home => {
      const avd = await makeAvd(home, 'edit_unit', EXAMPLE_CONFIG)
      const manager = makeAvdManager(home)
      const result = await manager.updateConfig({
        name: 'edit_unit',
        changes: { 'hw.ramSize': 4096, 'hw.gps': false, 'disk.dataPartition.size': '8G' },
      })
      assert.equal(result.ok, true, result.message)
      assert.deepEqual(result.applied, {
        'hw.ramSize': '4096',
        'hw.gps': 'no',
        'disk.dataPartition.size': '8192M',
      })
      assert.match(result.message, /hw\.ramSize/)
      assert.match(result.message, /重启/)
      assert.match(result.message, /备份/)

      const text = await readFile(avd.configPath, 'utf8')
      assert.match(text, /^hw\.ramSize=4096$/m)
      assert.match(text, /^hw\.gps=no$/m)
      assert.match(text, /^disk\.dataPartition\.size=8192M$/m)
      // Everything else survives: comments, unknown keys, other values.
      assert.match(text, /^# generated by avdmanager; hand edits are preserved$/m)
      assert.match(text, /^hw\.cpu\.ncore=4$/m)
      assert.match(text, /^hw\.camera\.back=emulated$/m)
      assert.equal(text.match(/hw\.ramSize=/g)?.length, 1)
      // No temp file left behind by the atomic replace.
      const names = await readdir(avd.dir)
      assert.equal(names.some(name => name.includes('.tmp-')), false, names.join(','))

      const backupPath = `${avd.configPath}.bak`
      assert.equal(existsSync(backupPath), true)
      assert.equal(await readFile(backupPath, 'utf8'), EXAMPLE_CONFIG)

      // A second edit must not overwrite the original backup.
      const second = await manager.updateConfig({ name: 'edit_unit', changes: { 'vm.heapSize': 256 } })
      assert.equal(second.ok, true, second.message)
      assert.equal(await readFile(backupPath, 'utf8'), EXAMPLE_CONFIG)
      assert.match(await readFile(avd.configPath, 'utf8'), /^vm\.heapSize=256$/m)

      const after = await manager.config({ name: 'edit_unit' })
      assert.equal(after.ok, true)
      assert.equal(after.values['hw.ramSize'], '4096')
      assert.equal(after.values['hw.gps'], 'no')
      assert.equal(after.values['vm.heapSize'], '256')
      // The typed view reads both spellings back as MB.
      const typed = Object.fromEntries(after.editable.map(field => [field.key, field.current]))
      assert.equal(typed['hw.ramSize'], 4096)
      assert.equal(typed['vm.heapSize'], 256)
    })
  })

  await test('updateConfig is all-or-nothing and leaves the file alone', async () => {
    await withAvdHome(async home => {
      const avd = await makeAvd(home, 'edit_unit', EXAMPLE_CONFIG)
      const manager = makeAvdManager(home)
      const result = await manager.updateConfig({
        name: 'edit_unit',
        changes: { 'hw.ramSize': 4096, 'hw.wifi': 'yes' },
      })
      assert.equal(result.ok, false)
      assert.match(result.message, /不认识/)
      assert.deepEqual(result.errors.map(entry => entry.key), ['hw.wifi'])
      assert.deepEqual(result.applied, {})
      assert.equal(await readFile(avd.configPath, 'utf8'), EXAMPLE_CONFIG)
      // A refused change must not even create the backup.
      assert.equal(existsSync(`${avd.configPath}.bak`), false)
    })
  })

  await test('updateConfig refuses while the AVD is running', async () => {
    await withAvdHome(async home => {
      const avd = await makeAvd(home, 'busy_unit', EXAMPLE_CONFIG)
      const manager = makeAvdManager(home, { isRunning: async () => true })
      const result = await manager.updateConfig({ name: 'busy_unit', changes: { 'hw.ramSize': 4096 } })
      assert.equal(result.ok, false)
      assert.match(result.message, /正在运行/)
      assert.match(result.message, /先停止/)
      assert.deepEqual(result.applied, {})
      assert.equal(await readFile(avd.configPath, 'utf8'), EXAMPLE_CONFIG)
      assert.equal(existsSync(`${avd.configPath}.bak`), false)
    })
  })

  await test('updateConfig reports an unknown AVD', async () => {
    await withAvdHome(async home => {
      const manager = makeAvdManager(home)
      const result = await manager.updateConfig({ name: 'nope_unit', changes: { 'hw.ramSize': 4096 } })
      assert.equal(result.ok, false)
      assert.match(result.message, /没有找到/)
      assert.deepEqual(result.applied, {})
    })
  })

  // --- gated real cycle (FORGE_E2E=1) --------------------------------------
  if (process.env.FORGE_E2E !== '1') {
    skip('E2E create → boot → snapshot save/load/restart → delete → stop → delete AVD', 'FORGE_E2E is not 1')
  } else {
    const realTmp = await mkdtemp(path.join(os.tmpdir(), 'forge-extra-e2e-'))
    const stateFile = path.join(realTmp, 'emulators.json')
    const logDir = path.join(realTmp, 'emulators')
    const settings = createSettings({ filePath: path.join(realTmp, 'settings.json'), logger: quiet })
    const env = createEnvironment({ settings, logger: quiet })
    const avdName = 'forge_snap_e2e'
    const snapshotName = 'e2e_snap'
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
      skip('E2E create → boot → snapshot save/load/restart → delete → stop → delete AVD', 'emulator/avdmanager/system image/acceleration not available')
    } else {
      const adb = createAdb({ adbPath: () => report.tools.adb, logger: quiet })
      const tasks = createTasks({ logger: quiet })
      const emulator = createEmulator({ env, adb, settings, tasks, logger: quiet, stateFile, logDir })
      const avdManager = createAvdManager({
        env,
        settings,
        logger: quiet,
        // The real question "is this AVD running", answered by the emulator
        // module's durable state (the same wiring index.js uses).
        isRunning: async name => (await emulator.listRunning()).some(entry => entry.avd.toLowerCase() === name.toLowerCase()),
      })
      const beganAt = Date.now()
      let createdOk = false
      let started = undefined
      let record = undefined
      try {
        await test('E2E create forge_snap_e2e from an installed image', async () => {
          const image = report.sdk.systemImages[0]
          process.stdout.write(`  image: ${image.packageId}\n`)
          const result = await avdManager.create({ name: avdName, image: image.packageId, device: 'medium_phone', ramMb: 1536, cores: 2, force: true })
          assert.equal(result.ok, true, result.message)
          createdOk = true
          record = (await avdManager.list()).find(item => item.name === avdName)
          assert.ok(record !== undefined, 'the created AVD must be listed')
          process.stdout.write(`  avd path: ${record.path}\n`)
        })

        if (!createdOk) {
          skip('E2E snapshot cycle', 'AVD create failed')
        } else {
          await test('E2E headless boot reaches sys.boot_completed=1', async () => {
            started = await emulator.start({ avd: avdName, headless: true, wait: true, timeoutMs: 240_000 })
            process.stdout.write(`  start: ok=${started.ok} serial=${started.serial} booted=${started.booted} waitedMs=${started.waitedMs}\n`)
            assert.equal(started.ok, true, started.message)
            assert.equal(started.booted, true)
          })

          await test('E2E snapshotSave writes a snapshot that appears on disk', async () => {
            const saveBegan = Date.now()
            const result = await emulator.snapshotSave({ avd: avdName, name: snapshotName })
            process.stdout.write(`  save: ${result.message} (${Date.now() - saveBegan}ms)\n`)
            assert.equal(result.ok, true, result.message)
            const folder = path.join(record.path, 'snapshots', snapshotName)
            assert.equal(existsSync(folder), true, `snapshot folder missing: ${folder}`)
            const listed = await listSnapshots(record)
            const item = listed.items.find(entry => entry.name === snapshotName)
            assert.ok(item !== undefined, JSON.stringify(listed.items))
            assert.ok(item.bytes > 0, 'a snapshot must occupy bytes')
            process.stdout.write(`  snapshot: ${item.name} ${item.bytes} bytes\n`)
          })

          await test('E2E snapshots() reports the saved snapshot', async () => {
            const listed = await emulator.snapshots({ avd: avdName })
            process.stdout.write(`  list: ${listed.items.map(item => `${item.name}${item.current ? ' *' : ''}`).join(', ')}\n`)
            assert.equal(listed.ok, true, listed.message)
            assert.equal(listed.items.some(item => item.name === snapshotName), true)
          })

          await test('E2E snapshotLoad restores the snapshot into the running emulator', async () => {
            const loadBegan = Date.now()
            const result = await emulator.snapshotLoad({ avd: avdName, name: snapshotName, waitMs: 90_000 })
            process.stdout.write(`  load: ${result.message} (${Date.now() - loadBegan}ms)\n`)
            assert.equal(result.ok, true, result.message)
            const listed = await emulator.snapshots({ avd: avdName })
            const item = listed.items.find(entry => entry.name === snapshotName)
            assert.ok(item !== undefined)
            // The console's `avd snapshot get` reports what it loaded, so the
            // current marker is real evidence, not the newest mtime.
            process.stdout.write(`  current after load: ${item.current}\n`)
            assert.equal(item.current, true)
          })

          await test('E2E stop, then start from the snapshot with -snapshot', async () => {
            const stopped = await emulator.stop({ avd: avdName })
            assert.equal(stopped.ok, true, stopped.message)
            const bootBegan = Date.now()
            const rebooted = await emulator.start({ avd: avdName, headless: true, wait: true, snapshot: snapshotName, timeoutMs: 240_000 })
            const bootMs = Date.now() - bootBegan
            process.stdout.write(`  start(snapshot): ok=${rebooted.ok} booted=${rebooted.booted} ${bootMs}ms serial=${rebooted.serial}\n`)
            assert.equal(rebooted.ok, true, rebooted.message)
            assert.equal(rebooted.booted, true)
            assert.match(rebooted.message, /快照/)
            // Recorded for the report: a quickboot restore is expected to be
            // faster than the cold boot above, but no threshold is asserted
            // because a first run also writes the AVD's quickboot files.
            process.stdout.write(`  cold boot was ${started.waitedMs}ms, snapshot boot ${bootMs}ms\n`)
          })

          await test('E2E snapshotDelete removes the snapshot and the AVD', async () => {
            const deleteBegan = Date.now()
            const deleted = await emulator.snapshotDelete({ avd: avdName, name: snapshotName })
            process.stdout.write(`  delete snapshot: ${deleted.message} (${Date.now() - deleteBegan}ms)\n`)
            assert.equal(deleted.ok, true, deleted.message)
            assert.equal(existsSync(path.join(record.path, 'snapshots', snapshotName)), false)
            const stopped = await emulator.stop({ avd: avdName })
            assert.equal(stopped.ok, true, stopped.message)
            const removed = await avdManager.delete({ name: avdName })
            assert.equal(removed.ok, true, removed.message)
            createdOk = false
          })
        }
      } finally {
        // Never leave a process or an AVD behind, whatever failed above.
        try {
          for (const entry of await emulator.listRunning()) {
            const stopped = await emulator.stop({ avd: entry.avd })
            if (stopped.ok !== true) process.stdout.write(`WARN cleanup stop: ${stopped.message}\n`)
          }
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

await main()


