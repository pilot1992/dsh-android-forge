/**
 * Tests for `lib/toolchain.js` — scanning, downloading, installing, and
 * pointing the plugin at a JDK or Gradle distribution.
 *
 * Run:
 *   node `
 *     test/toolchain.test.mjs
 *
 * The download half is exercised with an injected `fetchImpl` and hand-built
 * ZIP archives (stored, CRC-32 correct) so the suite never pulls 200 MB; the
 * real `tar.exe` still does the extracting, and an injected `execImpl` answers
 * the `java -version` / `gradle --version` probes. One case downloads a real
 * Gradle distribution and only runs on request:
 *
 *   $env:FORGE_TOOLCHAIN_E2E='1'
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { createSettings } from '../packages/core/lib/settings.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createTasks } from '../packages/core/lib/tasks.js'
import { runProcess } from '../packages/core/lib/process.js'
import {
  GRADLE_FALLBACK_VERSIONS,
  GRADLE_VERSIONS_URL,
  JDK_CATALOG,
  compatibilityNote,
  createToolchain,
  parseGradleVersionText,
  parseJavaVersionText,
} from '../packages/toolchain/toolchain.js'

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0
let skipped = 0

/** Run one case; a throw is a failure, never an abort of the rest of the suite. */
async function check(name, body) {
  try {
    await body()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    const detail = String(error?.message ?? error).split('\n').join('\n     ')
    console.log(`FAIL ${name}\n     ${detail}`)
  }
}

/**
 * Wait until a downloads directory holds no `.part` file.
 *
 * `tasks.wait()` returns as soon as a task is marked cancelled, which can be a
 * tick before the runner's own cleanup (`rm` of the temporary archive) lands;
 * the page polls, so a short poll is the honest assertion.
 */
async function waitForCleanDownloads(dir, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  let left = []
  while (Date.now() < deadline) {
    if (!existsSync(dir)) return []
    left = (await readdir(dir)).filter(name => name.endsWith('.part'))
    if (left.length === 0) return []
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return left
}

/** Assert a value can be JSON round-tripped unchanged (no `undefined` anywhere). */
function assertLossless(value, where = 'result') {
  const walk = (node, at) => {
    if (node === undefined) throw new Error(`${at} 里出现了 undefined`)
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${at}[${index}]`))
      return
    }
    for (const [key, entry] of Object.entries(node)) walk(entry, `${at}.${key}`)
  }
  walk(value, where)
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${where} 不能无损 JSON 序列化`)
}

// ---------------------------------------------------------------------------
// A tiny ZIP writer (store method) so hostile archives can be built exactly
// ---------------------------------------------------------------------------

/** CRC-32 table, built once. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value
  }
  return table
})()

/** CRC-32 of a buffer, as ZIP stores it. */
function crc32(buffer) {
  let value = -1
  for (let index = 0; index < buffer.length; index += 1) {
    value = (value >>> 8) ^ CRC_TABLE[(value ^ buffer[index]) & 0xff]
  }
  return (value ^ -1) >>> 0
}

/**
 * Build a ZIP archive with stored (uncompressed) entries.
 * @param {Array<[string, string | Buffer]>} entries
 */
function buildZip(entries) {
  const parts = []
  const central = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBuffer = Buffer.from(name, 'utf8')
    const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    const checksum = crc32(body)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(nameBuffer.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, nameBuffer, body)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0, 8)
    header.writeUInt16LE(0, 10)
    header.writeUInt16LE(0, 12)
    header.writeUInt16LE(0x21, 14)
    header.writeUInt32LE(checksum, 16)
    header.writeUInt32LE(body.length, 20)
    header.writeUInt32LE(body.length, 24)
    header.writeUInt16LE(nameBuffer.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0, 38)
    header.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([header, nameBuffer]))

    offset += local.length + nameBuffer.length + body.length
  }
  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...parts, centralBuffer, end])
}

// ---------------------------------------------------------------------------
// Fake fetch seam
// ---------------------------------------------------------------------------

/**
 * A `fetchImpl` serving exact URLs.
 *
 * A route is either `{ body, redirect, status }` or a function that receives
 * the request options (a resume test needs to see `Range`).
 *
 * @param {Record<string, { body?: Buffer, redirect?: string, status?: number } | ((options: object) => Promise<object>)>} routes
 */
function fakeFetch(routes) {
  const requests = []
  const calls = []
  const impl = async (url, options = {}) => {
    requests.push(url)
    calls.push({ url, headers: { ...(options?.headers ?? {}) } })
    const route = routes[url]
    if (route === undefined) throw new Error(`fake fetch 收到了没准备的地址：${url}`)
    if (typeof route === 'function') return await route(options ?? {})
    if (route.redirect !== undefined) {
      return {
        status: route.status ?? 307,
        headers: { location: route.redirect },
        stream: Readable.from([]),
        destroy() {},
      }
    }
    const body = route.body ?? Buffer.alloc(0)
    return {
      status: route.status ?? 200,
      headers: { 'content-length': String(body.length) },
      stream: Readable.from([body]),
      destroy() {},
    }
  }
  impl.requests = requests
  impl.calls = calls
  return impl
}

// ---------------------------------------------------------------------------
// Common fixture
// ---------------------------------------------------------------------------

const scratchRoot = await mkdtemp(path.join(tmpdir(), 'forge-toolchain-'))
const logger = { debug: () => {}, warn: message => console.log(`[warn] ${message}`) }
const settings = createSettings({ filePath: path.join(scratchRoot, 'settings.json'), logger })
await settings.ready()
const env = createEnvironment({ settings, logger })
const tasks = createTasks({ logger })

console.log(`scratch: ${scratchRoot}`)
console.log(`node:    ${process.versions.node}`)

// ---------------------------------------------------------------------------
// 1. dirs()
// ---------------------------------------------------------------------------

await check('dirs() 默认落在 <DSH_HOME>\\android-forge\\toolchains', async () => {
  const toolchain = createToolchain({ env, settings, tasks, logger })
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(scratchRoot, 'fake-dsh-home')
  try {
    await settings.updateSection('toolchains', { dir: '' })
    const info = await toolchain.dirs()
    assert.equal(info.root, path.resolve(path.join(scratchRoot, 'fake-dsh-home', 'android-forge', 'toolchains')))
    assert.equal(info.jdks, path.join(info.root, 'jdks'))
    assert.equal(info.gradles, path.join(info.root, 'gradles'))
    assert.equal(info.downloads, path.join(info.root, 'downloads'))
    assert.equal(existsSync(info.root), false, 'dirs() 不应该创建目录')
    assertLossless(info, 'dirs()')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

await check('dirs() 跟随 toolchains.dir 设置', async () => {
  const toolchain = createToolchain({ env, settings, tasks, logger })
  const custom = path.join(scratchRoot, 'custom-toolchains')
  await settings.updateSection('toolchains', { dir: custom })
  const info = await toolchain.dirs()
  assert.equal(info.root, path.resolve(custom))
  assert.equal(info.jdks, path.resolve(path.join(custom, 'jdks')))
})

// ---------------------------------------------------------------------------
// 2. Version parsing and the compatibility note
// ---------------------------------------------------------------------------

await check('java/gradle 版本解析与 Gradle 兼容性说明', () => {
  const temurin = parseJavaVersionText('Picked up none\nopenjdk version "21.0.13" 2026-01-15\nOpenJDK Runtime Environment Temurin-21.0.13+8 (build 21.0.13+8)\n')
  assert.equal(temurin.version, '21.0.13')
  assert.equal(temurin.major, 21)

  const oracle = parseJavaVersionText('java version "27.0.1.0.3" 2026-10-25\nJava(TM) SE Runtime Environment (build 27.0.1.0.3+1-2)\n')
  assert.equal(oracle.version, '27.0.1.0.3')
  assert.equal(oracle.major, 27)

  assert.equal(parseGradleVersionText('\n------------------------------------------------------------\nGradle 9.1.0\n------------------------------------------------------------\n'), '9.1.0')
  assert.equal(parseGradleVersionText('no version here'), '')

  const tooNew = compatibilityNote(27, '9.1.0')
  assert.equal(tooNew.compatible, false)
  assert.equal(tooNew.compat, 'too-new')
  assert.match(tooNew.note, /太新/)
  assert.match(tooNew.note, /17–23/)

  const good = compatibilityNote(21, '9.1.0')
  assert.equal(good.compatible, true)
  assert.equal(good.compat, 'ok')

  const old = compatibilityNote(11, '8.11.1')
  assert.equal(old.compatible, false)
  assert.equal(old.compat, 'too-old')
  assert.match(old.note, /太旧/)

  const unknown = compatibilityNote(21, '')
  assert.equal(unknown.compatible, null)
  assert.equal(unknown.compat, 'unknown')
  assert.match(unknown.note, /未检测到 Gradle/)
})

// ---------------------------------------------------------------------------
// 3. state() against this machine
// ---------------------------------------------------------------------------

await check('state() 真实扫描：找到 JDK 和 Gradle，并标出谁在用、能不能配合', async () => {
  const toolchain = createToolchain({ env, settings, tasks, logger })
  await settings.updateSection('toolchains', { dir: path.join(scratchRoot, 'empty-toolchains') })
  const scan = await toolchain.state({ refresh: true })
  assert.equal(scan.ok, true, scan.message)
  assertLossless(scan, 'state()')

  assert.ok(Array.isArray(scan.jdks) && scan.jdks.length > 0, `扫描不到任何 JDK：${JSON.stringify(scan)}`)
  const current = scan.jdks.find(entry => entry.home === scan.inUse.javaHome)
  assert.ok(current !== undefined, `inUse.javaHome=${scan.inUse.javaHome} 不在 jdks 里`)
  assert.equal(current.inUse, true)
  assert.ok(current.major >= 17, `当前 JDK major=${current.major}`)
  assert.ok(current.javac, '当前 JDK 应该有 javac')
  assert.ok(['Adoptium', 'Microsoft', 'Oracle', 'unknown'].includes(current.vendor), current.vendor)
  for (const entry of scan.jdks) {
    assert.equal(typeof entry.javac, 'boolean', 'javac 必须是布尔值')
    assert.ok(entry.gradleCompatible === null || typeof entry.gradleCompatible === 'boolean', String(entry.gradleCompatible))
    assert.ok(['ok', 'too-new', 'too-old', 'unknown'].includes(entry.compat), entry.compat)
    assert.equal(entry.id, entry.home)
    assert.equal(path.isAbsolute(entry.home), true)
    assert.ok(
      ['settings', 'JAVA_HOME', 'registry', 'common-dir', 'toolchains', 'android-studio'].includes(entry.source),
      `未知来源 ${entry.source}`,
    )
  }
  for (const entry of scan.gradles) {
    assert.equal(entry.id, entry.path)
    assert.ok(['settings', 'path', 'wrapper-cache', 'toolchains'].includes(entry.kind), entry.kind)
  }

  // Gradle: the wrapper cache on this machine has at least one distribution.
  assert.ok(Array.isArray(scan.gradles) && scan.gradles.length > 0, `扫描不到任何 Gradle：${JSON.stringify(scan.gradles)}`)
  const wrapper = scan.gradles.find(entry => entry.kind === 'wrapper-cache')
  assert.ok(wrapper !== undefined, '应该找到 wrapper cache 里的 Gradle')
  assert.match(wrapper.version, /^\d+\.\d+/)
  const inUseGradle = scan.gradles.find(entry => entry.inUse)
  assert.ok(inUseGradle !== undefined, '应该有一个 Gradle 处于使用中')
  assert.equal(scan.inUse.gradle, inUseGradle.path)

  // The whole point: JDK 27 cannot run Gradle 8.x/9.x.
  const tooNew = scan.jdks.find(entry => entry.major > 23)
  assert.ok(tooNew !== undefined, `本机应该有 JDK > 23，实际：${scan.jdks.map(entry => entry.major).join(',')}`)
  assert.equal(tooNew.gradleCompatible, false, tooNew.note)
  assert.equal(tooNew.compat, 'too-new', tooNew.note)
  assert.match(tooNew.note, /太新/)
  assert.equal(scan.installs.length, 0, '空工具链目录里不应该有安装物')
  assert.deepEqual(scan.running, [])
})

// ---------------------------------------------------------------------------
// 4. versions()
// ---------------------------------------------------------------------------

const liveIndex = [
  { version: '10.0.0-20261206002027+0000', snapshot: true, nightly: true, rcFor: '' },
  { version: '9.9.3', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.9.2', snapshot: false, nightly: false, rcFor: '' },
  { version: '10.0.0-rc-1', snapshot: false, nightly: false, rcFor: '10.0.0' },
  { version: '9.9.1', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.9.0', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.8.2', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.8.1', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.8.0', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.7.1', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.7.0', snapshot: false, nightly: false, rcFor: '' },
  { version: '9.6.0', snapshot: true, nightly: false, rcFor: '' },
]

await check('versions() 过滤 snapshot/nightly/rc，取 8 个稳定版并拼出下载地址', async () => {
  const body = Buffer.from(JSON.stringify(liveIndex), 'utf8')
  const fetchImpl = fakeFetch({ [GRADLE_VERSIONS_URL]: { body } })
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl })
  const catalog = await toolchain.versions({ refresh: true })
  assertLossless(catalog, 'versions()')
  assert.equal(catalog.ok, true)
  assert.equal(catalog.source, 'live')
  assert.equal(catalog.gradles.length, 8, JSON.stringify(catalog.gradles))
  assert.equal(catalog.gradles[0].version, '9.9.3')
  assert.deepEqual(catalog.gradles.map(entry => entry.version), [
    '9.9.3', '9.9.2', '9.9.1', '9.9.0', '9.8.2', '9.8.1', '9.8.0', '9.7.1',
  ])
  for (const entry of catalog.gradles) {
    assert.equal(entry.url, `https://services.gradle.org/distributions/gradle-${entry.version}-bin.zip`)
    assert.equal(typeof entry.bytes, 'number')
  }
  assert.equal(fetchImpl.requests.length, 1)

  // The JDK catalogue offers the two Adoptium builds plus Microsoft's mirror,
  // which is what keeps a one-click JDK install possible when GitHub is down.
  assert.deepEqual(catalog.jdks.map(entry => entry.version), ['21', '21-ms', '17', '17-ms'])
  for (const entry of catalog.jdks) {
    assert.ok(entry.bytes > 100_000_000, `JDK 下载体积不像是真的：${entry.bytes}`)
    if (entry.vendor === 'Adoptium') {
      assert.match(entry.label, /Temurin/)
      assert.match(entry.url, /^https:\/\/api\.adoptium\.net\/v3\/binary\/latest\/(17|21)\/ga\/windows\/x64\/jdk\/hotspot\/normal\/eclipse$/)
    } else {
      assert.equal(entry.vendor, 'Microsoft', entry.vendor)
      assert.match(entry.label, /Microsoft OpenJDK/)
      assert.match(entry.url, /^https:\/\/aka\.ms\/download-jdk\/microsoft-jdk-/)
    }
  }
})

await check('versions() 网络失败时退回内置 Gradle 列表', async () => {
  const fetchImpl = async () => {
    throw new Error('getaddrinfo ENOTFOUND services.gradle.org')
  }
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl })
  const catalog = await toolchain.versions({ refresh: true })
  assertLossless(catalog, 'versions() fallback')
  assert.equal(catalog.ok, true)
  assert.equal(catalog.source, 'fallback')
  assert.equal(catalog.gradles.length, GRADLE_FALLBACK_VERSIONS.length)
  assert.equal(catalog.gradles[0].version, '9.1.0', '内置列表应该新的在前')
  assert.ok(catalog.gradles.some(entry => entry.version === '8.11.1'))
  assert.equal(catalog.gradles[0].url, 'https://services.gradle.org/distributions/gradle-9.1.0-bin.zip')
})

// ---------------------------------------------------------------------------
// 5. install() with an injected download and a real tar.exe
// ---------------------------------------------------------------------------

const installRoot = path.join(scratchRoot, 'root-install')
const installTarget = path.join(installRoot, 'jdks', 'jdk-21')
const jdkZip = buildZip([
  ['jdk-21.0.1/bin/java.exe', 'MZ placeholder java\n'],
  ['jdk-21.0.1/bin/javac.exe', 'MZ placeholder javac\n'],
  ['jdk-21.0.1/release', 'JAVA_VERSION="21.0.1"\n'],
])
const adoptiumUrl = JDK_CATALOG.find(entry => entry.version === '21').url
const installFetch = fakeFetch({
  [adoptiumUrl]: { redirect: 'https://github.example/jdk21.zip' },
  'https://github.example/jdk21.zip': { body: jdkZip },
})

/** Fake version probes: only `java -version` answers. */
const execCalls = []
const fakeExec = async (command, args = []) => {
  execCalls.push([command, ...args].join(' '))
  if (/java(?:\.exe)?$/i.test(String(command)) && args[0] === '-version') {
    return {
      ok: true,
      code: 0,
      stdout: '',
      stderr: 'openjdk version "21.0.1" 2023-10-17\nOpenJDK Runtime Environment Temurin-21.0.1+12 (build 21.0.1+12)\n',
    }
  }
  return { ok: false, code: 1, stdout: '', stderr: 'not a real probe' }
}

await check('install() 跟随跳转下载、解压到工具链目录、写回设置', async () => {
  await settings.updateSection('toolchains', { dir: installRoot })
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl: installFetch, execImpl: fakeExec })

  const started = await toolchain.install({ kind: 'jdk', version: '21' })
  assertLossless(started, 'install()')
  assert.equal(started.ok, true, started.message)
  assert.equal(typeof started.taskId, 'string')
  assert.ok(started.taskId.length > 0)
  assert.equal(started.path, installTarget)

  const done = await tasks.wait(started.taskId, { timeoutMs: 60_000 })
  assert.equal(done.status, 'succeeded', `${done.error}\n${JSON.stringify(done.logs ?? [])}`)
  assertLossless(done.result, 'task.result')
  assert.equal(done.result.kind, 'jdk')
  assert.equal(done.result.version, '21')
  assert.equal(done.result.path, installTarget)
  assert.equal(done.result.javaVersion, '21.0.1')
  assert.equal(done.result.settings.javaHome, installTarget)
  assert.equal(done.result.settings.gradle, '')

  // The redirect target was requested, and the zip really was unpacked.
  assert.equal(installFetch.requests[0], adoptiumUrl)
  assert.ok(installFetch.requests.includes('https://github.example/jdk21.zip'))
  assert.ok(existsSync(path.join(installTarget, 'bin', 'java.exe')), '缺少 bin\\java.exe')
  assert.ok(existsSync(path.join(installTarget, 'bin', 'javac.exe')), '缺少 bin\\javac.exe')
  assert.ok(!existsSync(path.join(installTarget, 'jdk-21.0.1')), '不应该多套一层目录')

  // Settings point at it, and the installed copy is listed by state().
  assert.equal(settings.get().paths.javaHome, installTarget)
  const scan = await toolchain.state({ refresh: true })
  const installed = scan.installs.find(entry => entry.kind === 'jdk' && entry.path === installTarget)
  assert.ok(installed !== undefined, JSON.stringify(scan.installs))
  assert.ok(installed.bytes > 0, '安装物体的字节数应该大于 0')
  assert.equal(installed.version, '21.0.1')
  assert.deepEqual(scan.running, [])
  const installedJdk = scan.jdks.find(entry => entry.home === installTarget)
  assert.ok(installedJdk !== undefined, JSON.stringify(scan.jdks))
  assert.equal(installedJdk.inUse, true, '刚装好的 JDK 应该立刻标成在用')
  assert.ok(
    ['settings', 'toolchains'].includes(installedJdk.source),
    `source 应该是 settings 或 toolchains，实际 ${installedJdk.source}`,
  )

  // No leftovers: the .part and the zip are gone after a successful install.
  assert.deepEqual(await waitForCleanDownloads(path.join(installRoot, 'downloads')), [])
  assert.deepEqual(await readdir(path.join(installRoot, 'downloads')), [])

  // A second install is a no-op that still points settings at the tool.
  const again = await toolchain.install({ kind: 'jdk', version: '21' })
  assert.equal(again.ok, true)
  assert.equal(again.alreadyInstalled, true)
  assert.equal(again.taskId, '')
  assert.equal(settings.get().paths.javaHome, installTarget)
})

// ---------------------------------------------------------------------------
// 6. zip-slip
// ---------------------------------------------------------------------------

await check('install() 拒绝含 ../ 的压缩包，且不往目录外写文件', async () => {
  const slipRoot = path.join(scratchRoot, 'root-slip')
  await settings.updateSection('toolchains', { dir: slipRoot })
  const hostileZip = buildZip([
    ['jdk-21.0.1/bin/java.exe', 'MZ placeholder java\n'],
    ['../evil.txt', 'pwned'],
  ])
  const fetchImpl = fakeFetch({ [adoptiumUrl]: { body: hostileZip } })
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl, execImpl: fakeExec })

  const started = await toolchain.install({ kind: 'jdk', version: '21' })
  assert.equal(started.ok, true, started.message)
  const done = await tasks.wait(started.taskId, { timeoutMs: 60_000 })
  assert.equal(done.status, 'failed', `任务不应该成功：${done.status}`)
  assert.match(String(done.error), /不安全|绝对路径|临时目录之外/, done.error)

  const escapees = [
    path.join(slipRoot, 'downloads', 'evil.txt'),
    path.join(slipRoot, 'evil.txt'),
    path.join(path.dirname(slipRoot), 'evil.txt'),
  ]
  for (const escapee of escapees) assert.equal(existsSync(escapee), false, `越界写入了 ${escapee}`)
  assert.equal(existsSync(path.join(slipRoot, 'jdks', 'jdk-21')), false, '失败的安装不应该留下目录')

  const downloads = await waitForCleanDownloads(path.join(slipRoot, 'downloads'))
  assert.deepEqual(downloads, [], '失败后应清理 .part')
  assert.equal(settings.get().paths.javaHome, installTarget, '失败的安装不应该改设置')
})

// ---------------------------------------------------------------------------
// 7. remove()
// ---------------------------------------------------------------------------

await check('remove() 拒绝工具链目录之外的路径，删掉安装物后清空设置', async () => {
  await settings.updateSection('toolchains', { dir: installRoot })
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl: installFetch, execImpl: fakeExec })
  assert.equal(settings.get().paths.javaHome, installTarget)

  const outside = path.join(scratchRoot, 'outside-jdk')
  await mkdir(path.join(outside, 'bin'), { recursive: true })
  await writeFile(path.join(outside, 'bin', 'javac.exe'), 'MZ placeholder\n')
  const refused = await toolchain.remove({ kind: 'jdk', path: outside })
  assert.equal(refused.ok, false, '不应该允许删除工具链目录之外的 JDK')
  assert.ok(existsSync(outside), '被拒绝后目录必须还在')

  const traversal = await toolchain.remove({ kind: 'jdk', path: path.join(installRoot, 'jdks', '..', '..', 'outside-jdk') })
  assert.equal(traversal.ok, false, '不应该允许用 .. 跳出工具链目录')

  const removed = await toolchain.remove({ kind: 'jdk', version: '21' })
  assertLossless(removed, 'remove()')
  assert.equal(removed.ok, true, removed.message)
  assert.equal(removed.path, installTarget)
  assert.equal(settings.get().paths.javaHome, '', '删除后应清空 Java Home 设置')
  assert.equal(existsSync(installTarget), false)

  const missing = await toolchain.remove({ kind: 'jdk', version: '21' })
  assert.equal(missing.ok, false)

  // The page sends `installs[].version` back, which is the real version from
  // the JDK's `release` file, not the catalogue one used for the directory name.
  const reinstalled = await toolchain.install({ kind: 'jdk', version: '21' })
  const reinstalledDone = await tasks.wait(reinstalled.taskId, { timeoutMs: 60_000 })
  assert.equal(reinstalledDone.status, 'succeeded', reinstalledDone.error)
  const byRealVersion = await toolchain.remove({ kind: 'jdk', version: '21.0.1' })
  assertLossless(byRealVersion, 'remove() by real version')
  assert.equal(byRealVersion.ok, true, byRealVersion.message)
  assert.equal(byRealVersion.path, installTarget)
  assert.equal(existsSync(installTarget), false)
})

// ---------------------------------------------------------------------------
// 8. use()
// ---------------------------------------------------------------------------

await check('use() 校验路径，并能从 Gradle 根目录找到 bin\\gradle.bat', async () => {
  const toolchain = createToolchain({ env, settings, tasks, logger })

  const pickedJdk = path.join(scratchRoot, 'picked-jdk')
  await mkdir(path.join(pickedJdk, 'bin'), { recursive: true })
  await writeFile(path.join(pickedJdk, 'bin', 'javac.exe'), 'MZ placeholder\n')
  await writeFile(path.join(pickedJdk, 'bin', 'java.exe'), 'MZ placeholder\n')
  const jdkUse = await toolchain.use({ kind: 'jdk', path: pickedJdk })
  assertLossless(jdkUse, 'use() jdk')
  assert.equal(jdkUse.ok, true, jdkUse.message)
  assert.equal(jdkUse.path, path.resolve(pickedJdk))
  assert.equal(settings.get().paths.javaHome, path.resolve(pickedJdk))

  const missingJdk = await toolchain.use({ kind: 'jdk', path: path.join(scratchRoot, 'no-such-jdk') })
  assert.equal(missingJdk.ok, false)
  assert.match(missingJdk.message, /不存在|不是 JDK/)

  const jreOnly = path.join(scratchRoot, 'jre-only')
  await mkdir(path.join(jreOnly, 'bin'), { recursive: true })
  await writeFile(path.join(jreOnly, 'bin', 'java.exe'), 'MZ placeholder\n')
  const jre = await toolchain.use({ kind: 'jdk', path: jreOnly })
  assert.equal(jre.ok, false)
  assert.match(jre.message, /JRE|javac/)

  const gradleRoot = path.join(scratchRoot, 'picked-gradle')
  await mkdir(path.join(gradleRoot, 'bin'), { recursive: true })
  await writeFile(path.join(gradleRoot, 'bin', 'gradle.bat'), '@echo off\r\n')
  const gradleUse = await toolchain.use({ kind: 'gradle', path: gradleRoot })
  assertLossless(gradleUse, 'use() gradle')
  assert.equal(gradleUse.ok, true, gradleUse.message)
  assert.equal(gradleUse.path, path.join(gradleRoot, 'bin', 'gradle.bat'))
  assert.equal(settings.get().paths.gradle, path.join(gradleRoot, 'bin', 'gradle.bat'))

  // A launcher path is accepted as well as the distribution root.
  const direct = await toolchain.use({ kind: 'gradle', path: path.join(gradleRoot, 'bin', 'gradle.bat') })
  assert.equal(direct.ok, true, direct.message)
  assert.equal(settings.get().paths.gradle, path.join(gradleRoot, 'bin', 'gradle.bat'))

  const missingGradle = await toolchain.use({ kind: 'gradle', path: path.join(scratchRoot, 'no-such-gradle') })
  assert.equal(missingGradle.ok, false)
})

// ---------------------------------------------------------------------------
// 9. cancel()
// ---------------------------------------------------------------------------

await check('cancel() 中止下载、任务记为 cancelled、不留下 .part', async () => {
  const cancelRoot = path.join(scratchRoot, 'root-cancel')
  await settings.updateSection('toolchains', { dir: cancelRoot })

  let announceStart
  const downloadStarted = new Promise(resolve => {
    announceStart = resolve
  })
  // A response that sends one chunk and then never finishes: exactly the state
  // a user cancels from.
  const stallingFetch = async () => ({
    status: 200,
    headers: { 'content-length': String(512 * 1024 * 1024) },
    stream: new Readable({
      read() {
        if (this.__pushed !== true) {
          this.__pushed = true
          this.push(Buffer.alloc(64 * 1024))
          announceStart()
        }
      },
    }),
  })
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl: stallingFetch, execImpl: fakeExec })

  const started = await toolchain.install({ kind: 'jdk', version: '21' })
  assert.equal(started.ok, true, started.message)
  await downloadStarted

  // The page polls state() right after install() returns and expects the
  // running task on the very first tick, with a numeric percentage.
  const during = await toolchain.state()
  const running = during.running.find(entry => entry.taskId === started.taskId)
  assert.ok(running !== undefined, `state().running 里没有正在进行的任务：${JSON.stringify(during.running)}`)
  assert.equal(running.kind, 'jdk')
  assert.equal(running.version, '21')
  assert.equal(typeof running.percent, 'number')
  assert.ok(running.percent >= 0 && running.percent <= 100, `percent=${running.percent}`)
  assert.equal(typeof running.message, 'string')

  const cancelled = await toolchain.cancel({ taskId: started.taskId })
  assertLossless(cancelled, 'cancel()')
  assert.equal(cancelled.ok, true, cancelled.message)

  const done = await tasks.wait(started.taskId, { timeoutMs: 30_000 })
  assert.equal(done.timedOut === true ? 'still-running' : done.status, 'cancelled', `取消后状态：${done.status} ${done.error ?? ''}`)

  const downloads = await waitForCleanDownloads(path.join(cancelRoot, 'downloads'))
  assert.deepEqual(downloads, [], '.part 应该被清理')
  assert.equal(existsSync(path.join(cancelRoot, 'jdks', 'jdk-21')), false)

  const after = await toolchain.state({ refresh: true })
  assert.equal(after.running.some(entry => entry.taskId === started.taskId), false, '结束的任务应该从 running 里消失')

  const unknown = await toolchain.cancel({ taskId: 'nope' })
  assert.equal(unknown.ok, false)
})

// ---------------------------------------------------------------------------
// 10. retry after a dropped connection
// ---------------------------------------------------------------------------

await check('install() 在下载连接被重置后重试并成功', async () => {
  const retryRoot = path.join(scratchRoot, 'root-retry')
  await settings.updateSection('toolchains', { dir: retryRoot })
  let attempts = 0
  const retryFetch = async url => {
    if (url !== adoptiumUrl) throw new Error(`fake fetch 收到了没准备的地址：${url}`)
    attempts += 1
    if (attempts === 1) {
      return {
        status: 200,
        headers: { 'content-length': String(jdkZip.length) },
        stream: new Readable({
          read() {
            this.destroy(new Error('read ECONNRESET'))
          },
        }),
      }
    }
    return {
      status: 200,
      headers: { 'content-length': String(jdkZip.length) },
      stream: Readable.from([jdkZip]),
    }
  }
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl: retryFetch, execImpl: fakeExec })
  const started = await toolchain.install({ kind: 'jdk', version: '21' })
  const done = await tasks.wait(started.taskId, { timeoutMs: 60_000 })
  assert.equal(done.status, 'succeeded', `${done.error}\n${JSON.stringify(done.logs ?? [])}`)
  assert.equal(attempts, 2, `应该正好重试一次，实际请求了 ${attempts} 次`)
  assert.ok(existsSync(path.join(retryRoot, 'jdks', 'jdk-21', 'bin', 'javac.exe')))
  assert.deepEqual(await waitForCleanDownloads(path.join(retryRoot, 'downloads')), [])
  assert.equal(settings.get().paths.javaHome, path.join(retryRoot, 'jdks', 'jdk-21'))
})

// ---------------------------------------------------------------------------
// 11. resume from the partial `.part`
// ---------------------------------------------------------------------------

await check('install() 断点续传：第二次请求带 Range，拼回来的压缩包能解开', async () => {
  const resumeRoot = path.join(scratchRoot, 'root-resume')
  await settings.updateSection('toolchains', { dir: resumeRoot })
  const split = Math.floor(jdkZip.length / 2)
  const calls = []
  const resumeFetch = async (url, options = {}) => {
    if (url !== adoptiumUrl) throw new Error(`fake fetch 收到了没准备的地址：${url}`)
    const headers = options?.headers ?? {}
    calls.push({ range: String(headers.range ?? '') })
    if (calls.length === 1) {
      // The body stops halfway, which is what a dropped connection looks like:
      // the byte count no longer matches `content-length`.
      if (headers.range !== undefined) throw new Error('第一次请求不应该带 Range')
      return {
        status: 200,
        headers: { 'content-length': String(jdkZip.length) },
        stream: Readable.from([jdkZip.subarray(0, split)]),
      }
    }
    const match = /^bytes=(\d+)-$/.exec(String(headers.range ?? ''))
    if (match === null) throw new Error(`续传请求缺少 Range：${JSON.stringify(headers)}`)
    const from = Number(match[1])
    return {
      status: 206,
      headers: {
        'content-range': `bytes ${from}-${jdkZip.length - 1}/${jdkZip.length}`,
        'content-length': String(jdkZip.length - from),
      },
      stream: Readable.from([jdkZip.subarray(from)]),
    }
  }
  const toolchain = createToolchain({ env, settings, tasks, logger, fetchImpl: resumeFetch, execImpl: fakeExec })
  const started = await toolchain.install({ kind: 'jdk', version: '21' })
  const done = await tasks.wait(started.taskId, { timeoutMs: 60_000 })
  assert.equal(done.status, 'succeeded', `${done.error}\n${JSON.stringify(done.logs ?? [])}`)
  assert.equal(calls.length, 2, `应该正好续传一次，实际请求了 ${calls.length} 次`)
  assert.equal(calls[0].range, '')
  assert.equal(calls[1].range, `bytes=${split}-`)
  // Only a correctly appended archive passes `tar.exe`, so this also proves the
  // bytes of the two halves were stitched back together in order.
  assert.ok(existsSync(path.join(resumeRoot, 'jdks', 'jdk-21', 'bin', 'javac.exe')))
  const result = done.result
  assert.equal(result.bytes, jdkZip.length)
  assert.equal(result.javaVersion, '21.0.1')
  assert.deepEqual(await waitForCleanDownloads(path.join(resumeRoot, 'downloads')), [])
})

/** Network-level failure text, used to turn an unreachable GitHub into a skip. */
function looksLikeNetworkFailure(message) {
  return /连接超时|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|下载超时|HTTP 5\d\d/i.test(String(message ?? ''))
}

// ---------------------------------------------------------------------------
// 12. gated: real downloads
// ---------------------------------------------------------------------------

if (process.env.FORGE_TOOLCHAIN_E2E !== '1') {
  skipped += 2
  console.log('SKIP: 设置 FORGE_TOOLCHAIN_E2E=1 才会真下载 Microsoft JDK 21（约 193 MB）和 Gradle 8.11.1（约 131 MB）')
} else {
  await check('真下载并安装 Microsoft JDK 21（镜像），java 与 javac 都能跑', async () => {
    const e2eRoot = path.join(scratchRoot, 'root-e2e-jdk')
    await settings.updateSection('toolchains', { dir: e2eRoot })
    const toolchain = createToolchain({ env, settings, tasks, logger })
    const startedAt = Date.now()
    const outcome = await toolchain.install({ kind: 'jdk', version: '21-ms', wait: true, timeoutMs: 25 * 60_000 })
    console.log(`Microsoft JDK 21 安装耗时 ${Math.round((Date.now() - startedAt) / 1000)}s`)
    assert.equal(outcome.ok, true, outcome.message)
    assert.equal(outcome.status, 'succeeded', outcome.message)
    assertLossless(outcome.result, 'e2e jdk result')
    const home = outcome.result.path
    assert.equal(path.basename(home), 'jdk-21-ms')
    assert.match(String(outcome.result.javaVersion), /^21\.0/, String(outcome.result.javaVersion))

    const java = await runProcess(path.join(home, 'bin', 'java.exe'), ['-version'], { timeoutMs: 30_000 })
    assert.equal(java.ok, true, java.stderr)
    assert.match(`${java.stdout}${java.stderr}`, /version "21\.0/)
    const javac = await runProcess(path.join(home, 'bin', 'javac.exe'), ['-version'], { timeoutMs: 30_000 })
    assert.equal(javac.ok, true, javac.stderr)
    assert.match(`${javac.stdout}${javac.stderr}`, /javac 21\.0/)

    assert.equal(settings.get().paths.javaHome, home)
    // Earlier cases pointed `paths.gradle` at a placeholder launcher; clear it so
    // the scan reports the real wrapper-cache Gradle and the compat window is
    // meaningful.
    await settings.update({ paths: { ...settings.get().paths, gradle: '' } })
    const scan = await toolchain.state({ refresh: true })
    const entry = scan.jdks.find(row => row.home === home)
    assert.ok(entry !== undefined, JSON.stringify(scan.jdks))
    assert.equal(entry.inUse, true)
    assert.equal(entry.major, 21)
    assert.equal(entry.vendor, 'Microsoft')
    assert.equal(entry.compat, 'ok', entry.note)
    assert.deepEqual(scan.running, [])
  })

  await check('真下载并安装 Gradle 8.11.1，然后跑 gradle --version', async () => {
    const e2eRoot = path.join(scratchRoot, 'root-e2e-gradle')
    await settings.updateSection('toolchains', { dir: e2eRoot })
    const toolchain = createToolchain({ env, settings, tasks, logger })

    const catalog = await toolchain.versions({ refresh: true })
    if (catalog.source !== 'live') {
      skipped += 1
      console.log('SKIP: 拿不到 Gradle 版本索引（可能没有网络），跳过 Gradle 真下载')
      return
    }

    const startedAt = Date.now()
    const outcome = await toolchain.install({ kind: 'gradle', version: '8.11.1', wait: true, timeoutMs: 25 * 60_000 })
    console.log(`Gradle 安装耗时 ${Math.round((Date.now() - startedAt) / 1000)}s`)
    if (outcome.ok !== true && looksLikeNetworkFailure(outcome.message)) {
      // services.gradle.org redirects to github.com, which this machine cannot
      // always reach; that is an environment fact, not a product failure.
      skipped += 1
      console.log(`SKIP: GitHub 目前不可达（${outcome.message}），跳过 Gradle 真下载`)
      return
    }
    assert.equal(outcome.ok, true, outcome.message)
    assert.equal(outcome.status, 'succeeded', outcome.message)
    assertLossless(outcome.result, 'e2e gradle result')
    assert.equal(outcome.result.version, '8.11.1')
    assert.equal(outcome.result.gradleVersion, '8.11.1')
    assert.ok(existsSync(path.join(outcome.result.path, 'bin', 'gradle.bat')))
    assert.ok(settings.get().paths.gradle.startsWith(e2eRoot), settings.get().paths.gradle)

    const scan = await toolchain.state({ refresh: true })
    const installed = scan.installs.find(entry => entry.kind === 'gradle')
    assert.ok(installed !== undefined, JSON.stringify(scan.installs))
    assert.equal(installed.version, '8.11.1')
  })
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed${skipped > 0 ? `, ${skipped} skipped` : ''}`)
if (failed > 0) process.exitCode = 1
else console.log('ALL PASS')


