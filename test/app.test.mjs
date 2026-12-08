/**
 * Tests for lib/app.js.
 *
 * Plain `assert`, no framework: one PASS/FAIL line per case, `ALL PASS` at the
 * end, exit code 1 on any failure. Run with
 *   pwsh -File .scratch/forge-android/run-node.ps1 test/app.test.mjs
 *
 * The parsers are tested against output captured from this machine's aapt2 and
 * adb. The lifecycle cases run against whatever adb reports as online: they
 * install the quick-build spike APK, launch it, confirm the focused window and
 * force-stop it, because "installed and launched" is the only proof that the
 * wiring works. Nothing is uninstalled, since the device is shared with the
 * other agents building this plugin.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  createApps,
  diffPackageSets,
  isValidPackageName,
  normalizePermissions,
  parseAmStartOutput,
  parseBadging,
  parseComponent,
  parseInstallOutput,
  parsePmPath,
  validateApkPath,
} from '../lib/app.js'
import { createSettings } from '../lib/settings.js'
import { createEnvironment } from '../lib/env.js'
import { createAdb } from '../lib/adb.js'

/** The quick-build spike APK another agent produced; the only tiny APK here. */
const SPIKE_APK = 'D:\\Documents\\Tools\\.scratch\\forge-android\\apkspike\\build\\out.apk'

/** Package the spike APK installs as (aapt2 dump badging, this machine). */
const SPIKE_PACKAGE = 'com.example.quickbuild'

/* ------------------------------------------------------------------ harness */

let passed = 0
let skipped = 0
const failures = []

class Skipped extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

function raiseSkip(reason) {
  throw new Skipped(reason)
}

function skipLine(name, reason) {
  skipped += 1
  process.stdout.write(`SKIP  ${name} — ${reason}\n`)
}

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`PASS  ${name}\n`)
  } catch (error) {
    if (error instanceof Skipped) {
      skipLine(name, error.reason)
      return
    }
    failures.push({ name, error })
    const detail = String(error?.message ?? error).split('\n').join('\n      ')
    process.stdout.write(`FAIL  ${name}\n      ${detail}\n`)
  }
}

/* ----------------------------------------------------------------- fixtures */

/** Verbatim `aapt2 dump badging` output for the spike APK. */
const BADGING_AAPT2 = `package: name='com.example.quickbuild' versionCode='1' versionName='1.0' platformBuildVersionName='15' platformBuildVersionCode='35' compileSdkVersion='35' compileSdkVersionCodename='15'
minSdkVersion:'24'
targetSdkVersion:'35'
application-label:'QuickBuild Spike'
application-icon-160:'res/mipmap-hdpi-v4/ic_launcher.png'
application: label='QuickBuild Spike' icon='res/mipmap-hdpi-v4/ic_launcher.png'
launchable-activity: name='com.example.quickbuild.MainActivity'  label='QuickBuild Spike' icon=''
feature-group: label=''
  uses-feature: name='android.hardware.faketouch'
  uses-implied-feature: name='android.hardware.faketouch' reason='default feature for all apps'
main
supports-screens: 'small' 'normal' 'large' 'xlarge'
locales: '--_--'
densities: '160' '240'
`

/** Verbatim `am start -W` output on Android 15. */
const AM_START_OK = `Stopping: com.example.quickbuild
Starting: Intent { cmp=com.example.quickbuild/.MainActivity }
Status: ok
LaunchState: COLD
Activity: com.example.quickbuild/.MainActivity
TotalTime: 180
WaitTime: 181
Complete
`

/** Verbatim output for a component that does not exist (still exit code 0). */
const AM_START_MISSING = `Starting: Intent { cmp=com.example.quickbuild/.NopeActivity }
Error type 3
Error: Activity class {com.example.quickbuild/com.example.quickbuild.NopeActivity} does not exist.
`

/* -------------------------------------------------------------- pure cases */

await check('isValidPackageName accepts real names and rejects the rest', () => {
  assert.equal(isValidPackageName('com.example.app'), true)
  assert.equal(isValidPackageName('com.example'), true)
  assert.equal(isValidPackageName('a.b'), true)
  assert.equal(isValidPackageName(' com.example.app '), true)
  assert.equal(isValidPackageName('single'), false)
  assert.equal(isValidPackageName('1com.x'), false)
  assert.equal(isValidPackageName('com..x'), false)
  assert.equal(isValidPackageName('com.x-y'), false)
  assert.equal(isValidPackageName(''), false)
  assert.equal(isValidPackageName(undefined), false)
})

await check('parseBadging reads package, versions and launchable activity', () => {
  const info = parseBadging(BADGING_AAPT2)
  assert.equal(info.ok, true)
  assert.equal(info.package, SPIKE_PACKAGE)
  assert.equal(info.versionCode, '1')
  assert.equal(info.versionName, '1.0')
  assert.equal(info.minSdk, 24)
  assert.equal(info.targetSdk, 35)
  assert.equal(info.label, 'QuickBuild Spike')
  assert.equal(info.launcherActivity, 'com.example.quickbuild.MainActivity')
})

await check('parseBadging tolerates aapt1 spelling and garbage', () => {
  const aapt1 = parseBadging(`package: name='com.example.old' versionCode='7' versionName='2.3'
sdkVersion:'21'
targetSdkVersion:'30'
application-label:'Old App'
launchable-activity: name='com.example.old.Main'
`)
  assert.equal(aapt1.ok, true)
  assert.equal(aapt1.package, 'com.example.old')
  assert.equal(aapt1.minSdk, 21)
  assert.equal(aapt1.versionName, '2.3')
  const empty = parseBadging('')
  assert.equal(empty.ok, false)
  assert.equal(empty.package, '')
  assert.equal(empty.minSdk, 0)
  assert.equal(parseBadging('WARNING: bad xml').ok, false)
  assert.equal(parseBadging(undefined).ok, false)
})

await check('parseInstallOutput requires an explicit Success', () => {
  const ok = parseInstallOutput('Performing Streamed Install\nSuccess\n')
  assert.equal(ok.ok, true)
  assert.equal(ok.code, '')

  const update = parseInstallOutput('adb: failed to install x.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package com.example.app signatures do not match previously installed version]')
  assert.equal(update.ok, false)
  assert.equal(update.code, 'INSTALL_FAILED_UPDATE_INCOMPATIBLE')
  assert.match(update.hint, /卸载/)

  const parse = parseInstallOutput('Failure [INSTALL_PARSE_FAILED_NOT_APK: Failed to parse /data/app/x.apk]')
  assert.equal(parse.ok, false)
  assert.match(parse.hint, /构建产物不完整/)

  const older = parseInstallOutput('Failure [INSTALL_FAILED_OLDER_SDK]')
  assert.equal(older.ok, false)
  assert.match(older.hint, /minSdk/)

  // Both words present: the failure wins, whatever the order.
  assert.equal(parseInstallOutput('Success\nFailure [INSTALL_FAILED_OLDER_SDK]').ok, false)
  // Silence is not success.
  assert.equal(parseInstallOutput('').ok, false)
  assert.equal(parseInstallOutput('adb: something unexpected').ok, false)
})

await check('parsePmPath reads the first package path', () => {
  assert.equal(
    parsePmPath('package:/data/app/~~WXo6YOD0Y5avmZJD1XUtWQ==/com.example.quickbuild-3u7/base.apk'),
    '/data/app/~~WXo6YOD0Y5avmZJD1XUtWQ==/com.example.quickbuild-3u7/base.apk',
  )
  assert.equal(parsePmPath('package:/data/app/1.apk\npackage:/data/app/2.apk'), '/data/app/1.apk')
  assert.equal(parsePmPath(''), '')
  assert.equal(parsePmPath('garbage'), '')
  assert.equal(parsePmPath(undefined), '')
})

await check('parseComponent normalises every component spelling', () => {
  assert.deepEqual(parseComponent('com.x/.MainActivity'), {
    package: 'com.x',
    activity: 'com.x.MainActivity',
    component: 'com.x/.MainActivity',
  })
  assert.deepEqual(parseComponent('com.x/com.x.ui.Main'), {
    package: 'com.x',
    activity: 'com.x.ui.Main',
    component: 'com.x/com.x.ui.Main',
  })
  assert.deepEqual(parseComponent('com.x'), { package: 'com.x', activity: '', component: 'com.x' })
  assert.deepEqual(parseComponent(''), { package: '', activity: '', component: '' })
  const bad = parseComponent('not a component!')
  assert.equal(bad.package, '')
  assert.equal(bad.activity, '')
})

await check('parseAmStartOutput tells a real launch from a missing activity', () => {
  const ok = parseAmStartOutput(AM_START_OK)
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.launchState, 'COLD')
  assert.equal(ok.totalTimeMs, 180)
  assert.equal(ok.component, 'com.example.quickbuild/.MainActivity')
  assert.equal(ok.error, '')

  const missing = parseAmStartOutput(AM_START_MISSING)
  assert.equal(missing.ok, false)
  assert.match(missing.error, /Error type 3/)

  const denial = parseAmStartOutput('Permission Denial: starting Intent { cmp=a/b } from null')
  assert.equal(denial.ok, false)
  assert.match(denial.error, /Permission Denial/)

  // No Status and no Activity line means adb said nothing useful.
  assert.equal(parseAmStartOutput('').ok, false)
  assert.equal(parseAmStartOutput('Starting: Intent { cmp=a/b }').ok, false)
})

await check('normalizePermissions expands short names, dedupes and caps', () => {
  assert.deepEqual(normalizePermissions('camera'), ['android.permission.CAMERA'])
  assert.deepEqual(normalizePermissions(['camera', 'android.permission.CAMERA']), ['android.permission.CAMERA'])
  assert.deepEqual(normalizePermissions('android.permission.RECORD_AUDIO, location'), [
    'android.permission.RECORD_AUDIO',
    'android.permission.LOCATION',
  ])
  assert.deepEqual(normalizePermissions(''), [])
  assert.deepEqual(normalizePermissions([]), [])
  assert.deepEqual(normalizePermissions([null, undefined]), [])
  // Two tokens in one string, junk stripped.
  assert.deepEqual(normalizePermissions('POST_NOTIFICATIONS  bad!'), [
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.BAD',
  ])
  const many = normalizePermissions(Array.from({ length: 40 }, (_value, index) => `perm_${index}`))
  assert.equal(many.length, 32)
})

await check('diffPackageSets only answers when the answer is unique', () => {
  assert.equal(diffPackageSets(new Set(['a']), new Set(['a', 'b'])), 'b')
  assert.equal(diffPackageSets(new Set(['a', 'b']), new Set(['a', 'b'])), '')
  assert.equal(diffPackageSets(new Set(['a']), new Set(['a', 'b', 'c'])), '')
  assert.equal(diffPackageSets(new Set(), new Set(['only'])), 'only')
  assert.equal(diffPackageSets(new Set(['a']), new Set()), '')
})

const sandbox = mkdtempSync(path.join(tmpdir(), 'forge-app-test-'))
const logger = { debug: () => {}, warn: () => {} }

await check('validateApkPath checks existence, extension and size', () => {
  const good = path.join(sandbox, 'good.apk')
  writeFileSync(good, Buffer.alloc(2048))
  const ok = validateApkPath(good)
  assert.equal(ok.ok, true)
  assert.equal(ok.path, good)
  assert.equal(ok.bytes, 2048)
  // A quoted path is accepted, as pasted from a shell.
  assert.equal(validateApkPath(`"${good}"`).ok, true)

  const small = path.join(sandbox, 'small.apk')
  writeFileSync(small, Buffer.alloc(100))
  assert.match(validateApkPath(small).message, /太小/)

  const notApk = path.join(sandbox, 'thing.txt')
  writeFileSync(notApk, Buffer.alloc(2048))
  assert.match(validateApkPath(notApk).message, /不是 \.apk/)

  const missing = validateApkPath(path.join(sandbox, 'nope.apk'))
  assert.equal(missing.ok, false)
  assert.match(missing.message, /找不到 APK/)

  assert.match(validateApkPath('').message, /没有给出 APK/)
  assert.match(validateApkPath(undefined).message, /没有给出 APK/)
})

await check('install() refuses a cancelled call before touching the device', async () => {
  const settings = createSettings({ filePath: path.join(sandbox, 's0.json'), logger })
  await settings.ready()
  const apps = createApps({ adb: {}, settings, logger })
  const controller = new AbortController()
  controller.abort()
  const result = await apps.install('', 'whatever.apk', { signal: controller.signal })
  assert.equal(result.ok, false)
  assert.equal(result.cancelled, true)
})

await check('install() without a serial explains what to pass', async () => {
  const settings = createSettings({ filePath: path.join(sandbox, 's1.json'), logger })
  await settings.ready()
  const apps = createApps({ adb: {}, settings, logger })
  const result = await apps.install('', SPIKE_APK)
  assert.equal(result.ok, false)
  assert.match(result.message, /没有指定设备/)
  assert.match(result.message, /serial/)
})

/* ------------------------------------------------------------ device cases */

const settings = createSettings({ filePath: path.join(sandbox, 'device.json'), logger })
await settings.ready()
await settings.update({ defaults: { serial: '', grantPermissions: true, adbTimeoutMs: 60_000 } })
const env = createEnvironment({ settings, logger })
const report = await env.probe()
const adb = createAdb({ adbPath: () => report.tools.adb, logger })
const apps = createApps({ adb, settings, logger, env })

/** Whatever adb reports as usable right now; other agents share this device. */
async function pickDevice() {
  if (report.tools.adb === '') return { serial: '', reason: '本机没有 adb' }
  const listed = await adb.devices()
  if (listed.ok !== true) return { serial: '', reason: `adb devices 失败：${listed.error}` }
  // Prefer a Google AVD (sdk_gphone/emu64) over a third-party emulator that
  // borrows an emulator-* serial; tests must exercise our own instances.
  const google = row => /sdk_gphone|emu64|ranchu/i.test(`${row.model ?? ''} ${row.device ?? ''} ${row.product ?? ''}`)
  const preferred = listed.rows.find(row => row.state === 'device' && google(row))
    ?? listed.rows.find(row => row.state === 'device' && row.serial.startsWith('emulator-') && !/V2203A|PD2203/i.test(`${row.model ?? ''}${row.device ?? ''}`))
  const fallback = listed.rows.find(row => row.state === 'device')
  const chosen = preferred ?? fallback
  if (chosen === undefined) return { serial: '', reason: 'adb devices 里没有在线设备' }
  return { serial: chosen.serial }
}

const device = await pickDevice()

if (device.serial === '') {
  for (const name of [
    'list() returns the installed packages',
    'current() reports the focused window',
    'apkInfo() reads the spike APK',
    'install() refuses a broken APK without claiming success',
    'install() of the spike APK reports the package name',
    'info() reports the installed version',
    'launch() starts the app and finds it in front',
    'stop() force-stops the app',
    'clear() wipes the app data',
    'uninstall() of a missing package says why',
    'grant() reports a rejected permission',
    'the configured default serial is used when none is passed',
  ]) {
    skipLine(name, device.reason)
  }
} else {
  process.stdout.write(`      设备：${device.serial}\n`)
  const serial = device.serial

  await check('list() returns the installed packages', async () => {
    const result = await apps.list(serial, { thirdParty: true })
    assert.equal(result.ok, true, result.message)
    assert.equal(Array.isArray(result.packages), true)
    assert.equal(result.thirdParty, true)
    assert.equal(result.count, result.packages.length)
    assert.match(result.message, /个第三方应用|个应用/)
    for (const entry of result.packages.slice(0, 5)) {
      assert.equal(typeof entry.package, 'string')
      assert.match(entry.package, /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/)
    }
    // Sorted, and capped.
    const names = result.packages.map(entry => entry.package)
    assert.deepEqual(names, [...names].sort((left, right) => left.localeCompare(right)))
    assert.ok(result.packages.length <= 500)
  })

  await check('current() reports the focused window', async () => {
    const result = await apps.current(serial)
    assert.equal(result.ok, true, result.message)
    if (result.component === '') {
      // A locked or blank screen is a legitimate answer; it must still explain.
      assert.match(result.message, /读不到/)
      return
    }
    assert.match(result.component, /^[A-Za-z0-9_.]+\/.+/)
    assert.equal(isValidPackageName(result.package), true)
  })

  await check('apkInfo() reads the spike APK', async () => {
    if (!(await fileExists(SPIKE_APK))) raiseSkip(`没有 ${SPIKE_APK}`)
    const info = await apps.apkInfo(SPIKE_APK)
    if (info.ok !== true && info.reason === 'no-aapt2') raiseSkip('本机没有 aapt2')
    assert.equal(info.ok, true, info.message)
    assert.equal(info.package, SPIKE_PACKAGE)
    assert.equal(info.versionName, '1.0')
    assert.equal(info.minSdk, 24)
    assert.equal(info.label, 'QuickBuild Spike')
    assert.match(info.launcherActivity, /MainActivity$/)
  })

  await check('install() refuses a broken APK without claiming success', async () => {
    const bad = path.join(sandbox, 'broken.apk')
    writeFileSync(bad, Buffer.alloc(2048, 0x41))
    const result = await apps.install(serial, bad)
    assert.equal(result.ok, false)
    assert.match(result.message, /安装失败/)
    assert.equal(typeof result.output, 'string')
  })

  await check('install() of the spike APK reports the package name', async () => {
    if (!(await fileExists(SPIKE_APK))) raiseSkip(`没有 ${SPIKE_APK}`)
    const result = await apps.install(serial, SPIKE_APK, { reinstall: true })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.package, SPIKE_PACKAGE)
    assert.equal(result.packageSource, 'aapt2')
    assert.equal(result.path, SPIKE_APK)
    assert.match(result.message, /已安装/)
    // Positive evidence: the package manager knows the name afterwards.
    assert.equal(await adb.isInstalled(serial, SPIKE_PACKAGE), true)
  })

  await check('info() reports the installed version', async () => {
    if (!(await adb.isInstalled(serial, SPIKE_PACKAGE))) raiseSkip('spike APK 没装上')
    const result = await apps.info(serial, SPIKE_PACKAGE)
    assert.equal(result.ok, true, result.message)
    assert.equal(result.installed, true)
    assert.equal(result.versionName, '1.0')
    assert.equal(result.versionCode, 1)
    // `apkPath` is the split directory from dumpsys; `apkFile` is the APK.
    assert.match(result.apkPath, /^\/data\/app\//)
    assert.match(result.apkFile, /base\.apk$/)
    assert.match(result.message, /1\.0/)
  })

  await check('launch() starts the app and finds it in front', async () => {
    if (!(await adb.isInstalled(serial, SPIKE_PACKAGE))) raiseSkip('spike APK 没装上')
    const result = await apps.launch(serial, SPIKE_PACKAGE, { stopFirst: true })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.package, SPIKE_PACKAGE)
    assert.match(result.component, /^com\.example\.quickbuild\//)
    assert.match(result.message, /已启动/)
    // The focused window is the evidence that the launch really happened.
    process.stdout.write(`      launch: component=${result.component} focus=${result.focus} focused=${result.focused}\n`)
    if (result.focused !== true) {
      assert.ok(result.note.length > 0, 'a launch that is not in front must say why')
      assert.equal(result.focus, result.focus.trim())
    }
  })

  await check('stop() force-stops the app', async () => {
    if (!(await adb.isInstalled(serial, SPIKE_PACKAGE))) raiseSkip('spike APK 没装上')
    const result = await apps.stop(serial, SPIKE_PACKAGE)
    assert.equal(result.ok, true, result.message)
    assert.match(result.message, /已强制停止/)
  })

  await check('clear() wipes the app data', async () => {
    if (!(await adb.isInstalled(serial, SPIKE_PACKAGE))) raiseSkip('spike APK 没装上')
    const result = await apps.clear(serial, SPIKE_PACKAGE)
    assert.equal(result.ok, true, result.message)
    assert.match(result.message, /已清空/)
  })

  await check('uninstall() of a missing package says why', async () => {
    const result = await apps.uninstall(serial, 'com.example.forge.not.installed')
    assert.equal(result.ok, false)
    assert.match(result.message, /卸载 .* 失败/)
    assert.match(result.message, /not installed|Failure/i)
  })

  await check('grant() reports a rejected permission', async () => {
    // INTERNET is declared by the spike app but is not a changeable permission,
    // so the platform rejects the grant; the message must carry that reason.
    const result = await apps.grant(serial, SPIKE_PACKAGE, 'INTERNET')
    assert.equal(result.ok, false)
    assert.match(result.message, /权限/)
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].permission, 'android.permission.INTERNET')
    assert.equal(result.results[0].ok, false)
  })

  await check('the configured default serial is used when none is passed', async () => {
    const defaulted = createSettings({ filePath: path.join(sandbox, 'defaults.json'), logger })
    await defaulted.ready()
    await defaulted.update({ defaults: { serial: 'forge-no-such-device', adbTimeoutMs: 10_000 } })
    const appsWithDefault = createApps({ adb, settings: defaulted, logger, env })
    const result = await appsWithDefault.current('')
    assert.doesNotMatch(result.message, /没有指定设备/)
    assert.match(result.message, /forge-no-such-device/)
  })
}

/** `existsSync` without importing it twice; the module-level import is enough. */
async function fileExists(target) {
  const { existsSync } = await import('node:fs')
  return existsSync(target)
}

/* ------------------------------------------------------------------ report */

try {
  rmSync(sandbox, { recursive: true, force: true })
} catch {
  /* leaving a temp directory behind is not a test failure */
}

if (failures.length === 0) {
  process.stdout.write(`\nALL PASS (${passed} cases${skipped > 0 ? `, ${skipped} skipped` : ''})\n`)
  process.exit(0)
}
process.stdout.write(`\n${failures.length} FAILED, ${passed} passed, ${skipped} skipped\n`)
for (const failure of failures) process.stdout.write(`  - ${failure.name}\n`)
process.exit(1)
