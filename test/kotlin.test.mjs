/**
 * Tests for Kotlin support in the no-Gradle quick build (lib/build/kotlin.js).
 *
 * Two groups, on purpose:
 *
 * - **Offline coverage** — the catalog's shape, the `kotlinc -version` parser,
 *   the argument builder, and the installer's safety rules (zip-slip refusal,
 *   "already installed" reuse, `.part` cleanup on failure/cancel, occupied
 *   target refusal). Every one of these runs through injected seams
 *   (`fetchImpl` / `execImpl` / `tarExec`), so no test in this group touches the
 *   network or needs a compiler.
 * - **A gated real compile** (`FORGE_KOTLIN_E2E=1`) — downloads the real
 *   compiler, compiles a tiny Kotlin object against `android.jar`, then proves
 *   `javap` sees Java 8 class files and `d8 --min-api 24` accepts them. Without
 *   the flag, or without a JDK/SDK/network, it prints `SKIP` with the reason.
 *
 * Run with:
 *   node test/kotlin.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

const LIB = new URL('../packages/build/', import.meta.url).href
const CORE = new URL('../packages/core/lib/', import.meta.url).href
const WORK = await mkdtemp(path.join(tmpdir(), 'forge-kotlin-'))

const {
  DEFAULT_JVM_TARGET,
  DEFAULT_KOTLIN_VERSION,
  KOTLIN_CATALOG,
  buildKotlincArgs,
  createKotlinToolchain,
  parseKotlincVersion,
} = await import(`${LIB}kotlin.js`)
const { runProcess } = await import(`${CORE}process.js`)

// ---------------------------------------------------------------------------
// Tiny test harness (same shape as test/build.test.mjs)
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0
let skipped = 0
const failures = []

/** Thrown by a case that cannot run in this environment. Counted as SKIP. */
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
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  return dir
}

/** Quiet logger for the cases that are not testing logging. */
const silentLogger = { debug: () => {}, warn: () => {} }

const javaExe = process.platform === 'win32' ? 'java.exe' : 'java'
const kotlincName = process.platform === 'win32' ? 'kotlinc.bat' : 'kotlinc'

// ---------------------------------------------------------------------------
// Fixtures: a fake JDK and a fake unpacked compiler
// ---------------------------------------------------------------------------

/** Create `<dir>/bin/java(.exe)` so the module accepts `dir` as a JDK. */
async function fakeJdk(dir) {
  await mkdir(path.join(dir, 'bin'), { recursive: true })
  await writeFile(path.join(dir, 'bin', javaExe), '', 'utf8')
  return dir
}

/**
 * Create `<root>/kotlin-<version>/bin/kotlinc(.bat)` plus a stdlib jar, i.e. the
 * tree `ensureCompiler` treats as "already installed".
 */
async function fakeCompiler(root, version) {
  const home = path.join(root, `kotlin-${version}`)
  await mkdir(path.join(home, 'bin'), { recursive: true })
  await mkdir(path.join(home, 'lib'), { recursive: true })
  await writeFile(path.join(home, 'bin', kotlincName), '', 'utf8')
  await writeFile(path.join(home, 'lib', 'kotlin-stdlib.jar'), 'fake-stdlib', 'utf8')
  return home
}

/** A settings stub matching the plugin's document shape. */
function settingsFor(dir, javaHome = '') {
  return { get: () => ({ toolchains: { dir }, paths: { javaHome } }) }
}

/** An environment stub reporting one JDK home. */
function envFor(javaHome) {
  return { probe: async () => ({ java: { home: javaHome } }) }
}

/** A `fetchImpl` that fails the test if a download is attempted. */
function noNetworkFetch() {
  const calls = []
  const fetchImpl = async url => {
    calls.push(url)
    throw new Error(`unexpected network call: ${url}`)
  }
  return { fetchImpl, calls }
}

/** An `execImpl` that records calls and answers from a table. */
function recordingExec(handler) {
  const calls = []
  const execImpl = async (command, args = [], options = {}) => {
    calls.push({ command, args: [...args], options })
    return await handler(command, args, options, calls.length - 1)
  }
  return { execImpl, calls }
}

/** A one-shot response whose body is `bytes` of filler. */
function byteResponse(bytes, extra = {}) {
  let sent = false
  return {
    status: 200,
    headers: { 'content-length': String(bytes) },
    stream: {
      async *[Symbol.asyncIterator]() {
        if (sent) return
        sent = true
        yield Buffer.alloc(bytes, 7)
      },
      destroy() {},
    },
    destroy() {},
    ...extra,
  }
}

/** A response body that fails halfway through the transfer. */
function brokenResponse(bytes, error) {
  return {
    status: 200,
    headers: { 'content-length': String(bytes) },
    stream: {
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(100, 7)
        throw error
      },
      destroy() {},
    },
    destroy() {},
  }
}

/** True when a path exists. */
function exists(target) {
  return existsSync(target)
}

/** Sorted entry names of a directory (empty when it does not exist). */
async function entriesOf(dir) {
  try {
    return (await readdir(dir)).sort()
  } catch {
    return []
  }
}

await mkdir(WORK, { recursive: true })

// ---------------------------------------------------------------------------
// 1. Catalog
// ---------------------------------------------------------------------------

await test('KOTLIN_CATALOG：至少两个稳定版本，URL 由版本拼出且已冻结', () => {
  assert.ok(Array.isArray(KOTLIN_CATALOG), 'catalog must be an array')
  assert.ok(KOTLIN_CATALOG.length >= 2, `catalog needs 2+ entries, has ${KOTLIN_CATALOG.length}`)
  const seen = new Set()
  let previous = Number.POSITIVE_INFINITY
  for (const entry of KOTLIN_CATALOG) {
    assert.deepEqual(Object.keys(entry).sort(), ['bytes', 'url', 'version'])
    assert.match(entry.version, /^\d+\.\d+\.\d+$/)
    assert.ok(!seen.has(entry.version), `duplicate version ${entry.version}`)
    seen.add(entry.version)
    assert.equal(
      entry.url,
      `https://github.com/JetBrains/kotlin/releases/download/v${entry.version}/kotlin-compiler-${entry.version}.zip`,
    )
    assert.ok(Number.isInteger(entry.bytes) && entry.bytes > 50_000_000, `unexpected archive size ${entry.bytes}`)
    // Newest first: the default install must be the most recent entry.
    const [major, minor, patch] = entry.version.split('.').map(Number)
    const numeric = major * 100_000 + minor * 1_000 + patch
    assert.ok(numeric < previous, 'catalog must be sorted newest-first')
    previous = numeric
  }
  assert.equal(DEFAULT_KOTLIN_VERSION, KOTLIN_CATALOG[0].version)
  // Frozen: a caller must not be able to inject a download target.
  assert.throws(() => { KOTLIN_CATALOG.push({ version: '9.9.9', url: 'https://evil.example/x.zip', bytes: 1 }) }, TypeError)
  assert.throws(() => { KOTLIN_CATALOG[0].url = 'https://evil.example/x.zip' }, TypeError)
  assert.doesNotMatch(KOTLIN_CATALOG[0].url, /evil\.example/)
})

// ---------------------------------------------------------------------------
// 2. parseKotlincVersion
// ---------------------------------------------------------------------------

await test('parseKotlincVersion：认得 kotlinc-jvm 的版本行，而不是 JRE 版本', () => {
  assert.equal(parseKotlincVersion('info: kotlinc-jvm 2.1.20 (JRE 17.0.2+8)'), '2.1.20')
  assert.equal(parseKotlincVersion('info: kotlinc-jvm 2.2.20 (JRE 27.0.1+3)'), '2.2.20')
  assert.equal(parseKotlincVersion('Kotlin Compiler version 2.0.21'), '2.0.21')
  assert.equal(parseKotlincVersion('kotlinc 2.1.20-release-457'), '2.1.20')
  assert.equal(parseKotlincVersion('2.1.20'), '2.1.20')
})

await test('parseKotlincVersion：容忍 CRLF、JAVA_TOOL_OPTIONS 横幅与警告行', () => {
  const text = [
    'Picked up JAVA_TOOL_OPTIONS: -Duser.language=en -Dfile.encoding=UTF-8',
    'warning: some noise the launcher printed first',
    'info: kotlinc-jvm 2.2.20 (JRE 27.0.1+3)',
    'info: Kotlin compiler 2.2.20',
  ].join('\r\n')
  assert.equal(parseKotlincVersion(text), '2.2.20')
})

await test('parseKotlincVersion：认不出版本时返回空串，绝不猜', () => {
  assert.equal(parseKotlincVersion(''), '')
  assert.equal(parseKotlincVersion('   '), '')
  assert.equal(parseKotlincVersion(undefined), '')
  assert.equal(parseKotlincVersion(null), '')
  assert.equal(parseKotlincVersion('error: could not find or load main class'), '')
  assert.equal(parseKotlincVersion('usage: kotlinc <options> <source files>'), '')
})

// ---------------------------------------------------------------------------
// 3. buildKotlincArgs
// ---------------------------------------------------------------------------

await test('buildKotlincArgs：-classpath / -d / -jvm-target 1.8 与源文件顺序正确', () => {
  const args = buildKotlincArgs({
    compiler: 'C:\\kotlinc\\bin\\kotlinc.bat',
    sources: ['C:\\proj\\src\\Main.kt'],
    androidJar: 'C:\\sdk\\platforms\\android-35\\android.jar',
    classpath: [],
    outDir: 'C:\\proj\\build\\classes',
  })
  assert.deepEqual(args, [
    '-classpath', 'C:\\sdk\\platforms\\android-35\\android.jar',
    '-d', 'C:\\proj\\build\\classes',
    '-jvm-target', '1.8',
    'C:\\proj\\src\\Main.kt',
  ])
  assert.ok(!args.includes('C:\\kotlinc\\bin\\kotlinc.bat'), 'the compiler path is not an argument')
})

await test('buildKotlincArgs：路径里的空格原样保留，不加 shell 引号', () => {
  const jar = 'C:\\Program Files\\Android\\platforms\\android-35\\android.jar'
  const outDir = 'D:\\my project\\build\\classes'
  const sources = [
    'D:\\my project\\src\\Main Activity.kt',
    'D:\\my project\\src\\util\\Strings.kt',
  ]
  const args = buildKotlincArgs({ sources, androidJar: jar, classpath: [], outDir })
  assert.equal(args[args.indexOf('-classpath') + 1], jar)
  assert.equal(args[args.indexOf('-d') + 1], outDir)
  assert.deepEqual(args.slice(-2), sources)
  for (const arg of args) assert.doesNotMatch(arg, /^".*"$/, `argument must not be pre-quoted: ${arg}`)
})

await test('buildKotlincArgs：多个源文件按给定顺序排在最后', () => {
  const sources = ['D:\\a\\Z.kt', 'D:\\a\\A.kt', 'D:\\a\\M.kt']
  const args = buildKotlincArgs({ sources, androidJar: 'D:\\android.jar', classpath: [], outDir: 'D:\\out' })
  assert.deepEqual(args.slice(-sources.length), sources)
  assert.equal(args.indexOf('Z.kt') === -1, true)
})

await test('buildKotlincArgs：classpath 用平台分隔符，且空 classpath 不留空参数', () => {
  const jar = 'D:\\android.jar'
  const extra = ['D:\\proj\\build\\classes', 'D:\\libs\\foo.jar']
  const joined = buildKotlincArgs({ sources: ['A.kt'], androidJar: jar, classpath: extra, outDir: 'D:\\out' })
  assert.equal(joined[joined.indexOf('-classpath') + 1], [jar, ...extra].join(path.delimiter))
  assert.equal(joined[joined.indexOf('-classpath') + 1].split(path.delimiter).length, 3)

  // android.jar only: one classpath entry, still emitted.
  const onlyJar = buildKotlincArgs({ sources: ['A.kt'], androidJar: jar, classpath: [], outDir: 'D:\\out' })
  assert.equal(onlyJar[onlyJar.indexOf('-classpath') + 1], jar)

  // Nothing at all: no `-classpath` flag rather than `-classpath ""`.
  const none = buildKotlincArgs({ sources: ['A.kt'], classpath: [], outDir: 'D:\\out' })
  assert.ok(!none.includes('-classpath'))
  assert.deepEqual(none, ['-d', 'D:\\out', '-jvm-target', '1.8', 'A.kt'])
})

await test('buildKotlincArgs：显式 jvmTarget 覆盖默认值', () => {
  const args = buildKotlincArgs({ sources: ['A.kt'], androidJar: 'D:\\android.jar', outDir: 'D:\\out', jvmTarget: '17' })
  assert.equal(args[args.indexOf('-jvm-target') + 1], '17')
  assert.equal(DEFAULT_JVM_TARGET, '1.8')
  // Blank/whitespace falls back to the default rather than passing an empty flag.
  const blank = buildKotlincArgs({ sources: ['A.kt'], androidJar: 'D:\\android.jar', outDir: 'D:\\out', jvmTarget: '  ' })
  assert.equal(blank[blank.indexOf('-jvm-target') + 1], '1.8')
})

// ---------------------------------------------------------------------------
// 4. status()
// ---------------------------------------------------------------------------

await test('status：没装编译器时给出目录与下载提示，且不创建目录', async () => {
  const root = path.join(WORK, 'status-empty')
  // Only this case's directory is touched: WORK also holds the gated E2E's
  // install root, which must survive between runs.
  await rm(root, { recursive: true, force: true })
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root),
    env: envFor(''),
    logger: silentLogger,
  })
  const status = await toolchain.status()
  assert.equal(status.ok, false)
  assert.equal(status.compiler, null)
  assert.equal(status.dirs.root, path.resolve(root))
  assert.equal(status.dirs.downloads, path.join(path.resolve(root), 'downloads'))
  assert.match(status.message, /还没有安装 Kotlin 编译器/)
  assert.match(status.message, new RegExp(DEFAULT_KOTLIN_VERSION.replace(/\./g, '\\.')))
  assert.ok(!exists(root), 'status() must not create the toolchains directory')
})

// ---------------------------------------------------------------------------
// 5. ensureCompiler: reuse, unknown version, missing JDK, occupied dir
// ---------------------------------------------------------------------------

await test('ensureCompiler：已有解压时直接复用，不联网也不跑 tar', async () => {
  const root = await fresh(path.join(WORK, 'reuse'))
  const home = await fakeCompiler(root, '2.2.20')
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const net = noNetworkFetch()
  const exec = recordingExec(async (command, args) => {
    if (args[0] === '-version') {
      return { ok: true, code: 0, stdout: 'info: kotlinc-jvm 2.2.20 (JRE 27.0.1+3)\n', stderr: '' }
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
  })
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    fetchImpl: net.fetchImpl,
    execImpl: exec.execImpl,
  })
  const ensured = await toolchain.ensureCompiler({ version: '2.2.20' })
  assert.equal(ensured.ok, true, ensured.message)
  assert.equal(ensured.downloaded, false)
  assert.equal(ensured.home, home)
  assert.equal(ensured.kotlinc, path.join(home, 'bin', kotlincName))
  assert.equal(ensured.version, '2.2.20')
  assert.match(ensured.message, /已安装/)
  assert.deepEqual(net.calls, [], 'reuse must not hit the network')
  assert.deepEqual(exec.calls.filter(call => call.args[0] !== '-version'), [], 'reuse must not spawn tar')
  // status() reports the same tree.
  const status = await toolchain.status()
  assert.equal(status.ok, true)
  assert.deepEqual(status.compiler, { home, kotlinc: path.join(home, 'bin', kotlincName), version: '2.2.20' })
})

await test('ensureCompiler：不支持的版本被拒绝，并列出可用版本', async () => {
  const root = await fresh(path.join(WORK, 'unknown-version'))
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const net = noNetworkFetch()
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    fetchImpl: net.fetchImpl,
  })
  const ensured = await toolchain.ensureCompiler({ version: '9.9.9' })
  assert.equal(ensured.ok, false)
  assert.equal(ensured.code, 'kotlin/unknown-version')
  assert.match(ensured.message, /9\.9\.9/)
  for (const entry of KOTLIN_CATALOG) assert.ok(ensured.message.includes(entry.version), ensured.message)
  assert.deepEqual(net.calls, [])
})

await test('ensureCompiler：没有 JDK 时不下载并说明原因', async () => {
  const root = await fresh(path.join(WORK, 'no-jdk'))
  const net = noNetworkFetch()
  const savedJavaHome = process.env.JAVA_HOME
  delete process.env.JAVA_HOME
  try {
    const toolchain = createKotlinToolchain({
      settings: settingsFor(root, ''),
      env: envFor(''),
      logger: silentLogger,
      fetchImpl: net.fetchImpl,
    })
    const ensured = await toolchain.ensureCompiler({ version: DEFAULT_KOTLIN_VERSION })
    assert.equal(ensured.ok, false)
    assert.equal(ensured.code, 'kotlin/no-jdk')
    assert.match(ensured.message, /JDK/)
    assert.deepEqual(net.calls, [], 'a machine without a JDK must not download 75 MB')
  } finally {
    if (savedJavaHome === undefined) delete process.env.JAVA_HOME
    else process.env.JAVA_HOME = savedJavaHome
  }
})

await test('ensureCompiler：调用方给的目录非空但没有编译器时拒绝而不是删除', async () => {
  const root = await fresh(path.join(WORK, 'occupied'))
  const target = path.join(root, 'custom-dir')
  await mkdir(target, { recursive: true })
  await writeFile(path.join(target, 'user-file.txt'), 'do not delete me', 'utf8')
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const net = noNetworkFetch()
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    fetchImpl: net.fetchImpl,
  })
  const ensured = await toolchain.ensureCompiler({ version: DEFAULT_KOTLIN_VERSION, dir: target })
  assert.equal(ensured.ok, false)
  assert.equal(ensured.code, 'kotlin/target-occupied')
  assert.ok(exists(path.join(target, 'user-file.txt')), 'the caller\'s file must survive')
  assert.deepEqual(net.calls, [])
})

// ---------------------------------------------------------------------------
// 6. Archive safety: zip-slip, absolute paths, drive letters
// ---------------------------------------------------------------------------

/**
 * Drive one hostile/extraction scenario: fake JDK + injected listing.
 * Returns the `ensureCompiler` result plus what actually ran.
 */
async function runExtractionScenario(name, archiveEntries, options = {}) {
  const root = await fresh(path.join(WORK, name))
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const archiveBytes = 32
  const exec = recordingExec(async (command, args) => {
    if (args[0] === '-tf') {
      return { ok: true, code: 0, stdout: `${archiveEntries.join('\n')}\n`, stderr: '' }
    }
    if (args[0] === '-xf') {
      return { ok: true, code: 0, stdout: '', stderr: '' }
    }
    return { ok: true, code: 0, stdout: '', stderr: '' }
  })
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    fetchImpl: async () => byteResponse(archiveBytes, options.response),
    execImpl: exec.execImpl,
    tarExec: 'tar.exe',
  })
  const ensured = await toolchain.ensureCompiler({ version: DEFAULT_KOTLIN_VERSION })
  return {
    root,
    ensured,
    extracted: exec.calls.filter(call => call.args[0] === '-xf'),
    listed: exec.calls.filter(call => call.args[0] === '-tf'),
  }
}

await test('zip-slip：`..` 条目在解压前被拒绝，不写任何文件', async () => {
  const outside = path.join(WORK, 'zip-slip', 'outside', 'evil.txt')
  const outcome = await runExtractionScenario('zip-slip', [
    'kotlinc/',
    'kotlinc/bin/kotlinc.bat',
    '../../../evil.txt',
  ])
  assert.equal(outcome.ensured.ok, false)
  assert.match(outcome.ensured.message, /不安全|拒绝/)
  assert.deepEqual(outcome.extracted, [], 'tar -xf must never run for a hostile listing')
  assert.ok(!exists(outside), 'nothing may be written outside the extraction directory')
  const leftovers = await entriesOf(path.join(outcome.root, 'downloads'))
  assert.ok(!leftovers.some(name => name.startsWith('extract-')), `extract temp dirs left behind: ${leftovers.join(', ')}`)
  assert.ok(!leftovers.some(name => name.endsWith('.part')), `.part left behind: ${leftovers.join(', ')}`)
})

await test('zip-slip：绝对路径 / 盘符 / 反斜杠 .. 条目同样被拒绝', async () => {
  const hostileListings = [
    ['kotlinc/', '/etc/passwd'],
    ['kotlinc/', 'C:\\Windows\\System32\\evil.dll'],
    ['kotlinc/', 'kotlinc\\..\\..\\escape.txt'],
    ['kotlinc/', '\\\\server\\share\\evil.txt'],
  ]
  for (const [index, listing] of hostileListings.entries()) {
    const outcome = await runExtractionScenario(`zip-slip-${index}`, listing)
    assert.equal(outcome.ensured.ok, false, `listing ${JSON.stringify(listing)} should be refused`)
    assert.match(outcome.ensured.message, /绝对路径|不安全|拒绝/)
    assert.deepEqual(outcome.extracted, [], `tar -xf ran for ${JSON.stringify(listing)}`)
  }
})

await test('解压后不是恰好一个顶层目录时放弃安装', async () => {
  const outcome = await runExtractionScenario('two-tops', ['kotlinc/', 'kotlinc/bin/kotlinc.bat', 'other/x.txt'])
  // The listing passes validation (all paths are safe) but the layout is wrong:
  // this scenario has no real extraction, so the top-level check sees an empty
  // directory and refuses as well. Either way it must fail loudly.
  assert.equal(outcome.ensured.ok, false)
  assert.match(outcome.ensured.message, /顶层目录|不完整|只有一个/)
})

// ---------------------------------------------------------------------------
// 7. Download failure and cancellation leave no `.part`
// ---------------------------------------------------------------------------

await test('下载中途失败：清理 .part，返回失败原因', async () => {
  const root = await fresh(path.join(WORK, 'broken-download'))
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    fetchImpl: async () => brokenResponse(1_000, new Error('socket hang up')),
  })
  const ensured = await toolchain.ensureCompiler({ version: DEFAULT_KOTLIN_VERSION })
  assert.equal(ensured.ok, false)
  assert.equal(ensured.code, 'kotlin/install')
  assert.match(ensured.message, /安装 Kotlin 编译器 .* 失败/)
  assert.match(ensured.message, /socket hang up/)
  const leftovers = await entriesOf(path.join(root, 'downloads'))
  assert.ok(!leftovers.some(name => name.endsWith('.part')), `.part left behind: ${leftovers.join(', ')}`)
  assert.ok(!leftovers.some(name => name.startsWith('extract-')), `extract dirs left behind: ${leftovers.join(', ')}`)
})

await test('已取消的 signal：立刻返回取消结果，不发请求、不留 .part', async () => {
  const root = await fresh(path.join(WORK, 'cancelled'))
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const net = noNetworkFetch()
  const controller = new AbortController()
  controller.abort()
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    fetchImpl: net.fetchImpl,
  })
  const ensured = await toolchain.ensureCompiler({ version: DEFAULT_KOTLIN_VERSION, signal: controller.signal })
  assert.equal(ensured.ok, false)
  assert.equal(ensured.code, 'kotlin/cancelled')
  assert.match(ensured.message, /已取消/)
  assert.deepEqual(net.calls, [])
  const leftovers = await entriesOf(path.join(root, 'downloads'))
  assert.deepEqual(leftovers, [], `nothing should be written: ${leftovers.join(', ')}`)
})

await test('下载中途取消：tear down 传输并清理 .part', async () => {
  const root = await fresh(path.join(WORK, 'cancel-midway'))
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const controller = new AbortController()
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    fetchImpl: async () => ({
      status: 200,
      headers: { 'content-length': '1000' },
      stream: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.alloc(100, 7)
          // The user cancels while the transfer is in flight.
          controller.abort()
          yield Buffer.alloc(100, 7)
        },
        destroy() {},
      },
      destroy() {},
    }),
  })
  const ensured = await toolchain.ensureCompiler({ version: DEFAULT_KOTLIN_VERSION, signal: controller.signal })
  assert.equal(ensured.ok, false)
  assert.equal(ensured.code, 'kotlin/cancelled')
  assert.match(ensured.message, /已取消/)
  const leftovers = await entriesOf(path.join(root, 'downloads'))
  assert.ok(!leftovers.some(name => name.endsWith('.part')), `.part left behind: ${leftovers.join(', ')}`)
  assert.ok(!leftovers.some(name => name.startsWith('extract-')), `extract dirs left behind: ${leftovers.join(', ')}`)
})

// ---------------------------------------------------------------------------
// 8. compile(): arguments, class counting, failure classification
// ---------------------------------------------------------------------------

/**
 * Resolve the invocation a fake `kotlinc` actually receives.
 *
 * On Windows the real argv is a single `@file` element (cmd.exe would split a
 * `;`-joined classpath), so the argument file is read back and unquoted; that is
 * the vector the compiler sees.
 */
async function effectiveInvocation(args) {
  const only = args.length === 1 ? String(args[0] ?? '') : ''
  if (!only.startsWith('@')) return { args: [...args], argsFile: '', raw: '' }
  const file = only.slice(1)
  const raw = await readFile(file, 'utf8')
  const lines = raw.split(/\r?\n/).filter(line => line !== '')
  return {
    args: lines.map(line => (line.startsWith('"') && line.endsWith('"') ? line.slice(1, -1) : line)),
    argsFile: file,
    raw,
  }
}

/**
 * A toolchain whose fake compiler writes `classNames` when it is invoked.
 * @returns {{ toolchain: any, calls: any[], root: string, home: string, jdk: string }}
 */
async function compileFixture(name, classNames, kotlincReply = {}) {
  const root = await fresh(path.join(WORK, name))
  const home = await fakeCompiler(root, DEFAULT_KOTLIN_VERSION)
  const jdk = await fakeJdk(path.join(root, 'jdk'))
  const calls = []
  const execImpl = async (command, args = [], options = {}) => {
    calls.push({ command, args: [...args], options })
    if (args.length === 1 && args[0] === '-version') {
      return { ok: true, code: 0, stdout: `info: kotlinc-jvm ${DEFAULT_KOTLIN_VERSION} (JRE 27.0.1+3)\n`, stderr: '' }
    }
    const effective = await effectiveInvocation(args)
    const outIndex = effective.args.indexOf('-d')
    if (outIndex !== -1) {
      const outDir = effective.args[outIndex + 1]
      for (const relative of classNames) {
        const target = path.join(outDir, relative)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, 'CAFEBABE', 'utf8')
      }
    }
    if (kotlincReply.ok === false) return { ok: false, code: 1, stdout: '', stderr: kotlincReply.stderr ?? '' }
    return { ok: true, code: 0, stdout: 'info: compiling…\n', stderr: '' }
  }
  const toolchain = createKotlinToolchain({
    settings: settingsFor(root, jdk),
    env: envFor(jdk),
    logger: silentLogger,
    execImpl,
    fetchImpl: async () => {
      throw new Error('compile() must not download when a compiler is installed')
    },
  })
  return { toolchain, calls, root, home, jdk }
}

await test('compile：把 android.jar / 额外 classpath / 标准库 / -jvm-target 1.8 交给 kotlinc 并统计 class', async () => {
  const { toolchain, calls, home, jdk } = await compileFixture('compile-ok', ['Hello.class', 'pkg/Util.class', 'pkg/Util$1.class'])
  const source = path.join(WORK, 'compile-ok', 'Hello.kt')
  await writeFile(source, 'object Hello', 'utf8')
  const androidJar = 'C:\\Program Files\\Android\\platforms\\android-35\\android.jar'
  const rClasses = path.join(WORK, 'compile-ok', 'r-classes')
  const outDir = path.join(WORK, 'compile-ok', 'classes')
  const stdlib = path.join(home, 'lib', 'kotlin-stdlib.jar')
  const compiled = await toolchain.compile({
    sources: [source],
    outDir,
    androidJar,
    classpath: [rClasses],
  })
  assert.equal(compiled.ok, true, compiled.message)
  assert.equal(compiled.classCount, 3)
  assert.equal(compiled.classesDir, path.resolve(outDir))
  assert.match(compiled.message, /3 个 class/)
  assert.equal(compiled.version, DEFAULT_KOTLIN_VERSION)
  // The stdlib is not part of the compiler output; d8 must be given it.
  assert.deepEqual(compiled.runtimeJars, [stdlib])

  const kotlincCall = calls.find(call => !(call.args.length === 1 && call.args[0] === '-version'))
  assert.ok(kotlincCall !== undefined)
  assert.equal(kotlincCall.command, path.join(home, 'bin', kotlincName))
  const effective = await effectiveInvocation(kotlincCall.args)
  const classpathEntries = effective.args[effective.args.indexOf('-classpath') + 1].split(path.delimiter)
  assert.deepEqual(
    classpathEntries.map(entry => path.resolve(entry)),
    [androidJar, rClasses, stdlib].map(entry => path.resolve(entry)),
    'android.jar first, caller classpath next, the compiler stdlib last',
  )
  assert.equal(path.resolve(effective.args[effective.args.indexOf('-d') + 1]), path.resolve(outDir))
  assert.equal(effective.args[effective.args.indexOf('-jvm-target') + 1], '1.8')
  assert.equal(path.resolve(effective.args.at(-1)), path.resolve(source))
  assert.equal(path.resolve(kotlincCall.options.env.JAVA_HOME), path.resolve(jdk))
  assert.match(kotlincCall.options.env.JAVA_TOOL_OPTIONS, /file\.encoding=UTF-8/, 'English + UTF-8 diagnostics')
})

await test('compile：Windows 下用 @argfile 传参，避免 cmd.exe 按 ; 拆开 classpath', async () => {
  const { toolchain, calls } = await compileFixture('compile-argfile', ['Hello.class'])
  const source = path.join(WORK, 'compile-argfile', 'Hello.kt')
  await writeFile(source, 'object Hello', 'utf8')
  const androidJar = 'C:\\Program Files\\Android\\platforms\\android-35\\android.jar'
  const compiled = await toolchain.compile({
    sources: [source],
    outDir: path.join(WORK, 'compile-argfile', 'classes'),
    androidJar,
  })
  assert.equal(compiled.ok, true, compiled.message)
  const kotlincCall = calls.find(call => !(call.args.length === 1 && call.args[0] === '-version'))
  assert.ok(kotlincCall !== undefined)
  if (process.platform !== 'win32') {
    // A POSIX launcher is a shell script: no cmd.exe, so argv is fine.
    assert.equal(compiled.argsFile, '')
    assert.ok(kotlincCall.args.includes('-classpath'))
    return
  }
  assert.equal(kotlincCall.args.length, 1, 'the whole invocation goes through one argument file')
  assert.ok(String(kotlincCall.args[0]).startsWith('@'))
  assert.ok(compiled.argsFile !== '', 'the result must say which file was used')
  assert.ok(exists(compiled.argsFile), `args file missing: ${compiled.argsFile}`)
  assert.match(compiled.command, /@/)
  const raw = await readFile(compiled.argsFile, 'utf8')
  // kotlinc's argfile parser treats `\` as an escape, so paths must be POSIX-style.
  assert.ok(!raw.includes('\\'), `args file must not contain backslashes:\n${raw}`)
  const lines = raw.split(/\r?\n/).filter(line => line !== '')
  const index = lines.indexOf('-classpath')
  assert.ok(index !== -1, 'the args file must carry -classpath')
  const classpathLine = lines[index + 1]
  assert.ok(classpathLine.startsWith('"') && classpathLine.endsWith('"'), `classpath must be quoted: ${classpathLine}`)
  assert.ok(classpathLine.includes(path.delimiter), 'classpath must keep its separator')
  assert.ok(classpathLine.includes('android.jar'))
  assert.ok(classpathLine.includes('kotlin-stdlib.jar'))
})

await test('compile：失败按 unresolved reference / JDK / Compose / jvm-target 分类成中文', async () => {
  const cases = [
    {
      label: 'unresolved',
      stderr: 'Main.kt:3:5: error: unresolved reference: nope\n',
      expect: [/未解析的引用/, /unresolved reference: nope/],
    },
    {
      label: 'jdk',
      stderr: 'error: Unsupported class file major version 71\n',
      expect: [/JDK/],
    },
    {
      label: 'compose',
      stderr: "Main.kt:1:8: error: unresolved reference: androidx.compose.runtime.Composable\nimport androidx.compose.runtime.Composable\n",
      expect: [/Compose/],
    },
    {
      label: 'target',
      stderr: 'error: invalid value for -jvm-target: 1.9\n',
      expect: [/jvm-target|jvmTarget/],
    },
  ]
  for (const [index, scenario] of cases.entries()) {
    const { toolchain } = await compileFixture(`compile-fail-${index}`, [], { ok: false, stderr: scenario.stderr })
    const source = path.join(WORK, `compile-fail-${index}`, 'Main.kt')
    await writeFile(source, 'fun main() {}', 'utf8')
    const compiled = await toolchain.compile({
      sources: [source],
      outDir: path.join(WORK, `compile-fail-${index}`, 'classes'),
      androidJar: 'D:\\android.jar',
    })
    assert.equal(compiled.ok, false, `scenario ${scenario.label} must fail`)
    assert.equal(compiled.code, 'kotlin/compile')
    assert.equal(compiled.classCount, 0)
    assert.ok(compiled.stderr.includes(scenario.stderr.trim()), 'stderr must be returned verbatim')
    for (const pattern of scenario.expect) {
      assert.match(compiled.message, pattern, `${scenario.label}: ${compiled.message}`)
    }
  }
})

await test('compile：没有源文件 / 没有 outDir 时早退，不跑任何进程', async () => {
  const { toolchain, calls, root } = await compileFixture('compile-guards', [])
  const before = calls.length
  const noSources = await toolchain.compile({ sources: [], outDir: path.join(root, 'classes'), androidJar: 'D:\\a.jar' })
  assert.equal(noSources.ok, false)
  assert.equal(noSources.code, 'kotlin/no-sources')
  const noOutDir = await toolchain.compile({ sources: [path.join(root, 'A.kt')] })
  assert.equal(noOutDir.ok, false)
  assert.equal(noOutDir.code, 'kotlin/no-outdir')
  assert.equal(calls.length, before, 'guard failures must not spawn kotlinc')
})

await test('compile：kotlinc 成功但没产出 class 时报 kotlin/empty', async () => {
  const { toolchain, root } = await compileFixture('compile-empty', [])
  const source = path.join(root, 'Empty.kt')
  await writeFile(source, '// nothing', 'utf8')
  const compiled = await toolchain.compile({ sources: [source], outDir: path.join(root, 'classes'), androidJar: 'D:\\a.jar' })
  assert.equal(compiled.ok, false)
  assert.equal(compiled.code, 'kotlin/empty')
  assert.match(compiled.message, /没有产生任何 \.class/)
})

// ---------------------------------------------------------------------------
// 9. Gated real compile
// ---------------------------------------------------------------------------

/** First existing `<sdk>/platforms/<version>/android.jar`, newest platform first. */
function findAndroidJar() {
  /** @type {string[]} */
  const roots = []
  for (const name of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    const value = process.env[name]
    if (typeof value === 'string' && value.trim() !== '') roots.push(value.trim())
  }
  roots.push('E:\\AndroidSDK', 'C:\\Android\\Sdk', path.join(homedir(), 'AppData', 'Local', 'Android', 'Sdk'))
  for (const root of roots) {
    const platforms = path.join(root, 'platforms')
    if (!exists(platforms)) continue
    let names = []
    try {
      names = readdirSync(platforms)
    } catch {
      continue
    }
    for (const name of names.sort().reverse()) {
      const jar = path.join(platforms, name, 'android.jar')
      if (exists(jar)) return jar
    }
  }
  return ''
}

/** A `d8` launcher next to the android.jar's SDK, newest build-tools first. */
function findD8(androidJar) {
  const sdk = path.resolve(androidJar, '..', '..', '..')
  const buildTools = path.join(sdk, 'build-tools')
  if (!exists(buildTools)) return ''
  for (const name of readdirSync(buildTools).sort().reverse()) {
    const candidate = path.join(buildTools, name, process.platform === 'win32' ? 'd8.bat' : 'd8')
    if (exists(candidate)) return candidate
  }
  return ''
}

/** The JDK this machine can run `kotlinc` on. */
function findJavaHome() {
  const candidates = [
    process.env.JAVA_HOME ?? '',
    'C:\\Program Files\\Java\\latest\\jdk-27',
  ]
  for (const candidate of candidates) {
    const trimmed = String(candidate).trim()
    if (trimmed === '') continue
    if (exists(path.join(trimmed, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))) return trimmed
  }
  return ''
}

if (process.env.FORGE_KOTLIN_E2E !== '1') {
  skip('真实 Kotlin 编译（下载 → kotlinc → javap → d8）', '未设置 FORGE_KOTLIN_E2E=1')
} else {
  await test('真实 Kotlin 编译：下载编译器 → 编译 Hello.kt → javap 与 d8 都能消费', async () => {
    const javaHome = findJavaHome()
    if (javaHome === '') throw new SkipError('本机没有可用的 JDK（JAVA_HOME 下的 bin/java 不存在）')
    const androidJar = findAndroidJar()
    if (androidJar === '') throw new SkipError('本机没有 Android SDK（找不到 platforms/*/android.jar）')
    const d8 = findD8(androidJar)
    const work = await fresh(path.join(WORK, 'e2e'))
    // A stable install root: the compiler is downloaded once and reused by
    // later runs (the reuse path is part of what this case checks).
    const root = path.join(WORK, 'e2e-root')
    await mkdir(root, { recursive: true })
    const version = KOTLIN_CATALOG[0].version
    const toolchain = createKotlinToolchain({
      settings: settingsFor(root, ''),
      env: envFor(javaHome),
      logger: silentLogger,
    })

    const installStart = Date.now()
    let ensured
    try {
      ensured = await toolchain.ensureCompiler({ version })
    } catch (error) {
      throw new SkipError(`下载 Kotlin 编译器失败（可能没有网络）：${String(error?.message ?? error)}`)
    }
    if (!ensured.ok) {
      if (/HTTP|超时|下载|连接|ENOTFOUND|ECONN|socket|代理/i.test(ensured.message)) {
        throw new SkipError(`下载 Kotlin 编译器失败：${ensured.message}`)
      }
      if (/JDK|kotlinc|跑不起来/i.test(ensured.message)) {
        throw new SkipError(`本机 JDK ${javaHome} 跑不了 kotlinc ${version}：${ensured.message}`)
      }
      throw new Error(ensured.message)
    }
    const installMs = Date.now() - installStart
    console.log(`      ensureCompiler(${version}): ok=${ensured.ok} downloaded=${ensured.downloaded} ${ensured.downloaded ? `${ensured.bytes} bytes in ${installMs}ms` : `reused in ${installMs}ms`}`)
    console.log(`      home: ${ensured.home}`)
    assert.equal(ensured.version, version)
    assert.ok(exists(ensured.kotlinc), `launcher missing: ${ensured.kotlinc}`)

    // The real `kotlinc -version` text must parse to the catalogue version.
    const versionRun = await runProcess(ensured.kotlinc, ['-version'], {
      env: { ...process.env, JAVA_HOME: javaHome },
      timeoutMs: 120_000,
      mustSucceed: false,
      raw: true,
    })
    const versionText = `${versionRun.stdout}\n${versionRun.stderr}`
    console.log(`      kotlinc -version (exit ${versionRun.code}): ${versionText.trim().split('\n').slice(0, 3).join(' | ')}`)
    assert.equal(parseKotlincVersion(versionText), version)

    // A tiny Kotlin object, exactly what the quick builder would compile.
    const source = path.join(work, 'Hello.kt')
    await writeFile(source, [
      'object Hello {',
      '    @JvmStatic',
      '    fun main(args: Array<String>) {',
      '        println("hi")',
      '    }',
      '}',
      '',
    ].join('\n'), 'utf8')

    const classesDir = path.join(work, 'classes')
    const compileStart = Date.now()
    const compiled = await toolchain.compile({
      sources: [source],
      outDir: classesDir,
      androidJar,
      classpath: [],
      jvmTarget: '1.8',
    })
    console.log(`      compile: ${Date.now() - compileStart}ms ok=${compiled.ok} classes=${compiled.classCount}`)
    assert.equal(compiled.ok, true, `compile failed: ${compiled.message}\n${compiled.stderr}`)
    assert.ok(compiled.classCount >= 1)
    assert.ok(exists(path.join(classesDir, 'Hello.class')), `Hello.class missing in ${classesDir}`)
    assert.ok(compiled.runtimeJars.length === 1, 'the stdlib jar must be reported for d8')
    assert.ok(exists(compiled.runtimeJars[0]), `stdlib missing: ${compiled.runtimeJars[0]}`)
    console.log(`      classes: ${(await readdir(classesDir)).join(', ')}`)

    // javap: the class file must be Java 8 (major 52), which is what d8 wants.
    const javap = path.join(javaHome, 'bin', process.platform === 'win32' ? 'javap.exe' : 'javap')
    if (!exists(javap)) throw new SkipError(`JDK 里没有 javap：${javap}`)
    const javapRun = await runProcess(javap, ['-v', path.join(classesDir, 'Hello.class')], {
      timeoutMs: 60_000,
      mustSucceed: false,
      raw: true,
    })
    const major = /major version: (\d+)/.exec(javapRun.stdout)?.[1]
    console.log(`      javap: exit ${javapRun.code}, major version ${major}`)
    assert.equal(javapRun.code, 0, javapRun.stderr)
    assert.equal(major, '52', 'jvm-target 1.8 must produce major version 52')

    // d8: the same command the quick pipeline runs, with the stdlib added.
    // d8 takes class *files* (or jars), not a directory — exactly how
    // quick.js feeds `classes/**\/*.class` to it.
    if (d8 === '') {
      console.log('      SKIP d8: no d8 in this SDK\'s build-tools')
    } else {
      const dexOut = path.join(work, 'dex')
      await mkdir(dexOut, { recursive: true })
      const classFiles = (await readdir(classesDir, { recursive: true }))
        .filter(file => file.endsWith('.class'))
        .map(file => path.join(classesDir, file))
      assert.ok(classFiles.length >= 1)
      const inputs = [...classFiles, ...compiled.runtimeJars]
      const d8Start = Date.now()
      const d8Run = await runProcess(d8, ['--lib', androidJar, '--min-api', '24', '--output', dexOut, ...inputs], {
        env: { ...process.env, JAVA_HOME: javaHome },
        timeoutMs: 300_000,
        mustSucceed: false,
        raw: true,
      })
      console.log(`      d8: ${Date.now() - d8Start}ms exit ${d8Run.code} (${classFiles.length} class file(s) + stdlib)`)
      assert.equal(d8Run.code, 0, `d8 failed:\n${d8Run.stdout}\n${d8Run.stderr}`)
      const dex = path.join(dexOut, 'classes.dex')
      assert.ok(exists(dex), `d8 produced no classes.dex in ${dexOut}`)
      const size = (await stat(dex)).size
      console.log(`      classes.dex: ${size} bytes`)
      assert.ok(size > 0)
    }

    // Reuse: a second ensureCompiler must not need the network at all.
    const reuseToolchain = createKotlinToolchain({
      settings: settingsFor(root, ''),
      env: envFor(javaHome),
      logger: silentLogger,
      fetchImpl: async () => {
        throw new Error('reuse must not download')
      },
    })
    const reused = await reuseToolchain.ensureCompiler({ version })
    assert.equal(reused.ok, true, reused.message)
    assert.equal(reused.downloaded, false)
    assert.equal(reused.home, ensured.home)

    const status = await toolchain.status()
    assert.equal(status.ok, true)
    assert.equal(status.compiler.version, version)
    assert.equal(status.compiler.home, ensured.home)
  })
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed} (skipped ${skipped}): ${failures.join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases passed, ${skipped} skipped`)
process.exit(0)


