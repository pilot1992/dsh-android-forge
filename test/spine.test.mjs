/**
 * Tests for the lead-owned spine: the device registry, the operations layer,
 * and the browser routes.
 *
 * Everything runs against fakes so the assertions describe *rules* (identity,
 * dedupe, resolution, HTTP shape) rather than this machine's current state.
 *
 *   node `
 *     test/spine.test.mjs
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { briefCandidate, createDevices, describeDevice } from '../packages/core/lib/devices.js'
import { createActions } from '../packages/core/lib/actions.js'
import { createRoutes } from '../packages/core/lib/routes.js'
import { createTasks } from '../packages/core/lib/tasks.js'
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

const scratch = await mkdtemp(path.join(tmpdir(), 'forge-spine-'))

/** An AVD record as `lib/avd-files.js` would produce it. */
function avd(name, apiLevel = 35, extra = {}) {
  return {
    name,
    displayName: name,
    path: `C:\\avd\\${name}.avd`,
    iniPath: `C:\\avd\\${name}.ini`,
    target: `android-${apiLevel}`,
    apiLevel,
    tag: 'google_apis',
    abi: 'x86_64',
    device: 'medium_phone',
    manufacturer: 'Google',
    ramMb: 2048,
    resolution: '1080x2400',
    width: 1080,
    height: 2400,
    density: 420,
    gpuMode: 'auto',
    imageSysdir: `system-images\\android-${apiLevel}\\google_apis\\x86_64\\`,
    imagePath: 'C:\\sdk\\system-images\\android-35\\google_apis\\x86_64',
    imageMissing: false,
    packageId: `system-images;android-${apiLevel};google_apis;x86_64`,
    ...extra,
  }
}

/** A fake environment whose report is shaped like the real probe. */
function fakeEnv(report = {}) {
  const base = {
    at: Date.now(),
    sdk: { dir: 'E:\\AndroidSDK', valid: true, source: 'ANDROID_HOME', emulator: { installed: true, path: 'x', version: '37', acceleration: { available: true, detail: '' } }, buildTools: [], platforms: [], systemImages: [], ndk: { path: '', version: '' } },
    java: { valid: true, home: 'C:\\jdk', version: '27', javac: 'javac.exe' },
    gradle: { available: true, path: 'gradle.bat', version: '9.1.0', kind: 'wrapper-cache' },
    androidCli: { path: 'android.exe', version: '1.1', available: true },
    avds: [],
    avdHome: 'C:\\avd',
    tools: { adb: 'adb.exe' },
    health: { level: 'ok', problems: [] },
    capabilities: {},
    ...report,
  }
  return {
    get: () => base,
    probe: async () => base,
    invalidate: () => {},
    reset: () => {},
  }
}

/** A fake adb with per-serial device info. */
function fakeAdb(rows, info, options = {}) {
  return {
    rows,
    calls: [],
    async devices() {
      return { ok: true, rows: this.rows, error: '' }
    },
    async deviceInfo(serial) {
      return info[serial] ?? { androidId: '', bootCompleted: true }
    },
    async run(args) {
      this.calls.push(args)
      if (args.includes('emu') && args.includes('avd')) {
        const serial = args[1]
        const name = options.avdNames?.[serial]
        return name === undefined
          ? { ok: false, stdout: '', stderr: 'KO: unknown command' }
          : { ok: true, stdout: `${name}\r\nOK\r\n`, stderr: '' }
      }
      return { ok: true, stdout: '', stderr: '' }
    },
    async shell(serial, command) {
      if (Array.isArray(command) && command.includes('android_id')) {
        return { ok: true, stdout: `${info[serial]?.androidId ?? ''}\n`, stderr: '' }
      }
      return { ok: true, stdout: '', stderr: '' }
    },
    async connect(address) { return { ok: true, address, message: `connected to ${address}` } },
    async disconnect() { return { ok: true } },
    async emuKill() { return { ok: true } },
    async currentFocus() { return 'com.example/.Main' },
  }
}

const fixtureRows = [
  { serial: 'emulator-5556', state: 'device', product: 'sdk_gphone64_x86_64', model: 'sdk_gphone64_x86_64', device: 'emu64xa', transportId: '3', usb: '' },
  { serial: '127.0.0.1:16384', state: 'device', product: 'PD2203', model: 'V2203A', device: 'PD2203', transportId: '4', usb: '' },
  { serial: 'emulator-5554', state: 'device', product: 'PD2203', model: 'V2203A', device: 'PD2203', transportId: '5', usb: '' },
]

const fixtureInfo = {
  'emulator-5556': { androidId: 'aaaa1111', bootCompleted: true, model: 'sdk_gphone64_x86_64', manufacturer: 'Google', androidVersion: '15', sdkInt: 35, abi: 'x86_64', resolution: '1080x2400', density: 420 },
  '127.0.0.1:16384': { androidId: 'bbbb2222', bootCompleted: true, model: 'V2203A', manufacturer: 'vivo', androidVersion: '15', sdkInt: 35, abi: 'x86_64', resolution: '1080x2400', density: 420 },
  'emulator-5554': { androidId: 'bbbb2222', bootCompleted: true, model: 'V2203A', manufacturer: 'vivo', androidVersion: '15', sdkInt: 35, abi: 'x86_64', resolution: '1080x2400', density: 420 },
}

const mumuRecord = {
  id: 'mumu:uuid-0',
  kind: 'mumu',
  name: 'MuMu 安卓设备',
  installDir: 'C:\\mumu\\MuMuPlayer',
  managerPath: 'C:\\mumu\\MuMuPlayer\\nx_main\\MuMuManager.exe',
  exePath: '',
  instanceIndex: 0,
  adbAddress: '127.0.0.1:16384',
  running: true,
  startable: true,
  stoppable: true,
  control: 'mumu',
  androidVersion: '15.0',
  model: 'V2203A',
  pid: 1234,
  uuid: 'uuid-0',
}

function fakeExternal(records = [mumuRecord]) {
  return {
    records,
    async instances() { return this.records },
    async stop() { return { ok: true, message: 'stopped' } },
    async start() { return { ok: true, message: 'started', serial: '127.0.0.1:16384' } },
    async connect() { return { ok: true, serial: '127.0.0.1:16384', message: '' } },
  }
}

function buildSpine(overrides = {}) {
  const settings = overrides.settings ?? createSettings({ filePath: path.join(scratch, `settings-${Math.random()}.json`) })
  const env = overrides.env ?? fakeEnv({ avds: [avd('forge_test_phone'), avd('idle_phone', 34)] })
  const adb = overrides.adb ?? fakeAdb(fixtureRows, fixtureInfo, { avdNames: { 'emulator-5556': 'forge_test_phone' } })
  const external = overrides.external ?? fakeExternal()
  const emulator = overrides.emulator ?? {
    async running() { return { at: Date.now(), emulators: [] } },
    async state() { return { at: Date.now(), emulators: [] } },
    async stop() { return { ok: true, message: 'stopped' } },
    async waitReady() { return { ok: true, serial: 'emulator-5556', waitedMs: 1, message: '' } },
    async logs() { return { ok: true, path: '', text: '' } },
    async snapshots() {
      return { ok: true, name: 'idle_phone', items: [{ name: 'default_boot', bytes: 2_500_000_000, mtimeMs: 1, current: true }], message: '' }
    },
    async snapshotSave(input) { return { ok: true, name: input.name, message: 'saved' } },
    async snapshotLoad(input) { return { ok: true, name: input.name, booted: true, message: 'loaded' } },
    async snapshotDelete(input) { return { ok: true, name: input.name, message: 'deleted' } },
  }
  const tasks = overrides.tasks ?? createTasks({ logger: { debug: () => {}, warn: () => {} } })
  const avdManager = overrides.avd ?? {
    async deviceProfiles() { return [{ id: 'medium_phone', name: 'Medium Phone', oem: 'Google', tag: 'default' }] },
    async create() { return { ok: true, name: 'new_avd', path: 'C:\\avd\\new_avd.avd', message: 'created' } },
    async delete() { return { ok: true, message: 'deleted' } },
    async wipe() { return { ok: true, message: 'wiped' } },
    async list() { return [] },
    async images() { return [] },
    async config() {
      return {
        ok: true,
        name: 'idle_phone',
        path: 'C:\\avd\\idle_phone.avd\\config.ini',
        values: {},
        editable: [{ key: 'hw.ramSize', label: 'RAM', kind: 'number', min: 512, max: 8192, current: 2048 }],
        message: '',
      }
    },
    async updateConfig(input) {
      return { ok: true, name: input.name, applied: input.changes, message: 'updated' }
    },
  }
  const devices = createDevices({
    env,
    adb,
    settings,
    logger: { debug: () => {}, warn: () => {} },
    runningEmulators: () => emulator.running(),
    externalInstances: () => external.instances(),
  })
  const files = overrides.files ?? {
    async list(options) { return { ok: true, path: options.path ?? '/sdcard', parent: '/', entries: [{ name: 'Download', type: 'dir', path: '/sdcard/Download' }], count: 1, message: '' } },
    async pullToTemp() { return { ok: false, message: 'not used' } },
  }
  return { settings, env, adb, external, emulator, tasks, avd: avdManager, devices, files }
}

try {
  await test('device registry merges AVDs, external emulators, and adb rows without duplicates', async () => {
    const { devices } = buildSpine()
    const snapshot = await devices.snapshot({ refresh: true })
    const byId = new Map(snapshot.devices.map(device => [device.id, device]))
    // The running AVD is matched through `emu avd name`.
    assert.equal(byId.get('avd:forge_test_phone')?.serial, 'emulator-5556')
    assert.equal(byId.get('avd:forge_test_phone')?.status, 'running')
    // The stopped AVD is listed too.
    assert.equal(byId.get('avd:idle_phone')?.status, 'stopped')
    // MuMu is one device, matched by its own address, with the shim folded in as an alias.
    const mumu = byId.get('ext:mumu:uuid-0')
    assert.ok(mumu !== undefined, 'expected the MuMu record')
    assert.equal(mumu.serial, '127.0.0.1:16384')
    assert.ok(mumu.aliases.includes('emulator-5554'), `aliases: ${mumu.aliases.join(',')}`)
    // No bare duplicate rows survive.
    assert.equal(snapshot.devices.filter(device => device.kind === 'adb').length, 0)
    assert.equal(snapshot.devices.length, 3)
  })

  await test('a shim is only claimed when the reported model matches', async () => {
    // MuMu is running, but its own transport is absent and the emulator-5554 shim
    // reports a different model: it must stay a separate, anonymous adb device.
    const rows = fixtureRows.filter(row => row.serial !== '127.0.0.1:16384')
    const adb = fakeAdb(rows, {
      ...fixtureInfo,
      'emulator-5554': { androidId: 'cccc3333', bootCompleted: true, model: 'SOMETHING_ELSE' },
    }, { avdNames: { 'emulator-5556': 'forge_test_phone' } })
    const { devices } = buildSpine({ adb })
    const snapshot = await devices.snapshot({ refresh: true })
    const mumu = snapshot.devices.find(device => device.id === 'ext:mumu:uuid-0')
    assert.equal(mumu.serial, '127.0.0.1:16384')
    assert.equal(mumu.aliases.includes('emulator-5554'), false)
    assert.ok(mumu.actionsDisabledReason.includes('adb 还没连上'), mumu.actionsDisabledReason)
    const shim = snapshot.devices.find(device => device.serial === 'emulator-5554')
    assert.equal(shim.kind, 'adb')
  })

  await test('resolve finds a device by id, serial, alias, and AVD name', async () => {
    const { devices } = buildSpine()
    await devices.snapshot({ refresh: true })
    assert.equal((await devices.resolve({ id: 'avd:forge_test_phone' })).device.status, 'running')
    assert.equal((await devices.resolve({ serial: 'emulator-5556' })).device.avdName, 'forge_test_phone')
    assert.equal((await devices.resolve({ serial: 'emulator-5554' })).device.id, 'ext:mumu:uuid-0')
    assert.equal((await devices.resolve({ avd: 'forge_test_phone' })).device.id, 'avd:forge_test_phone')
  })

  await test('resolve reports candidates instead of guessing', async () => {
    const { devices, settings } = buildSpine()
    await devices.snapshot({ refresh: true })
    const ambiguous = await devices.resolve({})
    assert.equal(ambiguous.ok, false)
    assert.match(ambiguous.error, /请用 serial 指定/)
    assert.equal(ambiguous.candidates.length, 2)
    const missing = await devices.resolve({ serial: 'nope' })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /没有找到设备/)
    // A configured default wins over ambiguity.
    await settings.update({ defaults: { serial: 'emulator-5556' } })
    const preferred = await devices.resolve({})
    assert.equal(preferred.ok, true)
    assert.equal(preferred.device.serial, 'emulator-5556')
  })

  await test('resolveRunning refuses a booting or stopped device with an actionable message', async () => {
    const booting = fakeAdb(fixtureRows, {
      ...fixtureInfo,
      'emulator-5556': { androidId: 'aaaa1111', bootCompleted: false },
    }, { avdNames: { 'emulator-5556': 'forge_test_phone' } })
    const spine = buildSpine({ adb: booting })
    await spine.devices.snapshot({ refresh: true })
    const result = await spine.devices.resolveRunning({ avd: 'forge_test_phone' })
    assert.equal(result.ok, false)
    assert.match(result.error, /还在启动中/)
  })

  await test('briefCandidate and describeDevice produce one-line summaries', async () => {
    const { devices } = buildSpine()
    const snapshot = await devices.snapshot({ refresh: true })
    const line = briefCandidate(snapshot.devices[0])
    assert.match(line, /— .+ · (running|stopped)/)
    assert.match(describeDevice(snapshot.devices[0]), / · /)
  })

  // ------------------------------------------------------------- actions
  await test('actions.state returns the frame the page renders', async () => {
    const spine = buildSpine()
    const actions = createActions({
      env: spine.env, settings: spine.settings, adb: spine.adb, devices: spine.devices,
      tasks: spine.tasks, avd: spine.avd, emulator: spine.emulator, external: spine.external,
      apps: {}, inspect: { async screenshot() { return { ok: true, path: 'x.png', png: Buffer.from('png'), width: 1, height: 1, bytes: 3 } } },
      logger: { debug: () => {}, warn: () => {} },
    })
    const state = await actions.state({ refresh: true })
    assert.equal(state.ok, true)
    assert.ok(Array.isArray(state.devices))
    assert.ok(Array.isArray(state.tasks))
    assert.equal(typeof state.settings.toolchain, 'string')
    assert.equal(state.env.health.level, 'ok')
    assert.ok(state.storage.settingsPath.length > 0)
    // Every device view is flat JSON (no nested objects that the client would choke on).
    for (const device of state.devices) {
      assert.equal(typeof device.id, 'string')
      assert.equal(typeof device.status, 'string')
      assert.ok(Array.isArray(device.aliases))
    }
  })

  await test('actions.deviceAction covers screenshot, unknown, and refused actions', async () => {
    const spine = buildSpine()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const actions = createActions({
      env: spine.env, settings: spine.settings, adb: spine.adb, devices: spine.devices,
      tasks: spine.tasks, avd: spine.avd, emulator: spine.emulator, external: spine.external,
      apps: {}, inspect: { async screenshot() { return { ok: true, path: 'C:\\tmp\\a.png', png, width: 1080, height: 2400, bytes: png.length } } },
      logger: { debug: () => {}, warn: () => {} },
    })
    const shot = await actions.deviceAction({ action: 'screenshot', id: 'avd:forge_test_phone' })
    assert.equal(shot.ok, true)
    assert.equal(shot.width, 1080)
    assert.ok(Buffer.isBuffer(actions.shotFor('avd:forge_test_phone').png))
    const unknown = await actions.deviceAction({ action: 'explode' })
    assert.equal(unknown.ok, false)
    assert.match(unknown.message, /不认识的操作/)
    // An adb-only endpoint cannot be stopped.
    const adbOnly = await actions.deviceAction({ action: 'stop', id: 'adb:zzz' })
    assert.equal(adbOnly.ok, false)
    assert.match(adbOnly.message, /没有找到设备/)
  })

  await test('actions.startAvd delegates to the emulator boot task and reports both shapes', async () => {
    const tasks = createTasks({ logger: { debug: () => {}, warn: () => {} } })
    const starts = []
    const emulator = {
      async running() { return { at: Date.now(), emulators: [] } },
      async state() { return { at: Date.now(), emulators: [] } },
      async start(input) {
        starts.push(input)
        if (input.wait === false) {
          return { ok: true, serial: 'emulator-5556', port: 5556, booted: false, taskId: 'emu-task', message: 'starting' }
        }
        return { ok: true, serial: 'emulator-5556', port: 5556, booted: true, waitedMs: 1200, taskId: 'emu-task', logPath: 'x.log', message: 'booted' }
      },
      async stop() { return { ok: true, message: 'stopped' } },
    }
    const spine = buildSpine({ tasks, emulator })
    const actions = createActions({
      env: spine.env, settings: spine.settings, adb: spine.adb, devices: spine.devices,
      tasks, avd: spine.avd, emulator, external: spine.external, apps: {}, inspect: {},
      logger: { debug: () => {}, warn: () => {} },
    })
    // wait:false hands the boot back as a task instead of blocking.
    const pending = await actions.startAvd({ avd: 'idle_phone', wait: false })
    assert.equal(pending.ok, true)
    assert.equal(pending.pending, true)
    assert.equal(pending.taskId, 'emu-task')
    assert.equal(starts.at(-1).wait, false)
    // wait defaults to true: the emulator module blocks and answers with the serial.
    const booted = await actions.startAvd({ avd: 'idle_phone' })
    assert.equal(booted.ok, true)
    assert.equal(booted.booted, true)
    assert.equal(booted.serial, 'emulator-5556')
    assert.equal(booted.taskId, 'emu-task')
    assert.equal(starts.at(-1).wait, true)
    // Starting an AVD that is already running must not launch a second instance.
    const again = await actions.startAvd({ avd: 'forge_test_phone' })
    assert.equal(again.ok, true)
    assert.equal(again.alreadyRunning, true)
    assert.match(again.message, /已经在运行/)
  })

  // -------------------------------------------------------------- routes
  /** Minimal request/response pair for the route handlers. */
  function call(route, options = {}) {
    const request = new EventEmitter()
    request.method = options.method ?? 'GET'
    request.url = options.url ?? route.path
    request.destroy = () => {}
    const response = {
      statusCode: 200,
      headers: {},
      body: '',
      setHeader(key, value) { this.headers[key.toLowerCase()] = value },
      end(chunk) { this.body = chunk === undefined ? '' : String(chunk); this.done = true },
    }
    const finished = new Promise(resolve => {
      const originalEnd = response.end.bind(response)
      response.end = chunk => { originalEnd(chunk); resolve() }
    })
    const handlerPromise = Promise.resolve(route.handler(request, response))
    if (options.body !== undefined) {
      setTimeout(() => {
        request.emit('data', Buffer.from(JSON.stringify(options.body)))
        request.emit('end')
      }, 1)
    } else {
      setTimeout(() => request.emit('end'), 1)
    }
    return Promise.all([handlerPromise, finished]).then(() => ({
      status: response.statusCode,
      headers: response.headers,
      json: (() => { try { return JSON.parse(response.body) } catch { return undefined } })(),
      text: response.body,
    }))
  }

  await test('routes serve state, settings, shots, and reject bad input', async () => {
    const spine = buildSpine()
    const actions = {
      async state() {
        return { ok: true, at: 1, settings: spine.settings.get(), env: { health: { level: 'ok', problems: [] } }, devices: [], external: [], tasks: [], shots: {}, storage: { settingsPath: spine.settings.filePath } }
      },
      async deviceAction(body) { return { ok: true, message: `action:${body.action}` } },
      async fileAction(body) { return await spine.files.list({ serial: 'emulator-5556', path: body.path }) },
      async createAvd(body) { return { ok: true, message: `create:${body.name}` } },
      async connectExternal() { return { ok: true, message: 'connected' } },
      async startExternal() { return { ok: true, message: 'started' } },
      async adbCommand(body) { return { ok: true, stdout: body.args.join(' '), stderr: '', code: 0, durationMs: 1 } },
      shotFor() { return undefined },
    }
    const routes = createRoutes({
      ctx: { get: () => ({ requestRejection: () => undefined }) },
      settings: spine.settings, env: spine.env, devices: spine.devices, tasks: spine.tasks,
      actions, avd: spine.avd, emulator: spine.emulator, external: spine.external, files: spine.files, logger: { warn: () => {} },
    })
    const byPath = new Map(routes.map(route => [route.path, route]))
    // Device, settings, live-control, toolchain, perf, signing, tests and debug endpoints.
    assert.equal(routes.length, 21)
    for (const suffix of ['/stream', '/frame', '/stream-status', '/control', '/ui', '/toolchain', '/perf', '/signing', '/tests', '/debug', '/files', '/file']) {
      assert.ok(byPath.has(`/dsh-android-forge${suffix}`), `missing route ${suffix}`)
    }

    const state = await call(byPath.get('/dsh-android-forge/state'))
    assert.equal(state.status, 200)
    assert.equal(state.json.ok, true)

    const settingsResult = await call(byPath.get('/dsh-android-forge/settings'), { method: 'POST', body: { section: 'emulator', patch: { headless: true } } })
    assert.equal(settingsResult.status, 200)
    assert.equal(settingsResult.json.settings.emulator.headless, true)

    const badSettings = await call(byPath.get('/dsh-android-forge/settings'), { method: 'POST', body: {} })
    assert.equal(badSettings.status, 400)
    assert.equal(badSettings.json.code, 'settings/no-patch')

    const device = await call(byPath.get('/dsh-android-forge/device'), { method: 'POST', body: { action: 'screenshot', id: 'avd:x' } })
    assert.equal(device.json.message, 'action:screenshot')

    const profiles = await call(byPath.get('/dsh-android-forge/avd'), { method: 'POST', body: { action: 'profiles' } })
    assert.equal(profiles.status, 200)
    assert.equal(profiles.json.profiles[0].id, 'medium_phone')

    const avdConfig = await call(byPath.get('/dsh-android-forge/avd'), { method: 'POST', body: { action: 'config', avd: 'idle_phone' } })
    assert.equal(avdConfig.status, 200)
    assert.equal(avdConfig.json.editable[0].key, 'hw.ramSize')

    const avdConfigSet = await call(byPath.get('/dsh-android-forge/avd'), { method: 'POST', body: { action: 'config-set', avd: 'idle_phone', config: { 'hw.ramSize': 4096 } } })
    assert.equal(avdConfigSet.json.ok, true)
    assert.deepEqual(avdConfigSet.json.applied, { 'hw.ramSize': 4096 })

    const snapshots = await call(byPath.get('/dsh-android-forge/avd'), { method: 'POST', body: { action: 'snapshots', avd: 'idle_phone' } })
    assert.equal(snapshots.json.items[0].name, 'default_boot')

    const snapshotSave = await call(byPath.get('/dsh-android-forge/avd'), { method: 'POST', body: { action: 'snapshot-save', avd: 'idle_phone', snapshot: 'snap-1' } })
    assert.equal(snapshotSave.json.ok, true)
    assert.equal(snapshotSave.json.name, 'snap-1')

    const snapshotMissing = await call(byPath.get('/dsh-android-forge/avd'), { method: 'POST', body: { action: 'snapshot-load', avd: 'idle_phone' } })
    assert.equal(snapshotMissing.status, 400)
    assert.equal(snapshotMissing.json.code, 'avd/no-snapshot')

    const filesList = await call(byPath.get('/dsh-android-forge/files'), { method: 'POST', body: { action: 'list', id: 'avd:forge_test_phone', path: '/sdcard' } })
    assert.equal(filesList.status, 200)
    assert.equal(filesList.json.ok, true)
    assert.equal(filesList.json.entries[0].name, 'Download')

    const missingShot = await call(byPath.get('/dsh-android-forge/shot'), { url: '/dsh-android-forge/shot?id=x' })
    assert.equal(missingShot.status, 404)

    const wrongMethod = await call(byPath.get('/dsh-android-forge/state'), { method: 'POST' })
    assert.equal(wrongMethod.status, 405)
    assert.match(wrongMethod.headers.allow, /GET/)

    const adbRoute = await call(byPath.get('/dsh-android-forge/adb'), { method: 'POST', body: { args: ['devices', '-l'] } })
    assert.equal(adbRoute.json.stdout, 'devices -l')
  })

  await test('routes honour the connection rejection and survive malformed JSON', async () => {
    const spine = buildSpine()
    const actions = { async state() { return { ok: true } }, shotFor() { return undefined } }
    const rejected = createRoutes({
      ctx: { get: () => ({ requestRejection: () => 401 }) },
      settings: spine.settings, env: spine.env, devices: spine.devices, tasks: spine.tasks,
      actions, avd: spine.avd, emulator: spine.emulator, external: spine.external, files: spine.files, logger: { warn: () => {} },
    }).find(route => route.path.endsWith('/state'))
    const denied = await call(rejected)
    assert.equal(denied.status, 401)

    const allowed = createRoutes({
      ctx: { get: () => ({ requestRejection: () => undefined }) },
      settings: spine.settings, env: spine.env, devices: spine.devices, tasks: spine.tasks,
      actions, avd: spine.avd, emulator: spine.emulator, external: spine.external, files: spine.files, logger: { warn: () => {} },
    }).find(route => route.path.endsWith('/device'))
    // A broken body must produce a 400 with a stable code, not a crash.
    const request = new EventEmitter()
    request.method = 'POST'
    request.url = '/dsh-android-forge/device'
    request.destroy = () => {}
    const response = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      end(chunk) { this.body = chunk },
    }
    const finished = new Promise(resolve => {
      const original = response.end.bind(response)
      response.end = chunk => { original(chunk); resolve() }
    })
    const pending = Promise.resolve(allowed.handler(request, response))
    setTimeout(() => { request.emit('data', Buffer.from('{ nope')); request.emit('end') }, 1)
    await Promise.all([pending, finished])
    assert.equal(response.statusCode, 400)
    assert.match(String(response.body), /body\/invalid/)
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














