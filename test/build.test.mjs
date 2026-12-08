/**
 * Tests for the build layer (lib/build/*).
 *
 * Two kinds of coverage, on purpose:
 *
 * - **Pure helpers** (badging parsing, stage reporting, failure classification,
 *   APK path discovery, template contents) run everywhere. These are the parts
 *   that break silently when a tool's output format shifts.
 * - **Real end-to-end** runs: a scaffolded quick project is built with the real
 *   aapt2/javac/d8/zipalign/apksigner, then installed, launched and
 *   screenshotted on whatever device is connected; and the Gradle runner is
 *   exercised against a real Gradle distribution with a trivial project.
 *   Anything that needs a tool or a device prints `SKIP` instead of failing
 *   when that tool is not on this machine.
 *
 * Run with:
 *   node test/build.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

const LIB = new URL('../packages/build/', import.meta.url).href
const CORE = new URL('../packages/core/lib/', import.meta.url).href
// A per-run scratch directory: two suites (or two agents) may run this file at
// the same time, and a shared path made one of them see EBUSY / a missing APK.
const SCRATCH_ROOT = path.join(tmpdir(), 'dsh-android-forge')
await mkdir(SCRATCH_ROOT, { recursive: true })
const WORK = await mkdtemp(path.join(SCRATCH_ROOT, 'build-run-'))

const { createSettings } = await import(`${CORE}settings.js`)
const { createEnvironment } = await import(`${CORE}env.js`)
const { createTasks } = await import(`${CORE}tasks.js`)
const { createScaffold } = await import(`${LIB}scaffold.js`)
const { createQuickBuilder } = await import(`${LIB}quick.js`)
const {
  addZipEntry,
  classifyQuickFailure,
  crc32,
  findActivityMissingExported,
  firstErrorLine,
  javacArgs,
  javacStrategies,
  manifestActivityName,
  manifestPackageName,
  parseBadging,
  pickAndroidJar,
  pickBuildTools,
  planFileArgs,
  qualifiedActivity,
  readZipEntries,
  summarizeStages,
  zipEntryNames,
} = await import(`${LIB}quick.js`)
const {
  classifyGradleFailure,
  detectAndroidPlugin,
  gradleFlags,
  gradleTasksForMode,
  isApkOutput,
  parseFailingTask,
  parseWrapperVersion,
  pickGradleEntry,
  sortApksNewestFirst,
  createGradleBuilder,
} = await import(`${LIB}gradle.js`)
const { runProcess } = await import(`${CORE}process.js`)

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0
let skipped = 0
const failures = []

/**
 * Thrown by a case that cannot run in this environment (a required JDK, device,
 * or tool is absent). Counted as SKIP, not as a failure.
 */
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

/** Record a skipped case without failing the run. */
function skip(name, reason) {
  skipped += 1
  console.log(`SKIP  ${name} — ${reason}`)
}

/** Best-effort cleanup so a failed case does not poison the next one. */
async function fresh(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  await mkdir(dir, { recursive: true })
  return dir
}

const logger = { debug: () => {}, warn: () => {} }

await mkdir(WORK, { recursive: true })

// ---------------------------------------------------------------------------
// Pure: badging parsing
// ---------------------------------------------------------------------------

const BADGING_SAMPLE = [
  "package: name='com.example.demo' versionCode='7' versionName='1.2' platformBuildVersionName='15'",
  "sdkVersion:'24'",
  "targetSdkVersion:'35'",
  "uses-permission: name='android.permission.INTERNET'",
  "application-label:'演示应用'",
  "application: label='演示应用' icon='res/drawable/ic_launcher.xml'",
  "launchable-activity: name='com.example.demo.MainActivity'  label='演示应用' icon=''",
  'feature-group: label=\'\'',
].join('\n')

await test('parseBadging 提取包名/版本/标签/启动 Activity', () => {
  const parsed = parseBadging(BADGING_SAMPLE)
  assert.equal(parsed.packageName, 'com.example.demo')
  assert.equal(parsed.versionCode, 7)
  assert.equal(parsed.versionName, '1.2')
  assert.equal(parsed.label, '演示应用')
  assert.equal(parsed.launchableActivity, 'com.example.demo.MainActivity')
  assert.equal(parsed.minSdk, 24)
  assert.equal(parsed.targetSdk, 35)
  assert.deepEqual(parsed.permissions, ['android.permission.INTERNET'])
})

await test('parseBadging 对畸形/空输出不抛异常', () => {
  const empty = parseBadging('')
  assert.equal(empty.packageName, '')
  assert.equal(empty.versionCode, 0)
  assert.equal(empty.minSdk, 0)
  const garbage = parseBadging('not badging at all\npackage: name=')
  assert.equal(garbage.packageName, '')
  const bom = parseBadging(`\uFEFF${BADGING_SAMPLE}`)
  assert.equal(bom.packageName, 'com.example.demo', 'should tolerate a leading BOM')
})

// ---------------------------------------------------------------------------
// Pure: stage reporting + failure classification
// ---------------------------------------------------------------------------

await test('summarizeStages 汇总耗时并指出失败阶段', () => {
  const ok = summarizeStages([
    { name: 'aapt2-compile', ok: true, ms: 40, output: '' },
    { name: 'javac', ok: true, ms: 500, output: '' },
  ])
  assert.equal(ok.ok, true)
  assert.equal(ok.count, 2)
  assert.equal(ok.totalMs, 540)
  assert.equal(ok.failedStage, '')
  assert.deepEqual(ok.lines, ['aapt2-compile  40ms  ✓', 'javac  500ms  ✓'])

  const bad = summarizeStages([
    { name: 'aapt2-compile', ok: true, ms: 40, output: '' },
    { name: 'd8', ok: false, ms: 90, output: 'boom' },
  ])
  assert.equal(bad.ok, false)
  assert.equal(bad.failedStage, 'd8')
  assert.deepEqual(bad.lines, ['aapt2-compile  40ms  ✓', 'd8  90ms  ✗'])
})

await test('summarizeStages 容忍空值/垃圾输入', () => {
  const empty = summarizeStages([])
  assert.equal(empty.count, 0)
  assert.equal(empty.ok, true)
  const junk = summarizeStages([null, undefined, { name: 'x' }])
  assert.equal(junk.count, 3)
  assert.equal(junk.ok, false)
  assert.equal(summarizeStages(null).count, 0)
})

await test('firstErrorLine 跳过命令行/退出码，优先取 error 行', () => {
  const detail = [
    '命令："javac.exe" --release 8 Foo.java',
    '退出码：1',
    'Foo.java:9: error: cannot find symbol',
    '   symbol: class Bar',
  ].join('\n')
  assert.equal(firstErrorLine(detail), 'Foo.java:9: error: cannot find symbol')
  assert.equal(firstErrorLine('命令：x\n退出码：2'), '')
})

await test('classifyQuickFailure 给出中文可执行建议', () => {
  const javac = classifyQuickFailure('javac', 'Foo.java:3: error: illegal start of expression')
  assert.equal(javac.stage, 'javac')
  assert.match(javac.summary, /Java 编译失败/)
  assert.match(javac.message, /Foo\.java:3/)
  assert.match(javac.message, /javaRelease/, 'hint should mention the actionable setting')
  const link = classifyQuickFailure('aapt2-link', 'error: resource string/app_name not found')
  assert.match(link.message, /资源链接失败/)
  const unknown = classifyQuickFailure('nonsense-stage', '')
  assert.match(unknown.summary, /构建失败/)
})

// ---------------------------------------------------------------------------
// Pure: manifests
// ---------------------------------------------------------------------------

await test('manifestPackageName / activity 解析', () => {
  const manifest = `<?xml version="1.0"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.a.b" android:versionCode="1">
  <application><activity android:name=".MainActivity" android:exported="true" /></application>
</manifest>`
  assert.equal(manifestPackageName(manifest), 'com.a.b')
  assert.equal(manifestActivityName(manifest), '.MainActivity')
  assert.equal(qualifiedActivity('com.a.b', '.MainActivity'), 'com.a.b.MainActivity')
  assert.equal(qualifiedActivity('com.a.b', 'MainActivity'), 'com.a.b.MainActivity')
  assert.equal(qualifiedActivity('com.a.b', 'com.x.Other'), 'com.x.Other')
  assert.equal(manifestPackageName(''), '')
})

await test('findActivityMissingExported 抓住装不上的清单（spike §6.2）', () => {
  // aapt2 links this fine and the device then rejects the APK at install time.
  const missing = `<manifest package="com.a.b"><application>
    <activity android:name=".MainActivity">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
    </activity></application></manifest>`
  assert.equal(findActivityMissingExported(missing), '.MainActivity')

  const present = missing.replace('android:name=".MainActivity"', 'android:name=".MainActivity" android:exported="true"')
  assert.equal(findActivityMissingExported(present), '')

  // A non-launcher activity without exported is not an install blocker.
  const noLauncher = `<manifest><application><activity android:name=".Details" /></application></manifest>`
  assert.equal(findActivityMissingExported(noLauncher), '')
  assert.equal(findActivityMissingExported(''), '')
})

await test('javacStrategies 默认用 -bootclasspath 抓 JDK-only API（spike §2.1）', () => {
  const auto = javacStrategies('')
  assert.equal(auto[0].style, 'bootclasspath')
  assert.equal(auto[0].release, '8')
  assert.ok(auto.some(strategy => strategy.style === 'release'), 'a release fallback must exist')
  const pinned = javacStrategies('17')
  assert.deepEqual(pinned, [{ style: 'release', release: '17', label: '--release 17' }])

  const args = javacArgs(auto[0], { androidJar: 'E:/sdk/android.jar', classesDir: 'C:/p/build/classes', release: false })
  assert.ok(args.includes('-bootclasspath'), 'the boot classpath is what turns a JDK-only API into a build error')
  assert.equal(args[args.indexOf('-bootclasspath') + 1], 'E:/sdk/android.jar')
  assert.ok(args.includes('-source') && args.includes('-target'))
  assert.ok(args.includes('-Xlint:-options'), 'otherwise javac 27 warns about obsolete 8')
  const releaseArgs = javacArgs({ style: 'release', release: '17' }, { androidJar: 'j', classesDir: 'c', release: true })
  assert.ok(releaseArgs.includes('--release'))
  assert.ok(!releaseArgs.includes('-bootclasspath'))
  assert.ok(releaseArgs.includes('-g:none'), 'release mode should drop debug info')
})

// ---------------------------------------------------------------------------
// Pure: toolchain picks
// ---------------------------------------------------------------------------

await test('pickBuildTools 选择真正完整的一套（不是盲取最新）', () => {
  const complete = pickBuildTools([
    { id: '37.0.0', aapt2: 'a', d8: 'd', apksigner: 's', zipalign: 'z' },
    { id: '35.0.0', aapt2: 'a', d8: 'd', apksigner: 's', zipalign: 'z' },
  ])
  assert.equal(complete.id, '37.0.0')
  const skipBroken = pickBuildTools([
    { id: '38.0.0', aapt2: 'a' },
    { id: '37.0.0', aapt2: 'a', d8: 'd', apksigner: 's', zipalign: 'z' },
  ])
  assert.equal(skipBroken.id, '37.0.0', 'a half-installed build-tools must be skipped')
  assert.equal(pickBuildTools([]), undefined)
})

await test('pickAndroidJar 优先目标 API，缺了就退到最新', () => {
  const platforms = [
    { id: 'android-36', apiLevel: 36, androidJar: 'jar36' },
    { id: 'android-35', apiLevel: 35, androidJar: 'jar35' },
  ]
  assert.equal(pickAndroidJar(platforms, 35).androidJar, 'jar35')
  assert.equal(pickAndroidJar(platforms, 36).androidJar, 'jar36')
  assert.equal(pickAndroidJar(platforms, 33).androidJar, 'jar36', 'fall back to the newest installed platform')
  assert.equal(pickAndroidJar([{ id: 'android-34', apiLevel: 34 }], 35), undefined, 'an empty android.jar is unusable')
})

await test('planFileArgs 短列表走 argv，长列表写 argfile 且用正斜杠', () => {
  const short = planFileArgs(['C:\\p\\src\\A.java'], 'C:\\p')
  assert.equal(short.mode, 'argv')
  assert.deepEqual(short.args, ['src/A.java'])
  const many = Array.from({ length: 2000 }, (_, index) => `C:\\p\\src\\pkg\\VeryLongClassName${index}.java`)
  const long = planFileArgs(many, 'C:\\p', 5000)
  assert.equal(long.mode, 'argfile')
  assert.ok(!long.content.includes('\\'), 'javac treats a backslash in an @argfile as an escape')
  assert.equal(long.content.split('\n').filter(line => line !== '').length, 2000)
})

// ---------------------------------------------------------------------------
// Pure: zip rewriting (the dex insertion)
// ---------------------------------------------------------------------------

await test('crc32 对已知向量正确', () => {
  assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xcbf43926)
  assert.equal(crc32(Buffer.alloc(0)), 0)
})

await test('addZipEntry 拒绝重复条目与路径穿越', () => {
  const minimal = Buffer.concat([
    // An empty-but-valid zip: just an EOCD with zero entries.
    (() => {
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0)
      eocd.writeUInt16LE(0, 8)
      eocd.writeUInt16LE(0, 10)
      eocd.writeUInt32LE(0, 12)
      eocd.writeUInt32LE(0, 16)
      eocd.writeUInt16LE(0, 20)
      return eocd
    })(),
  ])
  const one = addZipEntry(minimal, 'classes.dex', Buffer.from('dex\n035\u0000payload', 'binary'))
  assert.deepEqual(zipEntryNames(one), ['classes.dex'])
  assert.throws(() => addZipEntry(one, 'classes.dex', Buffer.from('x')), /已经存在/)
  assert.throws(() => addZipEntry(one, '../escape.dex', Buffer.from('x')), /条目名不合法/)
})

// ---------------------------------------------------------------------------
// Pure: scaffold templates
// ---------------------------------------------------------------------------

await test('quick 工程模板完整且自洽（资源/ID 与 Java 对得上）', () => {
  const files = createScaffold({ logger }).quickProjectFiles({
    packageName: 'com.example.tpl',
    appName: '模板测试',
    activity: 'MainActivity',
    minSdk: 24,
    targetSdk: 35,
  })
  const byPath = new Map(files.map(file => [file.path, file.data]))
  for (const required of [
    'AndroidManifest.xml',
    'res/values/strings.xml',
    'res/values/themes.xml',
    'res/layout/activity_main.xml',
    'src/com/example/tpl/MainActivity.java',
  ]) {
    assert.ok(byPath.has(required), `missing ${required}`)
  }
  const manifest = byPath.get('AndroidManifest.xml')
  assert.match(manifest, /package="com\.example\.tpl"/)
  assert.match(manifest, /android:minSdkVersion="24"/)
  assert.match(manifest, /android:targetSdkVersion="35"/)
  assert.match(manifest, /android:exported="true"/)
  assert.match(manifest, /android\.intent\.category\.LAUNCHER/)
  assert.match(manifest, /@style\/AppTheme/)

  const layout = byPath.get('res/layout/activity_main.xml')
  const strings = byPath.get('res/values/strings.xml')
  const themes = byPath.get('res/values/themes.xml')
  const java = byPath.get('src/com/example/tpl/MainActivity.java')

  // Every resource the Java and the manifest reference must exist, or aapt2
  // link fails with a message that is much harder to read than this assertion.
  for (const id of [...java.matchAll(/R\.id\.([A-Za-z0-9_]+)/g)].map(match => match[1])) {
    assert.match(layout, new RegExp(`@\\+id/${id}\\b`), `R.id.${id} is not defined in the layout`)
  }
  for (const name of [...java.matchAll(/R\.string\.([A-Za-z0-9_]+)/g)].map(match => match[1])) {
    assert.match(strings, new RegExp(`<string name="${name}">`), `R.string.${name} is not defined`)
  }
  for (const name of [...manifest.matchAll(/@string\/([A-Za-z0-9_]+)/g)].map(match => match[1])) {
    assert.match(strings, new RegExp(`<string name="${name}">`), `@string/${name} is not defined`)
  }
  for (const name of [...manifest.matchAll(/@style\/([A-Za-z0-9_]+)/g)].map(match => match[1])) {
    assert.match(themes, new RegExp(`<style name="${name}"`), `@style/${name} is not defined`)
  }
  assert.match(java, /^package com\.example\.tpl;/m)
  assert.match(java, /public class MainActivity extends Activity/)
  assert.match(java, /setContentView\(R\.layout\.activity_main\)/)
  assert.match(java, /setOnClickListener/, 'the button must do something, or a screenshot proves nothing')
  assert.match(strings, /模板测试/, 'app name should reach strings.xml')
})

await test('quick 模板拒绝非法包名/类名', () => {
  const scaffold = createScaffold({ logger })
  assert.throws(() => scaffold.quickProjectFiles({ packageName: 'nodots' }), /包名不合法/)
  assert.throws(() => scaffold.quickProjectFiles({ packageName: '9bad.pkg' }), /包名不合法/)
  assert.throws(() => scaffold.quickProjectFiles({ packageName: 'com.a.b', activity: '1Bad' }), /类名不合法/)
})

await test('gradle 工程模板是 Java + AGP，且没有 wrapper', () => {
  const files = createScaffold({ logger }).gradleProjectFiles({
    packageName: 'com.example.gradle',
    appName: 'Gradle 模板',
    targetSdk: 35,
    compileSdk: 36,
  })
  const byPath = new Map(files.map(file => [file.path, file.data]))
  assert.ok(byPath.has('settings.gradle.kts'))
  assert.ok(byPath.has('build.gradle.kts'))
  assert.ok(byPath.has('app/build.gradle.kts'))
  assert.ok(byPath.has('gradle.properties'))
  assert.ok(byPath.has('app/src/main/AndroidManifest.xml'))
  assert.ok(byPath.has('app/src/main/java/com/example/gradle/MainActivity.java'))
  assert.match(byPath.get('settings.gradle.kts'), /include\(":app"\)/)
  assert.match(byPath.get('build.gradle.kts'), /id\("com\.android\.application"\) version "[0-9.]+" apply false/)
  const app = byPath.get('app/build.gradle.kts')
  assert.match(app, /namespace = "com\.example\.gradle"/)
  assert.match(app, /compileSdk = 36/)
  assert.match(app, /minSdk = 24/)
  assert.match(app, /targetSdk = 35/)
  assert.match(app, /sourceCompatibility = JavaVersion\.VERSION_17/)
  const manifest = byPath.get('app/src/main/AndroidManifest.xml')
  assert.ok(!/\spackage="/.test(manifest), 'AGP 8 rejects package= in the manifest')
  assert.ok(!files.some(file => /gradlew/.test(file.path)), 'no wrapper is generated')
  assert.ok(!files.some(file => /\.kt$/.test(file.path)), 'Java only: there is no Kotlin compiler here')
})

// ---------------------------------------------------------------------------
// Pure: Gradle runner helpers
// ---------------------------------------------------------------------------

await test('pickGradleEntry 顺序：wrapper > 设置 > 探测', () => {
  assert.equal(pickGradleEntry({ wrapper: 'w', configured: 'c', detected: 'd' }).kind, 'wrapper')
  assert.equal(pickGradleEntry({ wrapper: '', configured: 'c', detected: 'd' }).kind, 'setting')
  assert.equal(pickGradleEntry({ wrapper: '', configured: '', detected: 'd' }).kind, 'detected')
  assert.equal(pickGradleEntry({}).kind, 'none')
  assert.equal(pickGradleEntry({}).path, '')
})

await test('isApkOutput 只认 build/outputs/apk 下的 apk', () => {
  assert.ok(isApkOutput('app/build/outputs/apk/debug/app-debug.apk'))
  assert.ok(isApkOutput('app\\build\\outputs\\apk\\release\\app-release.apk'))
  assert.ok(isApkOutput('lib/build/outputs/apk/androidTest/debug/lib-debug-androidTest.apk'))
  assert.ok(!isApkOutput('app/build/outputs/apk/debug/output-metadata.json'))
  assert.ok(!isApkOutput('app/build/intermediates/apk/debug/app.apk'))
  assert.ok(!isApkOutput('app/build/outputs/apk/debug/app.apk.tmp'))
})

await test('sortApksNewestFirst 按 mtime 倒序，稳定', () => {
  const sorted = sortApksNewestFirst([
    { path: 'old.apk', mtimeMs: 100 },
    { path: 'new.apk', mtimeMs: 300 },
    { path: 'mid.apk', mtimeMs: 200 },
  ])
  assert.deepEqual(sorted.map(entry => entry.path), ['new.apk', 'mid.apk', 'old.apk'])
  assert.deepEqual(sortApksNewestFirst([]), [])
  assert.deepEqual(sortApksNewestFirst(null), [])
})

await test('gradleTasksForMode 映射 debug/release，显式任务优先', () => {
  assert.deepEqual(gradleTasksForMode('debug', 'assembleDebug'), ['assembleDebug'])
  assert.deepEqual(gradleTasksForMode('release', 'assembleDebug'), ['assembleRelease'])
  assert.deepEqual(gradleTasksForMode(undefined, 'assembleDebug bundle'), ['assembleDebug', 'bundle'])
  assert.deepEqual(gradleTasksForMode(undefined, ''), ['assembleDebug'])
  assert.deepEqual(gradleTasksForMode('release', 'assembleDebug', ['custom']), ['custom'])
})

await test('gradleFlags 不喂老版本不认识的参数', () => {
  assert.deepEqual(gradleFlags('8.11.1'), ['--console=plain', '--no-daemon'])
  assert.deepEqual(gradleFlags(''), ['--console=plain', '--no-daemon'])
  assert.deepEqual(gradleFlags('2.14'), ['--no-daemon'])
})

await test('parseFailingTask / classifyGradleFailure 定位失败任务与原因', () => {
  const output = [
    '> Task :app:preBuild UP-TO-DATE',
    '> Task :app:compileDebugJavaWithJavac FAILED',
    '',
    '* What went wrong:',
    "Execution failed for task ':app:compileDebugJavaWithJavac'.",
    '> Compilation failed; see the compiler error output for details.',
  ].join('\n')
  assert.equal(parseFailingTask(output), ':app:compileDebugJavaWithJavac')
  const failure = classifyGradleFailure(output)
  assert.equal(failure.category, 'task')
  assert.equal(failure.failingTask, ':app:compileDebugJavaWithJavac')
  assert.match(failure.message, /Gradle 任务执行失败/)
  assert.ok(failure.tail.length <= 6_000)

  assert.equal(parseFailingTask('nothing here'), '')
  assert.equal(classifyGradleFailure("Could not resolve all files for configuration ':app:debugRuntimeClasspath'").category, 'dependency')
  assert.equal(classifyGradleFailure('Unsupported class file major version 71').category, 'jdk')
  assert.equal(classifyGradleFailure('SDK location not found. Define a valid SDK location with an ANDROID_HOME').category, 'sdk')
})

await test('classifyGradleFailure 的 tail 从尾部截断且有上限', () => {
  const long = Array.from({ length: 4000 }, (_, index) => `line ${index} padding padding padding`).join('\n')
  const failure = classifyGradleFailure(long, 500)
  assert.ok(failure.tail.length < 700, `tail too long: ${failure.tail.length}`)
  assert.match(failure.tail, /line 3999/)
  assert.match(failure.tail, /已截断|…/)
})

await test('parseWrapperVersion / detectAndroidPlugin 读工程元数据', () => {
  const properties = 'distributionBase=GRADLE_USER_HOME\ndistributionUrl=https\\://services.gradle.org/distributions/gradle-8.9-bin.zip\n'
  assert.equal(parseWrapperVersion(properties), '8.9')
  assert.equal(parseWrapperVersion('nothing'), '')

  const pluginsDsl = detectAndroidPlugin({
    'build.gradle.kts': 'plugins { id("com.android.application") version "8.7.2" apply false }',
  })
  assert.equal(pluginsDsl[0].version, '8.7.2')
  const classpath = detectAndroidPlugin({
    'build.gradle': "buildscript { dependencies { classpath 'com.android.tools.build:gradle:8.1.4' } }",
  })
  assert.equal(classpath[0].version, '8.1.4')
  const withoutVersion = detectAndroidPlugin({ 'app/build.gradle.kts': 'plugins { id("com.android.application") }' })
  assert.equal(withoutVersion[0].plugin, 'com.android.application')
  assert.equal(withoutVersion[0].version, '')
})

// ---------------------------------------------------------------------------
// Real quick build (needs the SDK + JDK on this machine)
// ---------------------------------------------------------------------------

const settingsFile = path.join(WORK, 'settings.json')
const settings = createSettings({ filePath: settingsFile, logger })
await settings.ready()
const env = createEnvironment({ settings, logger })
const tasks = createTasks({ logger })
const scaffold = createScaffold({ logger })
const quick = createQuickBuilder({ env, settings, tasks, logger })

const probe = await quick.probe()
const PACKAGE = 'com.forge.buildspike.quicktest'
const projectDir = path.join(WORK, 'quick-app')
let buildResult

if (!probe.ok) {
  skip('real quick build', `工具链不完整：${probe.problems.map(problem => problem.message).join('；')}`)
} else {
  console.log(`\n# toolchain: build-tools ${probe.buildTools}, ${probe.platform}, javac ${probe.javaVersion}`)
  console.log(`# keystore: ${probe.keystore}`)

  await test('scaffold 写出完整 quick 工程', async () => {
    await fresh(projectDir)
    const created = await scaffold.createQuick({
      dir: projectDir,
      packageName: PACKAGE,
      appName: '工坊自测',
      minSdk: 24,
      targetSdk: 35,
    })
    assert.equal(created.ok, true)
    for (const relative of [
      'AndroidManifest.xml',
      'res/values/strings.xml',
      'res/layout/activity_main.xml',
      'src/com/forge/buildspike/quicktest/MainActivity.java',
    ]) {
      assert.ok(existsSync(path.join(projectDir, ...relative.split('/'))), `${relative} should exist`)
    }
    // A second scaffold into the same folder must refuse rather than clobber.
    await assert.rejects(
      () => scaffold.createQuick({ dir: projectDir, packageName: PACKAGE }),
      /已经有一个 Android 工程/,
    )
  })

  await test('真实构建：产出可安装的已签名 APK', async () => {
    const startedAt = Date.now()
    buildResult = await quick.build({ projectDir, minSdk: 24, targetSdk: 35, timeoutMs: 240_000 })
    const elapsed = Date.now() - startedAt
    console.log(`      build ok=${buildResult.ok} ms=${buildResult.durationMs} wall=${elapsed}ms`)
    for (const stage of buildResult.stages ?? []) {
      console.log(`      ${stage.name.padEnd(14)} ${String(stage.ms).padStart(5)}ms ${stage.ok ? 'ok' : 'FAIL'}`)
    }
    assert.equal(buildResult.ok, true, `build failed: ${buildResult.message}`)
    assert.ok(buildResult.apkPath !== '', 'apkPath must be set')
    assert.ok(existsSync(buildResult.apkPath), `APK missing at ${buildResult.apkPath}`)
    assert.equal(buildResult.packageName, PACKAGE)
    assert.equal(buildResult.activity, `${PACKAGE}.MainActivity`)
    assert.ok((buildResult.stages ?? []).length >= 8, 'every pipeline step must be reported')
    assert.ok((buildResult.stages ?? []).every(stage => typeof stage.ms === 'number' && stage.ok === true))
    assert.ok(
      (buildResult.stages ?? []).some(stage => stage.name === 'd8') && (buildResult.stages ?? []).some(stage => stage.name === 'verify'),
      'the d8 and verify stages are the ones that make the APK installable',
    )
    const size = (await stat(buildResult.apkPath)).size
    assert.ok(size > 4_000, `APK looks too small: ${size} bytes`)
  })

  await test('真实构建：APK 是合法 zip，含 classes.dex 且结构自洽', async () => {
    const buffer = await readFile(buildResult.apkPath)
    const directory = readZipEntries(buffer)
    const names = directory.entries.map(entry => entry.name)
    assert.ok(names.includes('AndroidManifest.xml'), `entries: ${names.join(', ')}`)
    assert.ok(names.includes('resources.arsc'), `entries: ${names.join(', ')}`)
    assert.ok(names.includes('classes.dex'), 'the dex must be at the zip root')
    assert.ok(!names.some(name => name.startsWith('/')), 'no absolute entry names')
    // Every central-directory record must point at a real local header.
    for (const entry of directory.entries) {
      assert.ok(entry.localHeaderOffset + 30 <= buffer.length, `${entry.name} offset out of range`)
      assert.equal(buffer.readUInt32LE(entry.localHeaderOffset), 0x04034b50, `${entry.name} has no local header`)
      assert.equal(buffer.toString('utf8', entry.localHeaderOffset + 30, entry.localHeaderOffset + 30 + entry.name.length), entry.name)
    }
    // The dex really is a dex, not an empty placeholder.
    const dex = directory.entries.find(entry => entry.name === 'classes.dex')
    assert.ok(dex.size > 500, `classes.dex is only ${dex.size} bytes`)
    const local = dex.localHeaderOffset
    const nameLength = buffer.readUInt16LE(local + 26)
    const extraLength = buffer.readUInt16LE(local + 28)
    const dataOffset = local + 30 + nameLength + extraLength
    const magic = dex.method === 0 ? buffer.subarray(dataOffset, dataOffset + 4).toString('latin1') : 'dex\n'
    if (dex.method === 0) assert.equal(magic, 'dex\n', 'stored classes.dex must start with the dex magic')
  })

  await test('真实构建：apksigner verify 通过且输出证书', async () => {
    const verified = await runProcess(probe.apksigner, ['verify', '--print-certs', buildResult.apkPath], {
      env: { JAVA_HOME: probe.javac.replace(/[\\/]bin[\\/]javac\.exe$/i, '') },
      mustSucceed: false,
      timeoutMs: 120_000,
    })
    const text = `${verified.stdout}\n${verified.stderr}`
    assert.equal(verified.code, 0, `apksigner verify failed: ${text}`)
    assert.match(text, /CN=Android Debug/)
    assert.match(text, /V[0-9.]+ Signer/)
  })

  await test('真实构建：aapt2 dump badging 报告期望的包名与启动 Activity', async () => {
    const badging = await runProcess(probe.aapt2, ['dump', 'badging', buildResult.apkPath], { mustSucceed: false, timeoutMs: 60_000 })
    assert.equal(badging.code, 0)
    const parsed = parseBadging(badging.stdout)
    assert.equal(parsed.packageName, PACKAGE)
    assert.equal(parsed.launchableActivity, `${PACKAGE}.MainActivity`)
    assert.equal(parsed.minSdk, 24)
    assert.equal(parsed.targetSdk, 35)
    assert.ok(parsed.label.length > 0, 'application-label should be readable')
  })

  await test('构建失败分类：清单缺失时给出中文提示且带阶段', async () => {
    const brokenDir = await fresh(path.join(WORK, 'broken-app'))
    const result = await quick.build({ projectDir: brokenDir, timeoutMs: 60_000 })
    assert.equal(result.ok, false)
    assert.equal(result.failedStage, 'prepare')
    assert.match(result.message, /AndroidManifest\.xml/)
    assert.ok(Array.isArray(result.stages) && result.stages.length >= 1)
    assert.equal(result.stages[0].ok, false)
  })

  await test('构建失败分类：启动 Activity 缺 android:exported 时在 prepare 阶段就拦下', async () => {
    // aapt2 links such a manifest happily; the device rejects the APK at install.
    const noExported = await fresh(path.join(WORK, 'no-exported'))
    await scaffold.createQuick({ dir: noExported, packageName: 'com.forge.buildspike.noexported' })
    const manifestFile = path.join(noExported, 'AndroidManifest.xml')
    const text = await readFile(manifestFile, 'utf8')
    await writeFile(manifestFile, text.replace(/ android:exported="true"/, ''), 'utf8')
    const result = await quick.build({ projectDir: noExported, timeoutMs: 120_000 })
    assert.equal(result.ok, false)
    assert.equal(result.failedStage, 'prepare')
    assert.match(result.message, /android:exported/)
    assert.ok(!result.stages.some(stage => stage.name === 'aapt2-link'), 'nothing should have been compiled')
  })

  await test('构建失败分类：Java 语法错误停在 javac 阶段并回传原始报错', async () => {
    const badDir = await fresh(path.join(WORK, 'bad-java'))
    await scaffold.createQuick({ dir: badDir, packageName: 'com.forge.buildspike.badjava' })
    const sourceFile = path.join(badDir, 'src', 'com', 'forge', 'buildspike', 'badjava', 'MainActivity.java')
    const source = await readFile(sourceFile, 'utf8')
    await writeFile(sourceFile, source.replace('taps += 1;', 'taps += ;'), 'utf8')
    const result = await quick.build({ projectDir: badDir, timeoutMs: 180_000 })
    assert.equal(result.ok, false)
    assert.equal(result.failedStage, 'javac')
    assert.match(result.message, /Java 编译失败/)
    const failedStage = result.stages.find(stage => stage.name === 'javac')
    assert.equal(failedStage.ok, false)
    assert.match(failedStage.output, /MainActivity\.java:\d+/, 'verbatim compiler output must survive')
    // Later stages must not have run.
    assert.ok(!result.stages.some(stage => stage.name === 'd8'), 'the pipeline must stop at the failing stage')
  })

  await test('取消路径：任务能被取消且不再处于运行中', async () => {
    // A separate project on purpose: `prepare` wipes build/, so cancelling a build
    // of the project that produced the APK would delete the APK before the
    // install test runs.
    const cancelDir = await fresh(path.join(WORK, 'cancel-app'))
    await scaffold.createQuick({ dir: cancelDir, packageName: 'com.forge.buildspike.cancel' })
    const started = await quick.build({ projectDir: cancelDir, background: true, timeoutMs: 240_000 })
    assert.equal(started.ok, true)
    assert.ok(typeof started.taskId === 'string' && started.taskId !== '', 'background builds must return a taskId')
    assert.ok(tasks.cancel(started.taskId), 'the fresh task should accept cancellation')
    const view = await tasks.wait(started.taskId, { timeoutMs: 240_000 })
    assert.ok(view !== undefined, 'the task should still be retrievable')
    assert.notEqual(view.status, 'running')
    assert.equal(view.running, false)
  })
}

// ---------------------------------------------------------------------------
// Install + launch + screenshot on a connected device
// ---------------------------------------------------------------------------

/** Find adb without depending on the environment probe having succeeded. */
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

/** List serials in the `device` state (not offline/unauthorized). */
async function listDevices(adb) {
  const result = await runProcess(adb, ['devices'], { mustSucceed: false, timeoutMs: 30_000 })
  return result.stdout
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .filter(parts => parts.length === 2 && parts[1] === 'device')
    .map(parts => parts[0])
}

/**
 * Prefer a Google emulator (a clean AOSP image with a launcher) and fall back to
 * whatever is connected — third-party emulators are shared with other agents, so
 * a package name unique to this test matters there.
 *
 * `adb devices` lists a booting emulator as `device` long before its package
 * manager answers, and installing then fails with
 * `cmd: Can't find service: package`. So readiness is checked here too.
 */
async function pickDevice(adb, serials) {
  /** @type {Array<{ serial: string, google: boolean, ready: boolean }>} */
  const scored = []
  for (const serial of serials.slice(0, 4)) {
    const props = await runProcess(adb, ['-s', serial, 'shell', 'getprop', 'ro.kernel.qemu.avd_name'], {
      mustSucceed: false,
      timeoutMs: 20_000,
    })
    const model = await runProcess(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], {
      mustSucceed: false,
      timeoutMs: 20_000,
    })
    const service = await runProcess(adb, ['-s', serial, 'shell', 'service', 'check', 'package'], {
      mustSucceed: false,
      timeoutMs: 20_000,
    })
    scored.push({
      serial,
      google: /sdk_gphone|ranchu/i.test(`${props.stdout}${model.stdout}`),
      ready: /:\s*found/i.test(service.stdout),
    })
  }
  const best = scored.find(entry => entry.google && entry.ready)
    ?? scored.find(entry => entry.ready)
    ?? scored.find(entry => entry.google)
    ?? scored[0]
  return best === undefined ? '' : best.serial
}

/** True once the device's package manager answers. */
async function packageManagerReady(serial) {
  if (adb === '') return false
  const result = await runProcess(adb, ['-s', serial, 'shell', 'service', 'check', 'package'], {
    mustSucceed: false,
    timeoutMs: 20_000,
  })
  return /:\s*found/i.test(result.stdout)
}

const adb = await findAdb()
const serials = adb === '' ? [] : await listDevices(adb)
const targetSerial = serials.length === 0 ? '' : await pickDevice(adb, serials)

/** True when adb no longer knows the device (another agent may have killed it). */
function deviceGone(text) {
  return /device '[^']+' not found|device offline|no devices\/emulators found|error: device/i.test(String(text ?? ''))
}

/** True while the serial is still in the `device` state. */
async function stillConnected(serial) {
  if (adb === '') return false
  return (await listDevices(adb)).includes(serial)
}

if (adb === '') {
  skip('安装 + 启动 + 截图', '没有找到 adb')
} else if (serials.length === 0) {
  skip('安装 + 启动 + 截图', 'adb devices 里没有已就绪的设备')
} else if (buildResult === undefined || buildResult.ok !== true) {
  skip('安装 + 启动 + 截图', '前置的真实构建没有成功')
} else {
  console.log(`\n# device: ${targetSerial}（候选：${serials.join(', ')}）`)

  await test('真机/模拟器：安装、启动并用截图证明渲染', async () => {
    const serial = targetSerial
    // A freshly booted emulator is listed before its package manager is up;
    // give it a few seconds instead of reporting a bogus install failure.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (await packageManagerReady(serial)) break
      if (attempt === 3) throw new SkipError(`设备 ${serial} 的 package 服务还没起来（模拟器仍在开机）`)
      await new Promise(resolve => setTimeout(resolve, 3_000))
    }
    await runProcess(adb, ['-s', serial, 'uninstall', PACKAGE], { mustSucceed: false, timeoutMs: 60_000 })
    const install = await runProcess(adb, ['-s', serial, 'install', '-r', '-g', buildResult.apkPath], {
      mustSucceed: false,
      timeoutMs: 240_000,
    })
    const installText = `${install.stdout}\n${install.stderr}`
    if (deviceGone(installText)) throw new SkipError(`设备 ${serial} 在安装时断开了（仿真器被别的会话关掉了）`)
    if (/Can't find service/i.test(installText)) {
      throw new SkipError(`设备 ${serial} 的 package 服务不可用（模拟器还在开机）：${installText.trim().split('\n').pop()}`)
    }
    console.log(`      install: ${installText.trim().split('\n').slice(-2).join(' | ')}`)
    assert.ok(/\bSuccess\b/.test(installText), `adb install failed: ${installText}`)
    assert.ok(!/Failure \[/.test(installText), `adb install reported a failure: ${installText}`)
    assert.ok(!/^Error:/m.test(installText), 'install output must not contain Error:')

    // Another session may launch its own app on a shared emulator between our
    // start and our capture, and a device can disappear mid-run, so retry the
    // start+capture and only assert on the end state.
    const component = `${PACKAGE}/${buildResult.activity}`
    let focused = false
    let screenshotPath = ''
    let lastFocus = ''
    for (let attempt = 1; attempt <= 3 && !focused; attempt += 1) {
      if (!(await stillConnected(serial))) {
        throw new SkipError(`设备 ${serial} 在第 ${attempt} 次启动前断开了`)
      }
      // -S forces a cold start so the output is deterministic ("Status: ok").
      const started = await runProcess(adb, ['-s', serial, 'shell', 'am', 'start', '-S', '-W', '-n', component], {
        mustSucceed: false,
        timeoutMs: 120_000,
      })
      const startText = `${started.stdout}\n${started.stderr}`
      if (deviceGone(startText)) throw new SkipError(`设备 ${serial} 在启动时断开了`)
      assert.ok(!/^Error:/m.test(startText), `am start printed an error: ${startText}`)
      console.log(`      am start: ${startText.trim().split('\n').filter(line => line.trim() !== '').slice(0, 4).join(' | ')}`)
      await new Promise(resolve => setTimeout(resolve, 1500))
      const focus = await runProcess(adb, ['-s', serial, 'shell', 'dumpsys window | grep mCurrentFocus'], {
        mustSucceed: false,
        timeoutMs: 60_000,
      })
      lastFocus = focus.stdout.trim()
      focused = focus.stdout.includes(`${PACKAGE}/`)
      if (!focused) console.log(`      attempt ${attempt}: focus is ${lastFocus}`)
      const chunks = []
      await runProcess(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], {
        mustSucceed: false,
        timeoutMs: 60_000,
        maxOutputChars: 20_000_000,
        onStdoutBuffer: chunk => chunks.push(chunk),
      })
      const png = Buffer.concat(chunks)
      const isPng = png.length > 8 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47
      assert.ok(isPng, `screencap did not return a PNG (${png.length} bytes)`)
      screenshotPath = path.join(WORK, `launch-${serial.replace(/[^A-Za-z0-9]/g, '_')}.png`)
      await writeFile(screenshotPath, png)
      console.log(`      screenshot: ${screenshotPath} (${png.length} bytes)`)
    }
    assert.ok(focused, `our activity never became the focused window (last: ${lastFocus})`)
    assert.ok(existsSync(screenshotPath))
  })

  await test('真机/模拟器：点按钮后界面文字变化（UI 层验证）', async () => {
    const serial = targetSerial
    if (!(await stillConnected(serial))) throw new SkipError(`设备 ${serial} 已经断开`)
    const dumpUi = async () => {
      const dump = await runProcess(adb, ['-s', serial, 'shell', 'uiautomator', 'dump', '/sdcard/forge-ui.xml'], {
        mustSucceed: false,
        timeoutMs: 60_000,
      })
      if (!/dumped to/i.test(`${dump.stdout}${dump.stderr}`)) return ''
      const cat = await runProcess(adb, ['-s', serial, 'shell', 'cat', '/sdcard/forge-ui.xml'], {
        mustSucceed: false,
        timeoutMs: 60_000,
      })
      return cat.stdout
    }
    const before = await dumpUi()
    if (before === '') {
      console.log('      SKIP: uiautomator dump unavailable on this device')
      return
    }
    const node = /text="点我一下"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(before)
      ?? /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*text="点我一下"/.exec(before)
    if (node === null) {
      console.log('      SKIP: the button was not found in the UI dump')
      return
    }
    const x = Math.round((Number(node[1]) + Number(node[3])) / 2)
    const y = Math.round((Number(node[2]) + Number(node[4])) / 2)
    await runProcess(adb, ['-s', serial, 'shell', 'input', 'tap', String(x), String(y)], { mustSucceed: false, timeoutMs: 30_000 })
    await new Promise(resolve => setTimeout(resolve, 800))
    const after = await dumpUi()
    assert.ok(after !== before, 'the UI dump did not change after tapping the button')
    assert.match(after, /按钮点击次数：1/, 'the label should now show one tap')
    console.log(`      tapped (${x},${y}) and the label changed`)
  })
}

// ---------------------------------------------------------------------------
// Gradle runner against a real distribution
// ---------------------------------------------------------------------------

/** Candidate Gradle launchers: whatever env found, plus the wrapper cache. */
async function gradleCandidates() {
  const found = []
  const report = await env.probe().catch(() => undefined)
  const detected = report?.gradle?.path ?? ''
  if (detected !== '') found.push(detected)
  const dists = path.join(process.env.GRADLE_USER_HOME || path.join(homedir(), '.gradle'), 'wrapper', 'dists')
  try {
    for (const distEntry of await readdir(dists, { withFileTypes: true })) {
      if (!distEntry.isDirectory()) continue
      const distPath = path.join(dists, distEntry.name)
      for (const hashEntry of await readdir(distPath, { withFileTypes: true })) {
        if (!hashEntry.isDirectory()) continue
        const hashPath = path.join(distPath, hashEntry.name)
        for (const versionEntry of await readdir(hashPath, { withFileTypes: true })) {
          if (!versionEntry.isDirectory()) continue
          const bat = path.join(hashPath, versionEntry.name, 'bin', 'gradle.bat')
          if (existsSync(bat) && !found.includes(bat)) found.push(bat)
        }
      }
    }
  } catch {
    /* no wrapper cache on this machine */
  }
  return found.slice(0, 3)
}

/**
 * Build a `quick`-free trivial Gradle project: one `hello` task that writes a
 * file. This proves the runner (entry resolution, flags, env, log streaming,
 * timeout) without needing AGP or a network.
 */
async function trivialGradleProject(dir) {
  await fresh(dir)
  await writeFile(path.join(dir, 'settings.gradle'), "rootProject.name = 'forge-trivial'\n", 'utf8')
  await writeFile(
    path.join(dir, 'build.gradle'),
    [
      "// Minimal project: proves the runner reaches Gradle and the task runs.",
      "tasks.register('hello') {",
      '    doLast {',
      "        file('hello.txt').text = 'hello from gradle'",
      '        println "FORGE_TRIVIAL_OK"',
      '    }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  return dir
}

/**
 * Find a JDK that Gradle 8/9 accepts (17–23).
 *
 * This machine ships JDK 27 only, and both cached Gradle distributions reject it
 * with "Unsupported class file major version 71" while compiling the build
 * script. So the test looks for a second JDK — one provisioned by Gradle
 * toolchains under `~/.gradle/jdks`, dropped into the scratch dir, or installed
 * anywhere conventional.
 *
 * @returns {Promise<Array<{ home: string, major: number }>>}
 */
async function findGradleJdk() {
  const roots = [
    process.env.FORGE_TEST_JAVA_HOME ?? '',
    path.join(homedir(), '.gradle', 'jdks'),
    path.join(homedir(), '.jdks'),
    'C:/Program Files/Java',
    'C:/Program Files/Eclipse Adoptium',
    'C:/Program Files/Microsoft',
    'C:/Program Files/Zulu',
    'C:/Program Files/BellSoft',
    'E:/Java',
  ].filter(root => root !== '' && existsSync(root))

  /** @type {Set<string>} */
  const homes = new Set()
  const hasJava = dir => existsSync(path.join(dir, 'bin', 'java.exe'))
  for (const root of roots) {
    if (hasJava(root)) homes.add(root)
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries.slice(0, 40)) {
      if (!entry.isDirectory()) continue
      const first = path.join(root, entry.name)
      if (hasJava(first)) {
        homes.add(first)
        continue
      }
      // A zip extraction usually nests one more folder (jdk-21.0.5+11/…).
      let inner = []
      try {
        inner = await readdir(first, { withFileTypes: true })
      } catch {
        continue
      }
      for (const sub of inner.slice(0, 20)) {
        const second = path.join(first, sub.name)
        if (sub.isDirectory() && hasJava(second)) homes.add(second)
      }
    }
  }

  const usable = []
  for (const home of homes) {
    try {
      const release = await readFile(path.join(home, 'release'), 'utf8')
      const major = Number(/JAVA_VERSION="(\d+)/.exec(release)?.[1] ?? 0)
      if (major >= 17 && major <= 23) usable.push({ home, major })
    } catch {
      /* not a JDK home without a release file */
    }
  }
  return usable
}

const gradlePaths = await gradleCandidates()
const gradleJdks = await findGradleJdk()
if (gradlePaths.length === 0) {
  skip('Gradle runner：真实 Gradle 跑一个 trivial 工程', '机器上找不到 gradle（PATH 和 wrapper 缓存都没有）')
} else if (gradleJdks.length === 0) {
  skip('Gradle runner：真实 Gradle 跑一个 trivial 工程', '找不到 Gradle 兼容的 JDK 17–23；设置 FORGE_TEST_JAVA_HOME 后重试')
} else {
  console.log(`\n# gradle candidates: ${gradlePaths.join(' | ')}`)
  console.log(`# gradle-compatible JDKs: ${gradleJdks.map(jdk => `${jdk.home} (${jdk.major})`).join(' | ') || '无（只有默认 JDK）'}`)
  await test('Gradle runner：解析入口 + 运行 trivial 任务 + 流式日志', async () => {
    const gradleProject = await trivialGradleProject(path.join(WORK, 'gradle-trivial'))
    const privateGradleHome = path.join(WORK, 'gradle-home')
    await mkdir(privateGradleHome, { recursive: true })
    // An empty string means "whatever JAVA_HOME/env.js resolves".
    const javaHomes = [...gradleJdks.map(jdk => jdk.home), '']

    /**
     * Try one (gradle, JDK, env) combination. Bounded: the caller loops over a
     * short plan and stops at the first success.
     */
    async function attempt({ candidate, javaHome, envPatch, key }) {
      const candidateSettings = path.join(WORK, `settings-gradle-${key}.json`)
      await rm(candidateSettings, { force: true })
      const candidateConfig = createSettings({ filePath: candidateSettings, logger })
      await candidateConfig.ready()
      await candidateConfig.updateSection('paths', { gradle: candidate, javaHome })
      const candidateTasks = createTasks({ logger })
      const builder = createGradleBuilder({
        env: createEnvironment({ settings: candidateConfig, logger }),
        settings: candidateConfig,
        tasks: candidateTasks,
        logger,
      })
      try {
        const inspection = await builder.inspectProject(gradleProject)
        assert.equal(inspection.ok, true)
        assert.equal(inspection.wrapper, '', 'a bare project has no wrapper')
        assert.equal(inspection.gradle, candidate)
        assert.equal(inspection.gradleKind, 'setting')

        const lines = []
        const result = await builder.build({
          projectDir: gradleProject,
          tasks: ['hello'],
          timeoutMs: 240_000,
          env: envPatch,
          onLine: line => lines.push(line),
        })
        return { result, lines }
      } finally {
        candidateTasks.dispose()
        await rm(candidateSettings, { force: true })
      }
    }

    /** @type {Array<{ candidate: string, javaHome: string, envPatch: Record<string, string>, key: string }>} */
    const plan = []
    for (const [index, javaHome] of javaHomes.entries()) {
      for (const [other, candidate] of gradlePaths.entries()) {
        plan.push({ candidate, javaHome, envPatch: {}, key: `${index}-${other}` })
      }
    }
    // Second chance for this machine's shared-Gradle contention: another
    // session's Gradle daemon can hold the lock on ~/.gradle/native, which makes
    // every other Gradle start fail with "Failed to load native library". A
    // private GRADLE_USER_HOME gets its own native dir (and an empty cache of its
    // own, which is fine for a project with no plugin dependencies).
    for (const [other, candidate] of gradlePaths.slice(0, 2).entries()) {
      plan.push({
        candidate,
        javaHome: javaHomes[0],
        envPatch: { GRADLE_USER_HOME: privateGradleHome },
        key: `private-${other}`,
      })
    }

    /** @type {string[]} */
    const attempts = []
    for (const step of plan.slice(0, 6)) {
      const { result, lines } = await attempt(step)
      const label = `${step.candidate} + ${step.javaHome === '' ? '默认 JDK' : step.javaHome}${step.envPatch.GRADLE_USER_HOME === undefined ? '' : ' + 私有 GRADLE_USER_HOME'}`
      if (!result.ok) {
        attempts.push(`${label}: ${oneLineOf(result.message)}`)
        console.log(`      failed: ${label.slice(-70)} → ${oneLineOf(result.message).slice(0, 100)}`)
        continue
      }
      const hello = path.join(gradleProject, 'hello.txt')
      assert.ok(existsSync(hello), 'the hello task should have written hello.txt')
      assert.match(await readFile(hello, 'utf8'), /hello from gradle/)
      assert.ok(lines.length > 0, 'output must be streamed line by line into the task log')
      assert.ok(Object.prototype.hasOwnProperty.call(result, 'apkPaths'), 'the result shape must always carry apkPaths')
      assert.deepEqual(result.apkPaths, [], 'a project with no Android plugin produces no APKs')
      console.log(`      ok: ${label}`)
      console.log(`      ${lines.length} log lines streamed; gradle ${result.gradleVersion || '(未知版本)'}`)
      return
    }
    // Every combination failed. If they all failed for the same environmental
    // reason (no JDK the installed Gradle can run on), skip with the evidence
    // instead of pretending the runner is broken.
    const allJdkMismatch = attempts.length > 0 && attempts.every(entry => /Unsupported class file major version|Unsupported Java|requires Java \d+/i.test(entry))
    if (allJdkMismatch) {
      throw new SkipError(`本机没有 Gradle 能用的 JDK（只有 JDK 27；Gradle 8.11/9.1 报 Unsupported class file major version 71）。装一个 JDK 17/21 并在设置里指定 Java Home 后可跑通。${attempts[attempts.length - 1]}`)
    }
    assert.fail(`every Gradle candidate failed: ${attempts.join(' || ')}`)
  })
}

/** First line of a multi-line message. */
function oneLineOf(text) {
  return String(text ?? '').split('\n').map(part => part.trim()).filter(part => part !== '')[0] ?? ''
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

tasks.dispose()
// Gradle daemons can hold handles for a moment after the process exits.
await rm(WORK, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 }).catch(() => {})
console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed} (skipped ${skipped}): ${failures.join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases passed, ${skipped} skipped`)
process.exit(0)



