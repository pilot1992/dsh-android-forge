/**
 * Kotlin through the no-Gradle quick pipeline (`lib/build/quick.js`).
 *
 * Three layers:
 *
 * - **Pure**: the Kotlin scaffold and the Java scaffold next to it — the Kotlin
 *   file set, the README warning about the first-build download, and the fact
 *   that the Java templates are unchanged.
 * - **Real, no compiler needed**: source discovery and the two guard rails
 *   (`kotlin: false` must refuse a Kotlin project; a project with no sources
 *   must name both extensions). These run the real aapt2/javac pipeline.
 * - **Gated real build** (`FORGE_KOTLIN_E2E=1`): scaffold a Kotlin project,
 *   build a signed APK, prove the dex contains the Kotlin class *and* the Kotlin
 *   stdlib, dump badging, and install/launch it on a connected device when one
 *   is available. A mixed Java+Kotlin project is built too, which is what
 *   proves both reference directions work.
 *
 * Run with:
 *   node test/quick-kotlin.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { inflateRawSync } from 'node:zlib'

const LIB = new URL('../packages/build/', import.meta.url).href
const CORE = new URL('../packages/core/lib/', import.meta.url).href
const SCRATCH_ROOT = path.join(tmpdir(), 'dsh-android-forge')
await mkdir(SCRATCH_ROOT, { recursive: true })
// Per-run directory so two suites can run at the same time without EBUSY.
const WORK = await mkdtemp(path.join(SCRATCH_ROOT, 'quick-kotlin-run-'))

const { createSettings } = await import(`${CORE}settings.js`)
const { createEnvironment } = await import(`${CORE}env.js`)
const { createTasks } = await import(`${CORE}tasks.js`)
const { createScaffold, kotlinProjectFiles, quickProjectFiles } = await import(`${LIB}scaffold.js`)
const { createQuickBuilder, readZipEntries } = await import(`${LIB}quick.js`)
const { DEFAULT_KOTLIN_VERSION, createKotlinToolchain } = await import(`${LIB}kotlin.js`)
const { runProcess } = await import(`${CORE}process.js`)
const { formatBytes } = await import(`${CORE}util.js`)

// ---------------------------------------------------------------------------
// Harness (same shape as test/build.test.mjs)
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0
let skipped = 0
const failures = []

class SkipError extends Error {}

/**
 * @param {string} name
 * @param {() => Promise<void> | void} body
 */
async function test(name, body) {
  try {
    await body()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    if (error instanceof SkipError) {
      skipped += 1
      console.log(`SKIP  ${name} — ${error.message}`)
      return
    }
    failed += 1
    failures.push(name)
    console.log(`FAIL  ${name}`)
    console.log(`      ${String(error?.message ?? error).split('\n').join('\n      ')}`)
  }
}

function skip(name, reason) {
  skipped += 1
  console.log(`SKIP  ${name} — ${reason}`)
}

async function fresh(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  await mkdir(dir, { recursive: true })
  return dir
}

const logger = { debug: () => {}, warn: () => {} }

/** Read one entry out of a zip buffer (enough for `classes.dex`). */
function readZipEntryData(buffer, entry) {
  const offset = entry.localHeaderOffset
  if (buffer.readUInt32LE(offset) !== 0x04034b50) throw new Error('bad zip local header')
  const nameLength = buffer.readUInt16LE(offset + 26)
  const extraLength = buffer.readUInt16LE(offset + 28)
  const start = offset + 30 + nameLength + extraLength
  const raw = buffer.subarray(start, start + entry.compressedSize)
  return entry.method === 0 ? raw : inflateRawSync(raw)
}

/** The dex payload of an APK buffer. */
function classesDexOf(apk) {
  const { entries } = readZipEntries(apk)
  const entry = entries.find(candidate => candidate.name === 'classes.dex')
  if (entry === undefined) throw new Error(`APK 里没有 classes.dex（entries: ${entries.map(e => e.name).join(', ')}）`)
  return readZipEntryData(apk, entry)
}

/** Find adb without relying on the environment probe. */
async function findAdb() {
  const guesses = [
    process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe') : '',
    process.env.ANDROID_SDK_ROOT ? path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb.exe') : '',
    'E:\\AndroidSDK\\platform-tools\\adb.exe',
  ].filter(candidate => candidate !== '')
  for (const candidate of guesses) {
    if (existsSync(candidate)) return candidate
  }
  return ''
}

/** Serials in the `device` state. */
async function listDevices(adb) {
  const result = await runProcess(adb, ['devices'], { mustSucceed: false, timeoutMs: 30_000 })
  return result.stdout
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .filter(parts => parts.length === 2 && parts[1] === 'device')
    .map(parts => parts[0])
}

await mkdir(WORK, { recursive: true })

// ---------------------------------------------------------------------------
// 1. Pure: the Kotlin scaffold
// ---------------------------------------------------------------------------

await test('Kotlin 模板：文件集合是 Kotlin 版活动 + 共享资源', () => {
  const packageName = 'com.forge.kotlintest'
  const files = kotlinProjectFiles({ packageName, appName: 'Kotlin 自测', minSdk: 24, targetSdk: 35 })
  const paths = files.map(file => file.path)
  assert.deepEqual(paths, [
    'AndroidManifest.xml',
    'res/values/strings.xml',
    'res/values/themes.xml',
    'res/layout/activity_main.xml',
    'res/drawable/ic_launcher.xml',
    'src/com/forge/kotlintest/MainActivity.kt',
    'README.md',
  ])
  const byPath = new Map(files.map(file => [file.path, file.data]))
  // The manifest still names the activity, and the package is the source of R.
  const manifest = byPath.get('AndroidManifest.xml')
  assert.match(manifest, /package="com\.forge\.kotlintest"/)
  assert.match(manifest, /android:name="\.MainActivity"/)
  assert.match(manifest, /android:exported="true"/)
  // The activity is Kotlin, uses R, and is plain android.app.Activity.
  const activity = byPath.get('src/com/forge/kotlintest/MainActivity.kt')
  assert.match(activity, /^package com\.forge\.kotlintest$/m)
  assert.match(activity, /^import android\.app\.Activity$/m)
  assert.match(activity, /class MainActivity : Activity\(\)/)
  assert.match(activity, /R\.id\.hello_body/)
  assert.match(activity, /R\.string\.tapped_prefix/)
  assert.match(activity, /setOnClickListener/)
  assert.doesNotMatch(activity, /androidx\./)
  assert.doesNotMatch(activity, /Composable/)
  // The screen's wording tells the truth about which compilers ran.
  assert.match(byPath.get('res/values/strings.xml'), /kotlinc/)
  // The README must warn about the one-time download, not hide it.
  const readme = byPath.get('README.md')
  assert.match(readme, /下载 Kotlin 编译器/)
  assert.match(readme, /80 MB/)
  assert.match(readme, /android_build/)
  assert.match(readme, /kotlinc/)
})

await test('Kotlin 模板：kotlin 标志与 kotlinProjectFiles 等价，且参数校验一致', () => {
  const input = { packageName: 'com.forge.kotlintest', activity: 'MainActivity', minSdk: 24, targetSdk: 35 }
  assert.deepEqual(quickProjectFiles({ ...input, template: 'kotlin' }), kotlinProjectFiles(input))
  assert.deepEqual(quickProjectFiles({ ...input, template: 'KOTLIN' }), kotlinProjectFiles(input), 'case-insensitive')
  assert.throws(() => kotlinProjectFiles({ packageName: 'invalid' }), /包名不合法/)
  assert.throws(() => kotlinProjectFiles({ packageName: 'com.a.b', activity: '1Bad' }), /Activity 类名不合法/)
})

await test('Java quick 模板没被改动：没有 .kt，也没有 kotlinc 字样', () => {
  const files = quickProjectFiles({ packageName: 'com.forge.buildspike.quicktest', appName: '工坊自测', minSdk: 24, targetSdk: 35 })
  const paths = files.map(file => file.path)
  assert.ok(paths.includes('src/com/forge/buildspike/quicktest/MainActivity.java'))
  assert.ok(!paths.some(entry => entry.endsWith('.kt')))
  const byPath = new Map(files.map(file => [file.path, file.data]))
  const activity = byPath.get('src/com/forge/buildspike/quicktest/MainActivity.java')
  assert.match(activity, /public class MainActivity extends Activity/)
  assert.match(activity, /new View\.OnClickListener\(\)/)
  assert.doesNotMatch(byPath.get('README.md'), /kotlinc/i)
  assert.doesNotMatch(byPath.get('res/values/strings.xml'), /kotlinc/i)
  assert.match(byPath.get('res/values/strings.xml'), /aapt2 \+ javac \+ d8/)
})

// ---------------------------------------------------------------------------
// 2. Real pipeline: scaffold writing + guards (no Kotlin compiler needed)
// ---------------------------------------------------------------------------

const settings = createSettings({ filePath: path.join(WORK, 'settings.json'), logger })
await settings.ready()
await settings.update({
  toolchains: { dir: path.join(WORK, 'toolchains') },
  build: { minSdk: 24, targetSdk: 35 },
})
const env = createEnvironment({ settings, logger })
const tasks = createTasks({ logger })
const scaffold = createScaffold({ logger })
const quick = createQuickBuilder({ env, settings, tasks, logger })

const probe = await quick.probe()
if (!probe.ok) {
  const reasons = probe.problems.map(problem => problem.message).join('；')
  skip('真实 Kotlin quick 构建', `工具链不完整：${reasons}`)
} else {
  console.log(`\n# toolchain: build-tools ${probe.buildTools}, ${probe.platform}, javac ${probe.javaVersion}`)
}

await test('scaffold.createKotlin 写盘：.kt 活动 + README，且拒绝重复覆盖', async () => {
  const dir = await fresh(path.join(WORK, 'scaffold-kotlin'))
  const created = await scaffold.createKotlin({
    dir,
    packageName: 'com.forge.scaffoldkotlin',
    appName: 'Kotlin 模板',
    minSdk: 24,
    targetSdk: 35,
  })
  assert.equal(created.ok, true)
  assert.equal(created.template, 'kotlin')
  assert.match(created.note, /下载 Kotlin 编译器/)
  for (const relative of [
    'AndroidManifest.xml',
    'res/values/strings.xml',
    'res/values/themes.xml',
    'res/layout/activity_main.xml',
    'res/drawable/ic_launcher.xml',
    'src/com/forge/scaffoldkotlin/MainActivity.kt',
  ]) {
    assert.ok(existsSync(path.join(dir, ...relative.split('/'))), `${relative} should exist`)
  }
  assert.ok(!existsSync(path.join(dir, 'src/com/forge/scaffoldkotlin/MainActivity.java')))
  // A second run must refuse instead of merging into the existing project.
  await assert.rejects(
    () => scaffold.createKotlin({ dir, packageName: 'com.forge.scaffoldkotlin' }),
    /已经有一个 Android 工程/,
  )
  // createQuick with template=kotlin is the same writer.
  const dir2 = await fresh(path.join(WORK, 'scaffold-kotlin-via-quick'))
  const created2 = await scaffold.createQuick({
    dir: dir2,
    packageName: 'com.forge.scaffoldkotlin',
    template: 'kotlin',
  })
  assert.equal(created2.template, 'kotlin')
  assert.ok(existsSync(path.join(dir2, 'src/com/forge/scaffoldkotlin/MainActivity.kt')))
})

await test('守卫：工程里有 .kt 但传 kotlin:false 时构建失败并说明原因', async () => {
  if (!probe.ok) throw new SkipError('工具链不完整')
  const dir = await fresh(path.join(WORK, 'guard-kotlin-false'))
  await scaffold.createKotlin({ dir, packageName: 'com.forge.kotlinfalse', minSdk: 24, targetSdk: 35 })
  const result = await quick.build({ projectDir: dir, kotlin: false, timeoutMs: 180_000 })
  assert.equal(result.ok, false)
  assert.equal(result.failedStage, 'javac')
  assert.match(result.message, /kotlin:false/)
  assert.match(result.message, /Kotlin 源文件/)
  // The full pipeline must not have reached d8: nothing was silently dropped.
  assert.ok(!(result.stages ?? []).some(stage => stage.name === 'd8'))
})

await test('守卫：一个源码文件都没有时报错同时提到 .java 与 .kt', async () => {
  if (!probe.ok) throw new SkipError('工具链不完整')
  const dir = await fresh(path.join(WORK, 'guard-no-sources'))
  await scaffold.createQuick({ dir, packageName: 'com.forge.nosources', minSdk: 24, targetSdk: 35 })
  await rm(path.join(dir, 'src'), { recursive: true, force: true })
  const result = await quick.build({ projectDir: dir, timeoutMs: 180_000 })
  assert.equal(result.ok, false)
  assert.equal(result.failedStage, 'javac')
  assert.match(result.message, /\.java 或 \.kt/)
  assert.match(result.message, /没有源码/)
})

// ---------------------------------------------------------------------------
// 3. Gated: a real APK, dex proof, badging, and the device
// ---------------------------------------------------------------------------

const E2E = process.env.FORGE_KOTLIN_E2E === '1'
const KOTLIN_PACKAGE = 'com.forge.kotlintest'
const kotlinProjectDir = path.join(WORK, 'kotlin-app')
const mixedProjectDir = path.join(WORK, 'mixed-app')
let kotlinBuild

/** Ensure the compiler is available; a network failure is a SKIP, not a fail. */
async function ensureKotlinCompiler() {
  const toolchain = createKotlinToolchain({ settings, env, logger })
  const ensured = await toolchain.ensureCompiler({ version: DEFAULT_KOTLIN_VERSION })
  if (ensured.ok === true) return ensured
  if (/HTTP|超时|下载|连接|ECONN|ECONNRESET|socket|ENOTFOUND|代理/i.test(ensured.message)) {
    throw new SkipError(`Kotlin 编译器不可用（网络问题）：${ensured.message}`)
  }
  throw new Error(ensured.message)
}

if (!E2E) {
  skip('真实 Kotlin quick 构建：APK + dex + badging', '未设置 FORGE_KOTLIN_E2E=1')
  skip('混合 Java+Kotlin：双向引用都能编译', '未设置 FORGE_KOTLIN_E2E=1')
  skip('真机/模拟器：安装并启动 Kotlin APK', '未设置 FORGE_KOTLIN_E2E=1')
} else {
  await test('真实 Kotlin quick 构建：签名 APK、dex 里有 Kotlin 类与标准库、badging 正确', async () => {
    if (!probe.ok) throw new SkipError(`工具链不完整：${probe.problems.map(problem => problem.message).join('；')}`)
    const ensured = await ensureKotlinCompiler()
    console.log(`      kotlinc ${ensured.version}: ${ensured.home}（downloaded=${ensured.downloaded}）`)

    await fresh(kotlinProjectDir)
    await scaffold.createKotlin({
      dir: kotlinProjectDir,
      packageName: KOTLIN_PACKAGE,
      appName: 'Kotlin 自测',
      minSdk: 24,
      targetSdk: 35,
    })

    const startedAt = Date.now()
    kotlinBuild = await quick.build({
      projectDir: kotlinProjectDir,
      minSdk: 24,
      targetSdk: 35,
      kotlinVersion: DEFAULT_KOTLIN_VERSION,
      timeoutMs: 600_000,
    })
    const wallMs = Date.now() - startedAt
    console.log(`      build ok=${kotlinBuild.ok} durationMs=${kotlinBuild.durationMs} wall=${wallMs}ms`)
    for (const stage of kotlinBuild.stages ?? []) {
      console.log(`      ${stage.name.padEnd(14)} ${String(stage.ms).padStart(6)}ms ${stage.ok ? 'ok' : 'FAIL'}`)
    }
    assert.equal(kotlinBuild.ok, true, `build failed: ${kotlinBuild.message}`)
    assert.ok(kotlinBuild.apkPath !== '' && existsSync(kotlinBuild.apkPath), `APK missing: ${kotlinBuild.apkPath}`)
    assert.equal(kotlinBuild.packageName, KOTLIN_PACKAGE)
    assert.equal(kotlinBuild.activity, `${KOTLIN_PACKAGE}.MainActivity`)
    assert.ok((kotlinBuild.stages ?? []).every(stage => stage.ok === true), 'every stage must succeed')

    // The stage text the lead asked for: both counts, the total, and kotlinc.
    const javacStage = (kotlinBuild.stages ?? []).find(stage => stage.name === 'javac')
    assert.ok(javacStage !== undefined)
    console.log(`      javac stage:\n        ${javacStage.output.split('\n').slice(0, 3).join('\n        ')}`)
    assert.match(javacStage.output, /javac：0 个 Java \+ 1 个 Kotlin → \d+ 个 class/)
    assert.match(javacStage.output, new RegExp(`kotlinc ${DEFAULT_KOTLIN_VERSION.replace(/\./g, '\\.')}`))

    const apk = await readFile(kotlinBuild.apkPath)
    const dex = classesDexOf(apk)
    // The Kotlin class itself…
    assert.ok(
      dex.includes(Buffer.from(`L${KOTLIN_PACKAGE.replace(/\./g, '/')}/MainActivity;`)),
      'classes.dex must contain the Kotlin activity',
    )
    // …and the stdlib, which proves `runtimeJars` reached d8.
    assert.ok(dex.includes(Buffer.from('Lkotlin/jvm/internal/Intrinsics;')), 'classes.dex must contain the Kotlin stdlib')
    console.log(`      APK ${formatBytes(apk.length)} / ${formatBytes(dex.length)} dex`)

    // The manifest aapt2 linked is the one the Kotlin activity launches from.
    const badging = await runProcess(probe.aapt2, ['dump', 'badging', kotlinBuild.apkPath], {
      mustSucceed: false,
      timeoutMs: 60_000,
    })
    assert.equal(badging.code, 0, badging.stderr)
    assert.match(badging.stdout, new RegExp(`package: name='${KOTLIN_PACKAGE.replace(/\./g, '\\.')}'`))
    assert.match(badging.stdout, new RegExp(`launchable-activity: name='${KOTLIN_PACKAGE.replace(/\./g, '\\.')}\\.MainActivity'`))
  })

  await test('混合 Java+Kotlin：Kotlin 调 Java、Java 调 Kotlin 都能编译进 dex', async () => {
    if (!probe.ok) throw new SkipError('工具链不完整')
    const ensured = await ensureKotlinCompiler()
    if (ensured.downloaded === true) {
      // The compiler was just fetched by the previous case; this one only needs
      // the cache. If it somehow has to fetch again, the previous case covered it.
    }
    await fresh(mixedProjectDir)
    const packagePath = 'src/com/forge/mixedapp'
    await scaffold.createKotlin({
      dir: mixedProjectDir,
      packageName: 'com.forge.mixedapp',
      appName: '混合语言',
      minSdk: 24,
      targetSdk: 35,
    })
    await mkdir(path.join(mixedProjectDir, ...packagePath.split('/')), { recursive: true })
    // Kotlin object the Java side will call.
    await writeFile(path.join(mixedProjectDir, ...`${packagePath}/Greeter.kt`.split('/')), [
      'package com.forge.mixedapp',
      '',
      'object Greeter {',
      '    @JvmStatic',
      '    fun greet(): String = "hello from kotlin"',
      '}',
      '',
    ].join('\n'), 'utf8')
    // Java class that calls Kotlin (only the post-Kotlin javac pass can do this).
    await writeFile(path.join(mixedProjectDir, ...`${packagePath}/Helper.java`.split('/')), [
      'package com.forge.mixedapp;',
      '',
      'public final class Helper {',
      '    private Helper() {}',
      '    public static String label() {',
      '        return Greeter.greet() + " / java";',
      '    }',
      '}',
      '',
    ].join('\n'), 'utf8')
    // Kotlin class that calls the Java class back.
    await writeFile(path.join(mixedProjectDir, ...`${packagePath}/Bridge.kt`.split('/')), [
      'package com.forge.mixedapp',
      '',
      'object Bridge {',
      '    @JvmStatic',
      '    fun text(): String = Helper.label()',
      '}',
      '',
    ].join('\n'), 'utf8')
    // Make the activity use the bridge, so nothing is dead code.
    const activityPath = path.join(mixedProjectDir, ...`${packagePath}/MainActivity.kt`.split('/'))
    const activity = await readFile(activityPath, 'utf8')
    await writeFile(activityPath, activity.replace('val body = findViewById<TextView>(R.id.hello_body)', 'val body = findViewById<TextView>(R.id.hello_body)\n        body.text = Bridge.text()'), 'utf8')

    const result = await quick.build({
      projectDir: mixedProjectDir,
      minSdk: 24,
      targetSdk: 35,
      kotlinVersion: DEFAULT_KOTLIN_VERSION,
      timeoutMs: 600_000,
    })
    for (const stage of result.stages ?? []) {
      console.log(`      ${stage.name.padEnd(14)} ${String(stage.ms).padStart(6)}ms ${stage.ok ? 'ok' : 'FAIL'}`)
    }
    assert.equal(result.ok, true, `mixed build failed: ${result.message}`)
    const javacStage = (result.stages ?? []).find(stage => stage.name === 'javac')
    console.log(`      javac stage:\n        ${javacStage.output.split('\n').slice(0, 5).join('\n        ')}`)
    assert.match(javacStage.output, /javac：1 个 Java \+ 3 个 Kotlin/)
    const dex = classesDexOf(await readFile(result.apkPath))
    for (const className of ['Helper', 'Greeter', 'Bridge']) {
      assert.ok(
        dex.includes(Buffer.from(`Lcom/forge/mixedapp/${className};`)),
        `classes.dex must contain ${className}`,
      )
    }
    console.log(`      mixed APK ${formatBytes((await stat(result.apkPath)).size)}`)
  })

  await test('真机/模拟器：安装并启动 Kotlin APK', async () => {
    if (kotlinBuild?.ok !== true) throw new SkipError('前置的 Kotlin 构建没有成功')
    const adb = await findAdb()
    if (adb === '') throw new SkipError('找不到 adb')
    const serials = await listDevices(adb)
    if (serials.length === 0) throw new SkipError('adb devices 里没有已就绪的设备')
    const serial = serials[0]
    console.log(`\n# device: ${serial}`)
    await runProcess(adb, ['-s', serial, 'uninstall', KOTLIN_PACKAGE], { mustSucceed: false, timeoutMs: 60_000 })
    const install = await runProcess(adb, ['-s', serial, 'install', '-r', kotlinBuild.apkPath], {
      mustSucceed: false,
      timeoutMs: 180_000,
    })
    assert.match(install.stdout, /Success/i, `install failed: ${install.stdout}${install.stderr}`)
    const launch = await runProcess(adb, ['-s', serial, 'shell', 'am', 'start', '-W', '-n', `${KOTLIN_PACKAGE}/.MainActivity`], {
      mustSucceed: false,
      timeoutMs: 60_000,
    })
    assert.match(launch.stdout, /Status: ok/i, `launch failed: ${launch.stdout}${launch.stderr}`)
    // The activity must not crash: give it a moment, then look for our process.
    await new Promise(resolve => setTimeout(resolve, 2500))
    const pid = await runProcess(adb, ['-s', serial, 'shell', 'pidof', KOTLIN_PACKAGE], { mustSucceed: false, timeoutMs: 30_000 })
    assert.match(pid.stdout.trim(), /^\d+$/, `process ${KOTLIN_PACKAGE} is not running after launch (crash?): ${pid.stdout}`)
    // A screenshot is the positive evidence that the Kotlin-built screen rendered.
    const shot = path.join(WORK, 'kotlin-screen.png')
    const remote = '/sdcard/kotlin-test-screen.png'
    await runProcess(adb, ['-s', serial, 'shell', 'screencap', '-p', remote], { mustSucceed: false, timeoutMs: 60_000 })
    const pulled = await runProcess(adb, ['-s', serial, 'pull', remote, shot], { mustSucceed: false, timeoutMs: 60_000 })
    assert.equal(pulled.code, 0, pulled.stderr)
    const info = await stat(shot)
    console.log(`      screenshot: ${shot} (${formatBytes(info.size)})`)
    assert.ok(info.size > 10_000, 'screenshot looks empty')
  })
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

tasks.dispose()
await rm(WORK, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 }).catch(() => {})
console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed} (skipped ${skipped}): ${failures.join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases passed, ${skipped} skipped`)
process.exit(0)


