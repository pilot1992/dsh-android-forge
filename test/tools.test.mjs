/**
 * Tool-layer tests: routing, argument handling, and rendering.
 *
 * These use fakes for every service so they assert the *contract* between the
 * tools and the modules underneath (which module is called with which
 * arguments), not this machine's Android state.
 *
 *   node `
 *     test/tools.test.mjs
 */

import assert from 'node:assert/strict'
import path from 'node:path'

import { createTools } from '../packages/core/lib/tools.js'
import { createTasks } from '../packages/core/lib/tasks.js'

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

/** Recording fake: every call is pushed into `calls`. */
function recorder(result, calls, name) {
  return async (...args) => {
    calls.push({ name, args })
    return typeof result === 'function' ? result(...args) : result
  }
}

const cwd = path.join('C:', 'work', 'app')

function build() {
  const calls = []
  const adb = {
    async run(...args) { calls.push({ name: 'adb.run', args }); return { ok: true, code: 0, stdout: 'ok', stderr: '', durationMs: 1, args: ['devices'] } },
    async tap(...args) { calls.push({ name: 'adb.tap', args }); return { ok: true, stdout: '', stderr: '' } },
    async swipe(...args) { calls.push({ name: 'adb.swipe', args }); return { ok: true, stdout: '', stderr: '' } },
    async keyEvent(...args) { calls.push({ name: 'adb.keyEvent', args }); return { ok: true, stdout: '', stderr: '' } },
    async inputText(...args) { calls.push({ name: 'adb.inputText', args }); return { ok: true, dropped: 2, message: '' } },
    async currentFocus(...args) { calls.push({ name: 'adb.currentFocus', args }); return 'com.x/.Main' },
    async logcat(...args) { calls.push({ name: 'adb.logcat', args }); return { ok: true, text: 'line1\nline2', error: '' } },
    async listPackages(...args) { calls.push({ name: 'adb.listPackages', args }); return { ok: true, packages: [{ package: 'com.x', apkPath: '/x.apk' }] } },
  }
  const apps = {
    install: recorder({ ok: true, package: 'com.demo', message: 'installed' }, calls, 'apps.install'),
    uninstall: recorder({ ok: true, message: 'uninstalled' }, calls, 'apps.uninstall'),
    launch: recorder({ ok: true, component: 'com.demo/.Main', message: '' }, calls, 'apps.launch'),
    stop: recorder({ ok: true, message: 'stopped' }, calls, 'apps.stop'),
    clear: recorder({ ok: true, message: 'cleared' }, calls, 'apps.clear'),
    info: recorder({ ok: true, package: 'com.demo', versionName: '1.0', versionCode: 1, minSdk: 24, targetSdk: 35, apkPath: '/x.apk', firstInstallTime: 'today', lastUpdateTime: 'today', grantedPermissions: [] }, calls, 'apps.info'),
    grant: recorder({ ok: true, package: 'com.demo', results: [{ permission: 'A', ok: true }], message: '已授予' }, calls, 'apps.grant'),
    revoke: recorder({ ok: true, package: 'com.demo', results: [{ permission: 'A', ok: true }], message: '已撤销' }, calls, 'apps.revoke'),
  }
  const inspect = {
    screenshot: recorder({
      ok: true,
      path: path.join(cwd, 'android-forge', 'shots', 'shot.png'),
      png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      width: 1080,
      height: 2400,
      bytes: 8,
      annotated: true,
    }, calls, 'inspect.screenshot'),
    ui: recorder({ ok: true, text: 'outline', nodeCount: 3, source: 'android-cli', nodes: [
      { class: 'android.widget.Button', text: '开始', desc: '', id: 'btn_start', bounds: { x1: 0, y1: 0, x2: 10, y2: 10 }, center: { x: 5, y: 5 }, clickable: true },
    ] }, calls, 'inspect.ui'),
    cliInput: recorder({ ok: true, message: '' }, calls, 'inspect.cliInput'),
    resolveLabels: recorder({ ok: true, labels: [{ label: '#3', x: 12, y: 34, found: true }], message: '' }, calls, 'inspect.resolveLabels'),
  }
  const devices = {
    async resolveRunning(query) {
      calls.push({ name: 'devices.resolveRunning', args: [query] })
      return { ok: true, device: { id: 'avd:pixel', serial: 'emulator-5556', status: 'running', name: 'Pixel' } }
    },
    async snapshot() { return { devices: [], avds: [], external: [], adbError: '', at: 1 } },
    refresh() {},
  }
  const settings = {
    filePath: 'C:\\settings.json',
    get() {
      return {
        toolchain: 'auto',
        paths: {},
        emulator: { headless: false, gpu: 'auto', coldBoot: false, wipeOnStart: false, extraArgs: '', bootTimeoutMs: 300000 },
        defaults: { serial: '', grantPermissions: true, adbTimeoutMs: 60000 },
        build: { gradleTasks: 'assembleDebug', timeoutMs: 600000, minSdk: 24, targetSdk: 35 },
        screenshots: { dir: '', keep: 12 },
        ui: { refreshSeconds: 5, preview: true },
      }
    },
    subscribe: () => () => {},
  }
  const tasks = createTasks({ logger: { debug: () => {}, warn: () => {} } })
  const actions = {
    startAvd: recorder({ ok: true, taskId: 'task-1', pending: true, message: '启动中' }, calls, 'actions.startAvd'),
    stopDevice: recorder({ ok: true, message: '已停止', serial: 'emulator-5556' }, calls, 'actions.stopDevice'),
    toolchainAction: recorder(body => ({
      ok: true,
      message: '',
      jdks: [{ home: 'C:\\jdk21', version: '21.0.1', major: 21, vendor: 'Adoptium', source: 'settings', inUse: true, javac: true, gradleCompatible: true, note: '' }],
      gradles: [{ path: 'C:\\gradle\\bin\\gradle.bat', version: '8.11.1', kind: 'settings', inUse: true, note: '' }],
      inUse: { javaHome: 'C:\\jdk21', javaVersion: '21.0.1', gradle: 'C:\\gradle\\bin\\gradle.bat', gradleVersion: '8.11.1' },
      dirs: { root: 'C:\\tc', jdks: 'C:\\tc\\jdks', gradles: 'C:\\tc\\gradles', downloads: 'C:\\tc\\downloads' },
      installs: [],
      running: [],
      ...body,
    }), calls, 'actions.toolchainAction'),
    perfAction: recorder(body => ({
      ok: true,
      action: body.action,
      serial: 'emulator-5556',
      package: body.package ?? '',
      pid: 123,
      app: { cpuPercent: 12.5, pssKb: 204800, rssKb: 280000, javaHeapKb: 4096, nativeHeapKb: 8192 },
      system: { loadAvg: [1.2, 1.1, 0.9], totalMemKb: 3900000, freeMemKb: 1200000, dataFreeKb: 8000000 },
      gfx: { totalFrames: 301, jankyFrames: 6, jankPercent: 1.99, p50: 5, p90: 17, p95: 21, p99: 40 },
      fps: { recentFps: 58, frameCount: 120, spanMs: 2000 },
      thermal: { status: 0, statusLabel: '正常' },
      battery: { level: 100, temperatureC: 25, charging: true },
      notes: [],
      ...body,
    }), calls, 'actions.perfAction'),
  }
  const avd = {
    create: recorder({ ok: true, name: 'new_avd', path: 'C:\\avd\\new_avd.avd', message: '已创建' }, calls, 'avd.create'),
    delete: recorder({ ok: true, message: '已删除' }, calls, 'avd.delete'),
    wipe: recorder({ ok: true, message: '已清除' }, calls, 'avd.wipe'),
    deviceProfiles: recorder([{ id: 'medium_phone', name: 'Medium Phone', oem: 'Google', tag: 'default' }], calls, 'avd.deviceProfiles'),
  }
  const emulator = {
    start: recorder({ ok: true, serial: 'emulator-5556', port: 5556, booted: true, waitedMs: 10, message: 'ok' }, calls, 'emulator.start'),
    stop: recorder({ ok: true, message: 'stopped' }, calls, 'emulator.stop'),
    waitReady: recorder({ ok: true, serial: 'emulator-5556', waitedMs: 5, message: 'ready' }, calls, 'emulator.waitReady'),
    logs: recorder({ ok: true, path: 'x.log', text: 'log line' }, calls, 'emulator.logs'),
    state: recorder({ at: 1, emulators: [] }, calls, 'emulator.state'),
  }
  const sdk = {
    list: recorder({ ok: true, source: 'android-cli', installed: [{ id: 'platform-tools', version: '37' }], available: [], message: '' }, calls, 'sdk.list'),
    install: recorder({ ok: true, taskId: 'sdk-1', message: 'installing' }, calls, 'sdk.install'),
    remove: recorder({ ok: true, message: 'removed' }, calls, 'sdk.remove'),
    update: recorder({ ok: true, message: 'updated' }, calls, 'sdk.update'),
    licenses: recorder({ ok: true, message: 'accepted' }, calls, 'sdk.licenses'),
  }
  const gradle = {
    inspectProject: recorder({ ok: true, dir: '/p', gradle: 'gradle.bat', gradleKind: 'wrapper-cache', gradleVersion: '9.1', buildFiles: ['build.gradle'], androidPlugin: ['com.android.application'] }, calls, 'gradle.inspectProject'),
    build: recorder({ ok: true, apkPaths: ['/p/app.apk'], durationMs: 100, message: 'built' }, calls, 'gradle.build'),
  }
  const quick = {
    build: recorder({ ok: true, apkPath: '/p/out.apk', stages: [{ name: 'aapt2', ok: true, ms: 10 }], durationMs: 20, message: 'built' }, calls, 'quick.build'),
  }
  const scaffold = {
    createQuick: recorder({ ok: true, dir: '/p', files: ['AndroidManifest.xml'] }, calls, 'scaffold.createQuick'),
    createGradle: recorder({ ok: true, dir: '/p', files: ['build.gradle'] }, calls, 'scaffold.createGradle'),
  }
  const env = {
    async probe() {
      return {
        sdk: { dir: 'E:\\SDK', valid: true, source: 'ANDROID_HOME', platformTools: { adb: 'adb.exe', version: '1' }, cmdlineTools: {}, emulator: { installed: true, path: 'emu.exe', version: '37', acceleration: { available: true, detail: '' } }, buildTools: [{ id: '37.0.0', aapt: '', aapt2: '', apksigner: '', zipalign: '', d8: '' }], platforms: [{ id: 'android-35', apiLevel: 35 }], systemImages: [{ packageId: 'system-images;android-35;google_apis;x86_64', apiLevel: 35, tag: 'google_apis', abi: 'x86_64' }], ndk: { path: '', version: '' } },
        java: { valid: true, home: 'C:\\jdk', version: '27' },
        gradle: { available: true, version: '9.1', kind: 'wrapper-cache' },
        androidCli: { available: true, version: '1.1', path: 'android.exe' },
        avds: [{ name: 'pixel', displayName: 'Pixel', apiLevel: 35, abi: 'x86_64', resolution: '1080x2400', imageMissing: false, packageId: 'x' }],
        tools: { adb: 'adb.exe' },
        health: { level: 'ok', problems: [] },
        capabilities: {},
      }
    },
    invalidate() {},
    get() { return undefined },
  }
  const ctx = {
    get(name) {
      if (name === 'workingDirectory') return { get: () => cwd }
      return undefined
    },
  }
  const tools = createTools({
    ctx, settings, env, adb, devices, tasks, avd, emulator, apps, inspect, sdk, actions, gradle, quick, scaffold,
    external: { async instances() { return [] }, async stop() { return { ok: true, message: '' } } },
  })
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  const run = async (name, args) => byName.get(name).execute(args, { agent: { session: { id: 's', header: { cwd } } }, signal: new AbortController().signal })
  return { calls, tools, byName, run, tasks, inspect }
}

try {
  await test('all twelve tools exist with valid parameter schemas', async () => {
    const { tools } = build()
    assert.equal(tools.length, 17)
    const names = tools.map(tool => tool.name).sort()
    assert.deepEqual(names, [
      'android_adb', 'android_app', 'android_avd', 'android_build',
      'android_debug', 'android_devices', 'android_emulator', 'android_env', 'android_files', 'android_input', 'android_logcat',
      'android_perf', 'android_screen', 'android_sdk', 'android_task', 'android_test', 'android_toolchain',
    ])
    for (const tool of tools) {
      assert.equal(tool.parameters.type, 'object', tool.name)
      assert.equal(typeof tool.output.render, 'function', tool.name)
      if (tool.parameters.required !== undefined) {
        assert.ok(Array.isArray(tool.parameters.required), tool.name)
        for (const key of tool.parameters.required) assert.ok(tool.parameters.properties[key] !== undefined, `${tool.name}.${key}`)
      }
    }
  })

  await test('grant and revoke reach the matching app module, not each other', async () => {
    const { calls, run } = build()
    await run('android_app', { action: 'grant', package: 'com.demo', permissions: ['android.permission.CAMERA'] })
    await run('android_app', { action: 'revoke', package: 'com.demo', permissions: ['android.permission.CAMERA'] })
    const names = calls.filter(call => call.name.startsWith('apps.')).map(call => call.name)
    assert.deepEqual(names, ['apps.grant', 'apps.revoke'])
    assert.deepEqual(calls.find(call => call.name === 'apps.grant').args[2], ['android.permission.CAMERA'])
  })

  await test('text with non-ASCII and a selector goes through the Android CLI', async () => {
    const { calls, run } = build()
    const result = await run('android_input', { action: 'text', text: '中文搜索', selector: { text: '搜索' } })
    assert.equal(result.ok, true)
    assert.ok(calls.some(call => call.name === 'inspect.cliInput'), 'expected cliInput')
    assert.equal(calls.some(call => call.name === 'adb.inputText'), false)
  })

  await test('ASCII text stays on adb and reports dropped characters', async () => {
    const { calls, run } = build()
    const result = await run('android_input', { action: 'text', text: 'hello 世界' })
    assert.equal(result.ok, true)
    assert.equal(result.dropped, 2)
    assert.ok(calls.some(call => call.name === 'adb.inputText'))
    assert.equal(calls.some(call => call.name === 'inspect.cliInput'), false)
  })

  await test('tap_label resolves the label then taps its centre', async () => {
    const { calls, run } = build()
    const result = await run('android_input', { action: 'tap_label', label: '#3' })
    assert.equal(result.ok, true)
    assert.deepEqual(result, { action: 'tap_label', ok: true, message: '已点按 #3（12, 34）。', x: 12, y: 34, target: '#3' })
    const resolve = calls.find(call => call.name === 'inspect.resolveLabels')
    assert.deepEqual(resolve.args[0].labels, ['#3'])
    assert.deepEqual(calls.find(call => call.name === 'adb.tap').args.slice(1, 3), [12, 34])
  })

  await test('tap_element matches a node from the ui tree', async () => {
    const { calls, run } = build()
    const result = await run('android_input', { action: 'tap_element', selector: { text: '开始' } })
    assert.equal(result.ok, true)
    assert.equal(result.x, 5)
    assert.match(result.target, /开始/)
    assert.ok(calls.some(call => call.name === 'adb.tap'))
  })

  await test('screen annotate passes the annotated flag through, and its absence is explicit', async () => {
    const { run } = build()
    const annotated = await run('android_screen', { action: 'screenshot', serial: 'emulator-5556', annotate: true })
    assert.equal(annotated.screenshot.annotated, true)
    const plain = await run('android_screen', { action: 'screenshot', serial: 'emulator-5556' })
    assert.equal(plain.screenshot.annotated, undefined)
  })

  await test('avd create with start=true chains the emulator start', async () => {
    const { calls, run } = build()
    const result = await run('android_avd', { action: 'create', name: 'new_avd', image: 'android-35', start: true })
    assert.equal(result.ok, true)
    assert.ok(calls.some(call => call.name === 'avd.create'))
    assert.ok(calls.some(call => call.name === 'actions.startAvd'))
  })

  await test('build resolves a relative project directory against the session cwd', async () => {
    const { calls, run } = build()
    await run('android_build', { action: 'quick', projectDir: 'demo', wait: true })
    const call = calls.find(entry => entry.name === 'quick.build')
    assert.equal(call.args[0].projectDir, path.resolve(cwd, 'demo'))
    assert.equal(call.args[0].mode, 'debug')
  })

  await test('adb tool forwards argv and serial, and clips the output', async () => {
    const { calls, run } = build()
    const result = await run('android_adb', { args: ['shell', 'getprop'], serial: 'emulator-5556' })
    assert.equal(result.ok, true)
    const call = calls.find(entry => entry.name === 'adb.run')
    assert.deepEqual(call.args[0], ['shell', 'getprop'])
    assert.equal(call.args[1].serial, 'emulator-5556')
  })

  await test('task tool lists, waits, and cancels through the registry', async () => {
    const { run } = build()
    const listed = await run('android_task', { action: 'list' })
    assert.deepEqual(listed.tasks, [])
    const missing = await run('android_task', { action: 'get', id: 'nope' })
    assert.equal(missing.ok, false)
    assert.match(missing.message, /没有这个任务/)
    const noId = await run('android_task', { action: 'wait' })
    assert.equal(noId.ok, false)
  })

  await test('renders produce text blocks for representative values', async () => {
    const { byName } = build()
    const envRender = byName.get('android_env').output.render({}, {
      ok: true,
      sdk: { dir: 'E:\\SDK', source: 'ANDROID_HOME', valid: true, platformTools: { adb: 'adb.exe', version: '1' }, cmdlineTools: {}, emulator: { installed: true, path: 'emu.exe', version: '37', acceleration: { available: true, detail: 'WHPX usable' } }, buildTools: [{ id: '37.0.0' }], platforms: [{ id: 'android-35' }], systemImages: [{ id: 'img' }], ndk: {} },
      java: { valid: true, home: 'C:\\jdk', version: '27' },
      gradle: { available: true, version: '9.1', kind: 'wrapper-cache' },
      androidCli: { available: true, version: '1.1' },
      avds: [{ name: 'pixel', apiLevel: 35, abi: 'x86_64' }],
      health: { level: 'warn', problems: [{ level: 'warn', message: '缺少系统镜像', fix: '装一个' }] },
      capabilities: { adb: true, canBuildQuick: true },
    })
    assert.equal(envRender[0].type, 'text')
    assert.match(envRender[0].text, /SDK：E:\\SDK/)
    assert.match(envRender[0].text, /WHPX usable/)
    assert.match(envRender[0].text, /缺少系统镜像/)

    const devicesRender = byName.get('android_devices').output.render({}, {
      devices: [{ id: 'avd:pixel', name: 'Pixel', provider: 'sdk', status: 'running', serial: 'emulator-5556', androidVersion: '15', abi: 'x86_64', resolution: '1080x2400' }],
    })
    assert.match(devicesRender[0].text, /avd:pixel/)

    const screenRender = byName.get('android_screen').output.render({ action: 'both' }, {
      action: 'both',
      ok: true,
      screenshot: { path: '/x.png', bytes: 2048, width: 100, height: 200, annotated: true },
      ui: { text: 'outline line', nodeCount: 3, source: 'android-cli' },
    })
    const text = screenRender.filter(block => block.type === 'text').map(block => block.text).join('\n')
    assert.match(text, /截图：/)
    assert.match(text, /tap_label/)
    assert.match(text, /outline line/)
  })
  await test('android_toolchain lists JDKs and Gradle and renders them', async () => {
    const { byName, calls } = build()
    const tool = byName.get('android_toolchain')
    const value = await tool.execute({ action: 'state' }, { agent: { session: { id: 's', header: { cwd } } }, signal: new AbortController().signal })
    assert.equal(value.ok, true)
    assert.equal(value.jdks.length, 1)
    assert.equal(value.gradles.length, 1)
    assert.ok(calls.some(call => call.name === 'actions.toolchainAction'))
    const blocks = tool.output.render({ action: 'state' }, value)
    const text = blocks.map(block => block.text ?? '').join('\n')
    assert.match(text, /JDK 21/)
    assert.match(text, /Gradle 8\.11\.1/)
  })

  await test('android_perf snapshot renders the core metrics', async () => {
    const { byName } = build()
    const tool = byName.get('android_perf')
    const value = await tool.execute({ action: 'snapshot', serial: 'emulator-5556', package: 'com.demo' }, { agent: { session: { id: 's', header: { cwd } } }, signal: new AbortController().signal })
    assert.equal(value.ok, true)
    const blocks = tool.output.render({ action: 'snapshot' }, value)
    const text = blocks.map(block => block.text ?? '').join('\n')
    assert.match(text, /CPU 12\.5%/)
    assert.match(text, /PSS 204800 KB/)
    assert.match(text, /掉帧 6（1\.99%）/)
    assert.match(text, /58 fps/)
  })

  await test('renderers survive a missing value', async () => {
    const { byName } = build()
    for (const name of ['android_env', 'android_devices', 'android_screen', 'android_adb']) {
      const blocks = byName.get(name).output.render({}, null)
      assert.equal(Array.isArray(blocks), true, name)
      assert.equal(blocks[0].type, 'text', name)
    }
  })
} finally {
  // nothing to clean up: all fakes
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`\n--- ${failure.name}\n${failure.error?.stack ?? failure.error}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}







