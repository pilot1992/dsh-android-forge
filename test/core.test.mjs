/**
 * Unit tests for the Host spine: utilities, settings, tasks, process, adb
 * parsing, AVD file parsing, and a real environment probe.
 *
 * Run with:
 *   node test/core.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  clampInt, cleanJson, clip, compareVersionsDesc, formatBytes, formatDuration,
  isPngBuffer, pngSize, squashProgress, stripAnsi,
} from '../packages/core/lib/util.js'
import { createTasks } from '../packages/core/lib/tasks.js'
import { createSettings, defaultSettings, normalizeSettings } from '../packages/core/lib/settings.js'
import { isBatchFile, quoteWindowsArg, resolveExecutable, runProcess, startDetached } from '../packages/core/lib/process.js'
import { createAdb, extractDumpXml, parseDeviceLines, parseGetProp, parseWmOutput } from '../packages/core/lib/adb.js'
import { avdRecord, parseImageDir, parseIni, scanAvdFiles } from '../packages/core/lib/avd-files.js'
import { createEnvironment } from '../packages/core/lib/env.js'

let passed = 0
let failed = 0
const failures = []

function test(name, body) {
  return (async () => {
    try {
      await body()
      passed += 1
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      failures.push({ name, error })
      console.log(`FAIL ${name}\n     ${String(error?.message ?? error).split('\n').join('\n     ')}`)
    }
  })()
}

/** One PNG header, enough for the signature checks. */
function pngHeader(width, height) {
  const buffer = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'latin1')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

const scratch = await mkdtemp(path.join(tmpdir(), 'forge-core-'))
console.log(`scratch: ${scratch}\n`)

try {
  // ------------------------------------------------------------------ util
  await test('cleanJson drops undefined, clamps non-finite numbers, unwraps errors', () => {
    const value = cleanJson({
      a: undefined,
      b: Number.NaN,
      c: Infinity,
      d: -0,
      e: [1, undefined, Number.NaN],
      f: new Error('boom'),
      g: { h: undefined, i: 'x' },
    })
    assert.deepEqual(value, { b: 0, c: 0, d: 0, e: [1, null, 0], f: { name: 'Error', message: 'boom' }, g: { i: 'x' } })
  })

  await test('clip bounds text and keeps the tail when asked', () => {
    const text = 'a'.repeat(200)
    assert.ok(clip(text, 50).length < 120)
    assert.ok(clip(text, 50, { fromEnd: true }).endsWith('a'.repeat(50)))
    assert.equal(clip('short', 50), 'short')
  })

  await test('squashProgress collapses carriage-return progress bars', () => {
    // A finished line keeps its last frame before the newline.
    assert.equal(squashProgress('Downloading [##   ] 10%\rDownloading [#####] 60%\r\ntail'), 'Downloading [#####] 60%\ntail')
    // A final overprint without a trailing carriage return keeps the last text.
    assert.equal(squashProgress('Downloading [##   ] 10%\rdone\ntail'), 'done\ntail')
    assert.equal(stripAnsi('\u001B[31mred\u001B[0m'), 'red')
  })

  await test('formatters and comparators are stable', () => {
    assert.equal(formatBytes(0), '0 B')
    assert.equal(formatBytes(1024), '1 KB')
    assert.equal(formatBytes(1536), '1.5 KB')
    assert.equal(formatDuration(500), '500ms')
    assert.equal(formatDuration(1500), '1.5s')
    assert.equal(formatDuration(65_000), '1m 05s')
    assert.deepEqual(['1.10.0', '2.0.0', '1.9.9'].sort(compareVersionsDesc), ['2.0.0', '1.10.0', '1.9.9'])
    assert.equal(clampInt('7', 1, 5, 3), 5)
    assert.equal(clampInt(undefined, 1, 5, 3), 3)
  })

  await test('PNG helpers validate signature and size', () => {
    const header = pngHeader(1080, 2400)
    assert.equal(isPngBuffer(header), true)
    assert.deepEqual(pngSize(header), { width: 1080, height: 2400 })
    assert.equal(isPngBuffer(Buffer.from('nope')), false)
    assert.equal(pngSize(Buffer.from('nope')), undefined)
  })

  // -------------------------------------------------------------- settings
  await test('normalizeSettings fills defaults and rejects unknown keys', () => {
    const settings = normalizeSettings({ toolchain: 'nonsense', paths: { sdkDir: ' E:\\SDK ' }, extra: 1 })
    assert.equal(settings.toolchain, 'auto')
    assert.equal(settings.paths.sdkDir, path.normalize('E:\\SDK'))
    assert.equal(settings.paths.adb, '')
    assert.equal('extra' in settings, false)
    assert.deepEqual(normalizeSettings({ emulator: { gpu: 'nope', ramMb: -5, cores: 999 } }).emulator.gpu, 'auto')
    assert.equal(normalizeSettings({ emulator: { ramMb: -5 } }).emulator.ramMb, 0)
    assert.equal(normalizeSettings({ emulator: { cores: 999 } }).emulator.cores, 32)
    assert.deepEqual(Object.keys(defaultSettings()).sort(), ['build', 'control', 'defaults', 'disabledExternal', 'emulator', 'external', 'paths', 'screenshots', 'signing', 'stream', 'toolchain', 'toolchains', 'ui', 'version'])
  })

  await test('external emulator records are normalised and deduplicated', () => {
    const settings = normalizeSettings({
      external: [
        { id: 'mumu-0', kind: 'mumu', name: 'MuMu', adbAddress: '127.0.0.1:16384' },
        { id: 'mumu-0', kind: 'mumu', name: 'duplicate', adbAddress: '127.0.0.1:16385' },
        { kind: 'custom', name: 'no address' },
        { kind: 'unknown-kind', name: 'x', adbAddress: '1.2.3.4:5555' },
      ],
    })
    assert.equal(settings.external.length, 3)
    assert.equal(settings.external[0].name, 'MuMu')
    assert.equal(settings.external[1].name, 'no address')
    assert.equal(settings.external[2].kind, 'custom')
  })

  await test('settings document round-trips and publishes changes', async () => {
    const file = path.join(scratch, 'settings', 'settings.json')
    const settings = createSettings({ filePath: file })
    await settings.ready()
    assert.equal(settings.get().toolchain, 'auto')
    const seen = []
    const unsubscribe = settings.subscribe(value => seen.push(value.toolchain))
    await settings.update({ toolchain: 'classic' })
    await settings.updateSection('emulator', { headless: true, gpu: 'host' })
    assert.equal(settings.get().toolchain, 'classic')
    assert.equal(settings.get().emulator.headless, true)
    assert.equal(settings.get().emulator.gpu, 'host')
    assert.deepEqual(seen, ['classic', 'classic'])
    unsubscribe()
    const reloaded = createSettings({ filePath: file })
    await reloaded.ready()
    assert.equal(reloaded.get().toolchain, 'classic')
    assert.equal(reloaded.get().emulator.headless, true)
    const raw = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(raw.version, 1)
  })

  await test('a corrupt settings document is quarantined, not overwritten', async () => {
    const file = path.join(scratch, 'corrupt', 'settings.json')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, '{ not json', 'utf8')
    const warnings = []
    const settings = createSettings({ filePath: file, logger: { warn: message => warnings.push(message) } })
    await settings.ready()
    assert.equal(settings.get().toolchain, 'auto')
    assert.ok(warnings.some(line => line.includes('moved to')))
    const siblings = await readFile(file, 'utf8').catch(() => 'missing')
    assert.equal(siblings, 'missing')
  })

  // ----------------------------------------------------------------- tasks
  await test('tasks run, log, progress, and settle', async () => {
    const tasks = createTasks({ maxTasks: 4 })
    const task = tasks.start({
      kind: 'demo',
      title: '示例任务',
      run: async control => {
        control.log('第一行')
        control.log('第二行\n第三行')
        control.progress(40, '进行中')
        control.setPid(4242)
        return { value: 7 }
      },
    })
    assert.equal(task.status, 'running')
    const done = await tasks.wait(task.id, { timeoutMs: 5_000 })
    assert.equal(done.status, 'succeeded')
    assert.equal(done.result.value, 7)
    assert.equal(done.percent, 100)
    assert.deepEqual(done.logs, ['第一行', '第二行', '第三行'])
    assert.equal(tasks.list({ limit: 5 }).length, 1)
  })

  await test('a failing task reports its message and a cancelled task stops', async () => {
    const tasks = createTasks()
    const failing = tasks.start({ kind: 'fail', title: '失败', run: async () => { throw new Error('坏了') } })
    const failed = await tasks.wait(failing.id, { timeoutMs: 5_000 })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error, '坏了')

    const pending = tasks.start({
      kind: 'slow',
      title: '慢任务',
      run: async control => {
        await new Promise(resolve => {
          control.signal.addEventListener('abort', resolve, { once: true })
          setTimeout(resolve, 5_000)
        })
        if (control.signal.aborted) throw new Error('cancelled')
        return { done: true }
      },
    })
    assert.equal(tasks.cancel(pending.id), true)
    const cancelled = await tasks.wait(pending.id, { timeoutMs: 5_000 })
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(tasks.cancel(pending.id), false)
  })

  await test('wait times out without stopping the task', async () => {
    const tasks = createTasks()
    const task = tasks.start({
      kind: 'slow2',
      title: '慢',
      run: async () => {
        await new Promise(resolve => setTimeout(resolve, 300))
        return { ok: true }
      },
    })
    const early = await tasks.wait(task.id, { timeoutMs: 30 })
    assert.equal(early.timedOut, true)
    const later = await tasks.wait(task.id, { timeoutMs: 5_000 })
    assert.equal(later.status, 'succeeded')
  })

  // --------------------------------------------------------------- process
  await test('runProcess captures stdout/stderr and exit codes', async () => {
    const result = await runProcess(process.execPath, ['-e', 'console.error("err-line"); console.log("out-line")'], {
      timeoutMs: 20_000,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
    assert.equal(result.ok, true)
    assert.match(result.stdout, /out-line/)
    assert.match(result.stderr, /err-line/)
    assert.equal(result.code, 0)
  })

  await test('runProcess times out and kills the process', async () => {
    const started = Date.now()
    const result = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      timeoutMs: 600,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
    assert.equal(result.ok, false)
    assert.equal(result.timedOut, true)
    assert.ok(Date.now() - started < 20_000)
  })

  await test('runProcess mustSucceed throws a ProcessError with output', async () => {
    let caught
    try {
      await runProcess(process.execPath, ['-e', 'console.error("bad thing"); process.exit(3)'], {
        timeoutMs: 20_000,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        mustSucceed: true,
        errorMessage: '命令失败',
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught !== undefined)
    assert.equal(caught.code, 'process/exit')
    assert.equal(caught.exitCode, 3)
    assert.match(caught.message, /命令失败/)
  })

  await test('batch files run through cmd with correct argument quoting', async () => {
    const bat = path.join(scratch, 'echo args.bat')
    // %~1 strips the quotes cmd keeps in %1 for a quoted argument.
    await writeFile(bat, '@echo off\r\necho got:[%~1]\r\n', 'utf8')
    assert.equal(isBatchFile(bat), true)
    assert.equal(quoteWindowsArg('a b'), '"a b"')
    const result = await runProcess(bat, ['wor ld'], { timeoutMs: 20_000 })
    assert.equal(result.ok, true)
    assert.match(result.stdout, /got:\[wor ld\]/)
  })

  await test('resolveExecutable finds an absolute file and a PATH name', () => {
    const found = resolveExecutable([process.execPath], ['definitely-not-a-real-tool-xyz'])
    assert.equal(found, process.execPath)
    const adb = resolveExecutable([], ['adb'])
    if (adb !== '') assert.ok(existsSync(adb))
  })

  await test('startDetached writes a log and reports a live pid', async () => {
    const log = path.join(scratch, 'detached.log')
    const started = startDetached({
      command: process.execPath,
      args: ['-e', 'console.log("detached-ok"); setTimeout(() => {}, 1500)'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      logFile: log,
    })
    assert.ok(Number.isFinite(started.pid))
    await new Promise(resolve => setTimeout(resolve, 1200))
    const text = await readFile(log, 'utf8')
    assert.match(text, /detached-ok/)
  })

  // ------------------------------------------------------------------- adb
  await test('parseDeviceLines handles the real adb table', () => {
    const rows = parseDeviceLines([
      'List of devices attached',
      'emulator-5554          device product:PD2203 model:V2203A device:PD2203 transport_id:1',
      '127.0.0.1:16384        offline',
      '* daemon started successfully',
      '',
    ].join('\n'))
    assert.equal(rows.length, 2)
    assert.deepEqual(rows[0], {
      serial: 'emulator-5554',
      state: 'device',
      product: 'PD2203',
      model: 'V2203A',
      device: 'PD2203',
      transportId: '1',
      usb: '',
    })
    assert.equal(rows[1].state, 'offline')
  })

  await test('parseGetProp and parseWmOutput read the documented formats', () => {
    const props = parseGetProp('[ro.product.model]: [Pixel 8]\n[ro.build.version.sdk]: [35]\n')
    assert.deepEqual(props, { 'ro.product.model': 'Pixel 8', 'ro.build.version.sdk': '35' })
    assert.deepEqual(parseWmOutput('Physical size: 1080x1920\nOverride size: 1080x2400\n', 'size'), {
      value: '1080x2400', width: 1080, height: 2400, overridden: true,
    })
    assert.deepEqual(parseWmOutput('Physical density: 420\n', 'density'), { value: 420, overridden: false })
  })

  await test('extractDumpXml survives surrounding chatter', () => {
    const xml = extractDumpXml('UI hierchary dumped to: /dev/tty\n<?xml version="1.0"?><hierarchy><node text="hi"/></hierarchy>\nnoise')
    assert.equal(xml, '<?xml version="1.0"?><hierarchy><node text="hi"/></hierarchy>')
    assert.equal(extractDumpXml('nothing here'), '')
  })

  await test('adb facade refuses to run without a path', async () => {
    const adb = createAdb({ adbPath: () => '' })
    assert.equal(adb.available(), false)
    await assert.rejects(() => adb.devices(), /没有找到 adb/)
  })

  // --------------------------------------------------------------- avd-files
  await test('parseIni, parseImageDir, avdRecord read a realistic AVD', () => {
    const ini = parseIni('# comment\npath=C:\\Users\\x\\.android\\avd\\Pixel.avd\npath.rel=avd\\Pixel.avd\ntarget=android-35\n')
    assert.equal(ini.path, 'C:\\Users\\x\\.android\\avd\\Pixel.avd')
    assert.equal(ini.target, 'android-35')
    const image = parseImageDir('system-images\\android-35\\google_apis\\x86_64\\')
    assert.deepEqual(image, { api: '35', apiLevel: 35, tag: 'google_apis', abi: 'x86_64', packageId: 'system-images;android-35;google_apis;x86_64' })
    const record = avdRecord({
      name: 'Pixel',
      iniPath: 'C:\\x\\Pixel.ini',
      dir: 'C:\\x\\Pixel.avd',
      ini: { target: 'android-35' },
      config: {
        'avd.ini.displayname': 'Pixel 8',
        'abi.type': 'x86_64',
        'tag.id': 'google_apis',
        'hw.ramSize': '2048',
        'hw.lcd.width': '1080',
        'hw.lcd.height': '2400',
        'hw.lcd.density': '420',
        'hw.device.name': 'pixel_8',
        'image.sysdir.1': 'system-images\\android-35\\google_apis\\x86_64\\',
      },
    })
    assert.equal(record.displayName, 'Pixel 8')
    assert.equal(record.apiLevel, 35)
    assert.equal(record.abi, 'x86_64')
    assert.equal(record.resolution, '1080x2400')
    assert.equal(record.ramMb, 2048)
    assert.equal(record.packageId, 'system-images;android-35;google_apis;x86_64')
  })

  await test('scanAvdFiles finds AVDs in ANDROID_AVD_HOME', async () => {
    const home = path.join(scratch, 'avd-home')
    const avdDir = path.join(home, 'Fake_Phone.avd')
    await mkdir(avdDir, { recursive: true })
    await writeFile(path.join(home, 'Fake_Phone.ini'), `path=${avdDir}\ntarget=android-34\n`, 'utf8')
    await writeFile(path.join(avdDir, 'config.ini'), 'abi.type=x86_64\nhw.lcd.width=800\nhw.lcd.height=1280\nimage.sysdir.1=system-images\\\\android-34\\\\default\\\\x86_64\\\\\n', 'utf8')
    const previous = process.env.ANDROID_AVD_HOME
    process.env.ANDROID_AVD_HOME = home
    try {
      const avds = await scanAvdFiles()
      const fake = avds.find(record => record.name === 'Fake_Phone')
      assert.ok(fake !== undefined, 'expected Fake_Phone to be listed')
      assert.equal(fake.apiLevel, 34)
      assert.equal(fake.resolution, '800x1280')
    } finally {
      if (previous === undefined) delete process.env.ANDROID_AVD_HOME
      else process.env.ANDROID_AVD_HOME = previous
    }
  })

  // ---------------------------------------------------------------- env probe
  await test('environment probe finds this machine\'s real toolchain', async () => {
    const settings = createSettings({ filePath: path.join(scratch, 'probe-settings.json') })
    await settings.ready()
    const env = createEnvironment({ settings, logger: { debug: () => {}, warn: () => {} } })
    const report = await env.probe({ refresh: true, deep: false })
    assert.equal(typeof report.at, 'number')
    assert.ok(report.sdk.valid, `expected a valid SDK, got ${report.sdk.dir}`)
    assert.ok(report.tools.adb !== '', 'expected adb to be located')
    assert.ok(report.sdk.buildTools.length > 0, 'expected build-tools')
    assert.ok(report.sdk.platforms.length > 0, 'expected platforms')
    assert.ok(report.java.valid, 'expected a JDK')
    assert.ok(report.gradle.available, 'expected a Gradle distribution')
    assert.ok(report.avdHomes.length > 0)
    assert.ok(['ok', 'warn', 'error'].includes(report.health.level))
    const capabilities = report.capabilities
    assert.equal(typeof capabilities.canBuildQuick, 'boolean')
    assert.equal(typeof capabilities.canCreateAvd, 'boolean')
    // The second probe should come from cache unless forced.
    const cached = await env.probe()
    assert.equal(cached.at, report.at)
  })

  await test('environment probe tolerates a bogus configured SDK path', async () => {
    const settings = createSettings({ filePath: path.join(scratch, 'probe-bad.json') })
    await settings.ready()
    await settings.update({ paths: { sdkDir: path.join(scratch, 'does-not-exist') } })
    const env = createEnvironment({ settings, logger: { debug: () => {}, warn: () => {} } })
    const report = await env.probe({ refresh: true })
    // The bogus explicit path is ignored in favour of environment detection only
    // when it is missing entirely; either way the report must stay coherent.
    assert.equal(typeof report.sdk.dir, 'string')
    assert.equal(typeof report.health.level, 'string')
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






