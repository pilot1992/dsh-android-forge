/**
 * The no-Gradle APK pipeline.
 *
 * Why this exists: Gradle needs a wrapper (or a Gradle install), a matching AGP
 * version, a network for the plugin repositories, and a JDK/Gradle version pair
 * that actually agree with each other. On a fresh Windows machine that is a lot
 * of ways to fail before any of the user's own code is even compiled. For a
 * small demo app all of it can be skipped: `aapt2` compiles resources, `javac`
 * compiles Java against `android.jar`, `d8` turns class files into a dex, and
 * `apksigner` signs. That whole chain takes a few seconds and needs nothing but
 * the SDK and a JDK.
 *
 * The pipeline is staged so a failure names the step that broke:
 *
 *   prepare → aapt2-compile → aapt2-link → javac → d8 → package
 *           → zipalign → keytool(optional) → sign → verify → badging
 *
 * Three decisions in here are not obvious and were verified on this machine
 * (JDK 27.0.1, build-tools 37.0.0, platforms/android-35) rather than guessed:
 *
 * 1. **javac flags.** The default is `-source 8 -target 8 -bootclasspath
 *    android.jar`, not `--release 8`. Both produce class files `d8` accepts
 *    (major 52), but `--release 8` resolves `java.*` against the JDK's own Java 8
 *    signatures, so a JDK-only API (`new java.awt.Color(…)`) compiles and only
 *    dies on the device. With android.jar as the boot classpath the same code is
 *    a build error. `-Xlint:-options` silences the "value 8 is obsolete" notes;
 *    `--release 11/17` stays as the fallback for sources that need a newer
 *    language level, and as the only sensible form when the caller pins a
 *    release (see `javaRelease` in settings).
 *
 * 2. **SDK levels come from the linked APK, not from the request.** aapt2's
 *    `--min-sdk-version` / `--target-sdk-version` are ignored when the manifest
 *    carries `<uses-sdk>`. The manifest wins, so `d8 --min-api` and
 *    `apksigner --min-sdk-version` are fed the values aapt2 actually encoded —
 *    otherwise a minSdk mismatch could silently drop v1 signing for an API-21
 *    install target.
 *
 * 3. **Putting `classes.dex` into the linked APK.** `jar uf` and `aapt add`
 *    both work on Windows but drag in a JDK tool or the deprecated aapt v1 and
 *    leave the archive in a shape that depends on their version. Instead this
 *    module rewrites the zip itself in pure Node: copy every existing entry
 *    untouched, append one local entry for `classes.dex`, re-emit the central
 *    directory. `zipalign` fixes the alignment afterwards either way, and the
 *    archive is byte-deterministic for a given input.
 *
 * Kotlin (`lib/build/kotlin.js`) plugs into the same `javac` stage, in this
 * order, because each step needs the previous one's output:
 *
 *   javac (Java + R.java) → kotlinc (sees R and Java) → javac again (sees Kotlin)
 *
 * A Kotlin-only project still runs the first javac pass to compile `R.java`, and
 * the second pass only happens when both languages are present. The Kotlin
 * compiler is downloaded once, on the first build that contains a `.kt` file;
 * a Java-only build never touches it.
 *
 * @module dsh-android-forge/lib/build/quick
 */

import { deflateRawSync } from 'node:zlib'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { JAVA_ENV, runProcess } from 'dsh-android-forge/lib/process.js'
import { defaultSettingsPath } from 'dsh-android-forge/lib/settings.js'
import { clampInt, clip, formatBytes, oneLine } from 'dsh-android-forge/lib/util.js'
import { DEFAULT_KOTLIN_VERSION, createKotlinToolchain } from './kotlin.js'
import { QUICK_SOURCE_DIRS } from './scaffold.js'

/** Per-stage verbatim output ceiling (contract: ≤ 4000 chars each). */
export const STAGE_OUTPUT_LIMIT = 4_000

/** Total wall clock a quick build may take before it is treated as hung. */
export const QUICK_BUILD_TIMEOUT_MS = 300_000

/** Debug keystore credentials, fixed by the contract. */
export const DEBUG_KEYSTORE = Object.freeze({
  storePassword: 'android',
  keyPassword: 'android',
  alias: 'androiddebugkey',
})

/** File name of the dex entry inside an APK. */
const DEX_ENTRY = 'classes.dex'

/** Zip record signatures the reader understands. */
const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_LOCATOR = 0x07064b50

// ---------------------------------------------------------------------------
// Zip reading / appending (pure, no external tool)
// ---------------------------------------------------------------------------

let crcTable

/** Build the CRC-32 table once. */
function crc32Table() {
  if (crcTable !== undefined) return crcTable
  const table = new Int32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value
  }
  crcTable = table
  return table
}

/**
 * CRC-32 of a buffer (the zip flavour).
 * @param {Buffer} buffer
 */
export function crc32(buffer) {
  const table = crc32Table()
  let crc = -1
  for (let index = 0; index < buffer.length; index += 1) {
    crc = table[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ -1) >>> 0
}

/**
 * Locate the end-of-central-directory record.
 * @param {Buffer} buffer
 * @returns {number} Offset, or -1.
 */
function findEocd(buffer) {
  const lowest = Math.max(0, buffer.length - 65_557 - 22)
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === SIG_EOCD) return offset
  }
  return -1
}

/**
 * List the entries of a zip archive by walking its central directory.
 *
 * Only the fields the pipeline needs are decoded; entry data stays untouched.
 *
 * @param {Buffer} buffer
 * @returns {{ entries: Array<{ name: string, method: number, flags: number, crc32: number, compressedSize: number, size: number, localHeaderOffset: number }>, cdOffset: number, cdSize: number, eocdOffset: number, count: number }}
 */
export function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('不是有效的 APK/ZIP：文件太小。')
  }
  const eocdOffset = findEocd(buffer)
  if (eocdOffset < 0) {
    throw new Error('不是有效的 APK/ZIP：找不到中央目录结尾记录。')
  }
  let count = buffer.readUInt16LE(eocdOffset + 10)
  let cdSize = buffer.readUInt32LE(eocdOffset + 12)
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16)
  if (eocdOffset >= 20 && buffer.readUInt32LE(eocdOffset - 20) === SIG_ZIP64_LOCATOR) {
    throw new Error('这个 APK 用了 zip64，无法在本流程里重写；请改用 Gradle 构建。')
  }
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('这个 APK 用了 zip64，无法在本流程里重写；请改用 Gradle 构建。')
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error('APK 的中央目录越界，文件可能被截断。')
  }
  /** @type {Array<{ name: string, method: number, flags: number, crc32: number, compressedSize: number, size: number, localHeaderOffset: number }>} */
  const entries = []
  let offset = cdOffset
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== SIG_CENTRAL) {
      throw new Error(`APK 的中央目录在第 ${index} 条记录处损坏。`)
    }
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    entries.push({
      name: buffer.toString('utf8', offset + 46, offset + 46 + nameLength),
      method: buffer.readUInt16LE(offset + 10),
      flags: buffer.readUInt16LE(offset + 8),
      crc32: buffer.readUInt32LE(offset + 16),
      compressedSize: buffer.readUInt32LE(offset + 20),
      size: buffer.readUInt32LE(offset + 24),
      localHeaderOffset: buffer.readUInt32LE(offset + 42),
    })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return { entries, cdOffset, cdSize, eocdOffset, count }
}

/** Entry names of a zip archive (handy for assertions). */
export function zipEntryNames(buffer) {
  return readZipEntries(buffer).entries.map(entry => entry.name)
}

/** Convert a date to the DOS date/time pair a zip header stores. */
function dosStamp(date) {
  const time = ((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)) & 0xffff
  const day = (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff
  return { time, day }
}

/**
 * Append one entry to a zip archive, keeping every existing byte in place.
 *
 * Existing local headers are not moved, so their recorded offsets stay valid;
 * only the central directory is re-emitted (old records copied verbatim, new
 * record appended) followed by a fresh EOCD. This is what makes the result
 * deterministic and independent of any zip tool's quirks.
 *
 * @param {Buffer} buffer The whole archive.
 * @param {string} entryName Entry path inside the archive, e.g. `classes.dex`.
 * @param {Buffer} data Uncompressed entry payload.
 * @returns {Buffer}
 */
export function addZipEntry(buffer, entryName, data) {
  const name = String(entryName ?? '')
  if (name === '') throw new Error('要写进 APK 的条目名不能为空。')
  if (name.includes('\\') || name.startsWith('/') || name.includes('..')) {
    throw new Error(`条目名不合法：${name}。`)
  }
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const directory = readZipEntries(buffer)
  if (directory.entries.some(entry => entry.name === name)) {
    throw new Error(`APK 里已经存在 ${name}，无法重复写入。`)
  }
  const nameBytes = Buffer.from(name, 'utf8')
  const deflated = deflateRawSync(payload, { level: 9 })
  // Store when deflate does not help (a dex usually compresses a lot).
  const useDeflate = deflated.length < payload.length
  const body = useDeflate ? deflated : payload
  const method = useDeflate ? 8 : 0
  const crc = crc32(payload)
  const stamp = dosStamp(new Date())

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(SIG_LOCAL, 0)
  localHeader.writeUInt16LE(20, 4) // version needed: 2.0
  localHeader.writeUInt16LE(0, 6) // no data descriptor: sizes are known up front
  localHeader.writeUInt16LE(method, 8)
  localHeader.writeUInt16LE(stamp.time, 10)
  localHeader.writeUInt16LE(stamp.day, 12)
  localHeader.writeUInt32LE(crc, 14)
  localHeader.writeUInt32LE(body.length, 18)
  localHeader.writeUInt32LE(payload.length, 22)
  localHeader.writeUInt16LE(nameBytes.length, 26)
  localHeader.writeUInt16LE(0, 28)

  const dataOffset = buffer.length
  const centralHeader = Buffer.alloc(46)
  centralHeader.writeUInt32LE(SIG_CENTRAL, 0)
  centralHeader.writeUInt16LE(20, 4) // version made by: MS-DOS 2.0
  centralHeader.writeUInt16LE(20, 6) // version needed
  centralHeader.writeUInt16LE(0, 8) // flags
  centralHeader.writeUInt16LE(method, 10)
  centralHeader.writeUInt16LE(stamp.time, 12)
  centralHeader.writeUInt16LE(stamp.day, 14)
  centralHeader.writeUInt32LE(crc, 16)
  centralHeader.writeUInt32LE(body.length, 20)
  centralHeader.writeUInt32LE(payload.length, 24)
  centralHeader.writeUInt16LE(nameBytes.length, 28)
  centralHeader.writeUInt16LE(0, 30) // extra length
  centralHeader.writeUInt16LE(0, 32) // comment length
  centralHeader.writeUInt16LE(0, 34) // disk number start
  centralHeader.writeUInt16LE(0, 36) // internal attributes
  centralHeader.writeUInt32LE(0, 38) // external attributes
  centralHeader.writeUInt32LE(dataOffset, 42)

  const existingCentral = buffer.subarray(directory.cdOffset, directory.cdOffset + directory.cdSize)
  const newCentralSize = directory.cdSize + centralHeader.length + nameBytes.length
  const newCentralOffset = dataOffset + localHeader.length + nameBytes.length + body.length

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(directory.count + 1, 8)
  eocd.writeUInt16LE(directory.count + 1, 10)
  eocd.writeUInt32LE(newCentralSize, 12)
  eocd.writeUInt32LE(newCentralOffset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([
    buffer,
    localHeader,
    nameBytes,
    body,
    existingCentral,
    centralHeader,
    nameBytes,
    eocd,
  ])
}

// ---------------------------------------------------------------------------
// Manifest / badging parsing (pure)
// ---------------------------------------------------------------------------

/**
 * Read `package="…"` from an AndroidManifest.xml.
 * @param {unknown} manifestText
 */
export function manifestPackageName(manifestText) {
  const match = /<manifest\b[^>]*\spackage="([^"]+)"/.exec(String(manifestText ?? ''))
  return match === null ? '' : match[1]
}

/** Read the first `android:name` of the launcher activity, if present. */
export function manifestActivityName(manifestText) {
  const match = /<activity\b[^>]*\sandroid:name="([^"]+)"/.exec(String(manifestText ?? ''))
  return match === null ? '' : match[1]
}

/**
 * Expand a manifest activity name (`.MainActivity`) into a component name.
 * @param {string} packageName
 * @param {string} activityName
 */
export function qualifiedActivity(packageName, activityName) {
  const name = String(activityName ?? '').trim()
  if (name === '') return ''
  if (name.startsWith('.')) return `${packageName}${name}`
  if (name.includes('.')) return name
  return `${packageName}.${name}`
}

/**
 * Find a launcher activity that forgot `android:exported`.
 *
 * This is not a link-time error — aapt2 accepts it — but the install then fails
 * with INSTALL_PARSE_FAILED_MANIFEST_MALFORMED on every targetSdk ≥ 31 device,
 * which is a much worse place to discover it.
 *
 * @param {unknown} manifestText
 * @returns {string} The offending activity name, or an empty string.
 */
export function findActivityMissingExported(manifestText) {
  const text = String(manifestText ?? '')
  const chunks = text.split(/<activity\b/).slice(1)
  for (const chunk of chunks) {
    const tagEnd = chunk.indexOf('>')
    if (tagEnd < 0) continue
    const tag = chunk.slice(0, tagEnd)
    // Only look a little past the opening tag: an intent-filter must be inside.
    const body = chunk.slice(tagEnd, tagEnd + 4_000)
    if (!/android\.intent\.category\.LAUNCHER/.test(body)) continue
    if (/android:exported\s*=/.test(tag)) continue
    return /android:name\s*=\s*"([^"]+)"/.exec(tag)?.[1] ?? '(未命名 activity)'
  }
  return ''
}

// ---------------------------------------------------------------------------
// javac strategy (pure)
// ---------------------------------------------------------------------------

/**
 * Which javac flags to try, in order.
 *
 * The default is `-source 8 -target 8 -bootclasspath android.jar` rather than
 * `--release 8`: with `--release`, `java.*` resolves against the JDK's own Java 8
 * signatures, so a JDK-only API (`new java.awt.Color(...)`) compiles happily and
 * only dies on the device. With `-bootclasspath android.jar` the same code is a
 * build error. `--release` stays as the fallback for sources that need a newer
 * language level, and as the only form that makes sense when the caller pins a
 * release.
 *
 * @param {string} [requestedRelease] From settings/call (`''` = auto).
 * @returns {Array<{ style: 'bootclasspath'|'release', release: string, label: string }>}
 */
export function javacStrategies(requestedRelease) {
  const requested = String(requestedRelease ?? '').trim()
  if (requested !== '') {
    return [{ style: 'release', release: requested, label: `--release ${requested}` }]
  }
  return [
    { style: 'bootclasspath', release: '8', label: '-source 8 -target 8（bootclasspath = android.jar）' },
    { style: 'release', release: '11', label: '--release 11' },
    { style: 'release', release: '17', label: '--release 17' },
  ]
}

/**
 * Build the javac argument vector for one strategy.
 *
 * `options.classpath` appends entries after `android.jar`; the Kotlin pass needs
 * it for the second go, where the generated `R` and the classes kotlinc just
 * produced must be visible to javac.
 *
 * @param {{ style: 'bootclasspath'|'release', release: string }} strategy
 * @param {{ androidJar: string, classesDir: string, release?: boolean, classpath?: readonly string[] }} options
 */
export function javacArgs(strategy, options) {
  /** @type {string[]} */
  const args = []
  if (strategy.style === 'bootclasspath') {
    args.push('-source', strategy.release, '-target', strategy.release, '-bootclasspath', options.androidJar)
  } else {
    args.push('--release', strategy.release)
  }
  const extra = Array.isArray(options.classpath)
    ? options.classpath.filter(entry => typeof entry === 'string' && entry.trim() !== '')
    : []
  const classpath = [options.androidJar, ...extra]
    .filter(entry => typeof entry === 'string' && entry.trim() !== '')
    .join(path.delimiter)
  args.push('-Xlint:-options', '-encoding', 'UTF-8', '-classpath', classpath, '-d', options.classesDir)
  if (options.release === true) args.push('-g:none')
  return args
}

/**
 * Parse `aapt2 dump badging` output.
 *
 * Only the fields the plugin reports are decoded; the rest of the output stays
 * available to the caller as the stage's verbatim text.
 *
 * @param {unknown} text
 * @returns {{ packageName: string, versionCode: number, versionName: string, label: string, launchableActivity: string, minSdk: number, targetSdk: number, permissions: string[] }}
 */
export function parseBadging(text) {
  const body = String(text ?? '').replace(/^\uFEFF/, '')
  /** @param {string} source @param {string} key */
  const quoted = (source, key) => {
    const match = new RegExp(`${key}='([^']*)'`).exec(source)
    return match === null ? '' : match[1]
  }
  const packageLine = /^package:\s+(.*)$/m.exec(body)?.[1] ?? ''
  const label = /^application-label:'([^']*)'/m.exec(body)?.[1] ?? ''
  const permissions = [...body.matchAll(/^uses-permission:\s+name='([^']+)'/gm)].map(match => match[1])
  return {
    packageName: quoted(packageLine, 'name'),
    versionCode: clampInt(quoted(packageLine, 'versionCode'), 0, 2_147_483_647, 0),
    versionName: quoted(packageLine, 'versionName'),
    label,
    launchableActivity: /^launchable-activity:\s+name='([^']*)'/m.exec(body)?.[1] ?? '',
    // aapt (v1) prints `sdkVersion:'24'`; aapt2 prints `minSdkVersion:'24'`.
    minSdk: clampInt(/^minSdkVersion:'([^']*)'/m.exec(body)?.[1] ?? /^sdkVersion:'([^']*)'/m.exec(body)?.[1] ?? '', 0, 100, 0),
    targetSdk: clampInt(/^targetSdkVersion:'([^']*)'/m.exec(body)?.[1] ?? '', 0, 100, 0),
    permissions,
  }
}

// ---------------------------------------------------------------------------
// Stage reporting (pure)
// ---------------------------------------------------------------------------

/**
 * One-line summary of a stage list, used in messages and assertions.
 * @param {ReadonlyArray<{ name?: string, ok?: boolean, ms?: number, output?: string }>} stages
 */
export function summarizeStages(stages) {
  const list = Array.isArray(stages) ? stages : []
  const failed = list.find(stage => stage?.ok !== true)
  const totalMs = list.reduce((sum, stage) => sum + (Number.isFinite(stage?.ms) ? Number(stage.ms) : 0), 0)
  return {
    count: list.length,
    ok: failed === undefined,
    failedStage: String(failed?.name ?? ''),
    totalMs,
    lines: list.map(stage => `${String(stage?.name ?? '?')}  ${Number(stage?.ms ?? 0)}ms  ${stage?.ok === true ? '✓' : '✗'}`),
  }
}

/** What each stage failing means for the user, and what to do about it. */
const STAGE_HINTS = {
  prepare: {
    summary: '构建工具不齐全。',
    hint: '按提示补装缺少的组件（build-tools / platforms / JDK），或在设置里指定路径。',
  },
  'aapt2-compile': {
    summary: '资源编译失败（aapt2 compile）。',
    hint: '检查 res/ 下的 XML 是否合法、图片是否损坏，资源文件名只能用 a-z0-9_ 和点。',
  },
  'aapt2-link': {
    summary: '资源链接失败（aapt2 link）。',
    hint: '检查 AndroidManifest.xml 的包名与 @string/@layout/@drawable 引用是否都存在，minSdk 是否与所用属性匹配。',
  },
  javac: {
    summary: 'Java 编译失败（javac）。',
    hint: '按上面的行号修正源码；如果源码用了较新的语法，在设置里把 javaRelease 调高（11 或 17）再试。',
  },
  d8: {
    summary: '字节码转换失败（d8）。',
    hint: '常见原因是 class 文件版本与 minSdk 不匹配，或引用了 android.jar 里没有的 API。',
  },
  package: {
    summary: '把 classes.dex 写进 APK 失败。',
    hint: '确认 build/ 目录可写、没有被其他进程占用，然后重试。',
  },
  zipalign: {
    summary: 'APK 对齐失败（zipalign）。',
    hint: '确认 build-tools 完整（zipalign.exe 存在），删掉 build/ 后重试。',
  },
  keytool: {
    summary: '生成调试证书失败（keytool）。',
    hint: '确认 JDK 完整（keytool.exe 存在）；也可以手动放一个 debug.keystore 到提示的路径。',
  },
  sign: {
    summary: 'APK 签名失败（apksigner）。',
    hint: '检查 keystore 是否存在、口令是否为 android、别名是否为 androiddebugkey。',
  },
  verify: {
    summary: 'APK 签名校验失败（apksigner verify）。',
    hint: '签名产物不可信，通常是上一步没有真正签好；删掉 build/ 后重试。',
  },
  badging: {
    summary: '读取 APK 清单失败（aapt2 dump badging）。',
    hint: 'APK 可能已损坏；删掉 build/ 后重试。',
  },
}

/**
 * Pull the most useful line out of verbatim tool output.
 * @param {unknown} detail
 * @param {number} [limit]
 */
export function firstErrorLine(detail, limit = 200) {
  const lines = String(detail ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
    .filter(line => !line.startsWith('命令：') && !line.startsWith('退出码：') && !line.startsWith('原因：') && !line.startsWith('$ '))
  const errorish = lines.find(line => /\b(?:error|failed|failure|cannot|exception|invalid|missing|not found|unexpected|denied)\b/i.test(line))
  return oneLine(errorish ?? lines[0] ?? '', limit)
}

/**
 * Turn a failed stage into a Chinese sentence the user can act on.
 * @param {string} stage
 * @param {unknown} detail
 */
export function classifyQuickFailure(stage, detail) {
  const name = String(stage ?? '')
  const known = STAGE_HINTS[name] ?? { summary: '构建失败。', hint: '看 stages 里这一阶段的原始输出定位问题。' }
  const line = firstErrorLine(detail)
  const message = line === ''
    ? `${known.summary}${known.hint}`
    : `${known.summary}${line}。${known.hint}`
  return { stage: name, summary: known.summary, detailLine: line, hint: known.hint, message }
}

// ---------------------------------------------------------------------------
// Toolchain resolution (pure parts)
// ---------------------------------------------------------------------------

/**
 * Pick the build-tools directory that can actually run this pipeline.
 *
 * `env.js` returns them newest-first; newest is not automatically usable (a
 * partially downloaded directory can exist), so prefer the first entry that has
 * every binary the pipeline needs.
 *
 * @param {ReadonlyArray<{ id?: string, path?: string, aapt2?: string, d8?: string, apksigner?: string, zipalign?: string }>} buildTools
 */
export function pickBuildTools(buildTools) {
  const list = Array.isArray(buildTools) ? buildTools : []
  const complete = list.find(entry => entry?.aapt2 && entry?.d8 && entry?.apksigner && entry?.zipalign)
  return complete ?? list[0]
}

/**
 * Pick the `android.jar` to compile against.
 *
 * Exact target match first (an app compiled against android-36 with a 35 target
 * still links, but the API surface should match the target), then the newest
 * installed platform — the contract requires falling back to 36 when 35 is gone.
 *
 * @param {ReadonlyArray<{ id?: string, apiLevel?: number, androidJar?: string }>} platforms
 * @param {number} targetSdk
 */
export function pickAndroidJar(platforms, targetSdk) {
  const usable = (Array.isArray(platforms) ? platforms : []).filter(entry => typeof entry?.androidJar === 'string' && entry.androidJar !== '')
  const exact = usable.find(entry => entry.apiLevel === targetSdk)
  return exact ?? usable[0]
}

/**
 * Where the plugin keeps its own debug keystore.
 *
 * Derived from the settings document's directory so both stay in
 * `<DSH_HOME>/android-forge/` even when DSH_HOME is relocated.
 */
export function defaultKeystorePath() {
  return path.join(path.dirname(defaultSettingsPath()), 'debug.keystore')
}

/**
 * Resolve the signing keystore: the configured one wins, otherwise the plugin's
 * own debug keystore (created on demand).
 * @param {{ build?: { keystore?: string } }} config
 */
export function resolveKeystore(config) {
  const configured = typeof config?.build?.keystore === 'string' ? config.build.keystore.trim() : ''
  if (configured !== '') return { path: configured, owned: false }
  return { path: defaultKeystorePath(), owned: true }
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

/**
 * Recursively list files below a directory, bounded in depth and count.
 *
 * Shared with `gradle.js`, which needs the same walk to find build outputs.
 *
 * @param {string} root
 * @param {{ maxDepth?: number, maxEntries?: number, skip?: string[] }} [options]
 * @returns {Promise<string[]>} Absolute file paths.
 */
export async function walkFiles(root, options = {}) {
  const maxDepth = clampInt(options.maxDepth, 1, 16, 8)
  const maxEntries = clampInt(options.maxEntries, 1, 50_000, 6_000)
  const skip = new Set(options.skip ?? ['node_modules', '.git', '.gradle', '.idea', 'build'])
  /** @type {Array<{ dir: string, depth: number }>} */
  const queue = [{ dir: root, depth: 0 }]
  /** @type {string[]} */
  const files = []
  while (queue.length > 0 && files.length < maxEntries) {
    const current = queue.shift()
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files.length >= maxEntries) break
      const full = path.join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (current.depth + 1 <= maxDepth && !skip.has(entry.name)) queue.push({ dir: full, depth: current.depth + 1 })
      } else if (entry.isFile()) {
        files.push(full)
      }
    }
  }
  return files
}

/** True when a path exists and is a file. */
async function isFile(target) {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}

/** True when a path exists and is a directory. */
async function isDirectory(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

/** Environment for JVM-based tools: English diagnostics, UTF-8, explicit JDK. */
function jvmEnv(javaHome) {
  /** @type {Record<string, string>} */
  const env = { ...JAVA_ENV }
  if (typeof javaHome === 'string' && javaHome !== '') env.JAVA_HOME = javaHome
  return env
}

/** Render an argv for the log so the user can paste it into a shell. */
export function formatCommandLine(command, args) {
  const parts = [command, ...(Array.isArray(args) ? args : [])].map(part => {
    const text = String(part ?? '')
    return /[\s"&|<>^()]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
  })
  return parts.join(' ')
}

/**
 * Run one tool and turn a non-zero exit into a message with verbatim output.
 * @param {string} command
 * @param {string[]} args
 * @param {{
 *   cwd?: string, env?: Record<string, string>, timeoutMs?: number,
 *   signal?: AbortSignal, maxOutputChars?: number,
 * }} options
 * @returns {Promise<{ ok: true, stdout: string, stderr: string, text: string, code: number | null, durationMs: number }>}
 */
async function runTool(command, args, options) {
  const result = await runProcess(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    maxOutputChars: options.maxOutputChars ?? 200_000,
    mustSucceed: false,
    // Verbatim on purpose: a compiler error line is the whole diagnostic.
    raw: true,
  })
  const stdout = result.stdout.trim()
  const stderr = result.stderr.trim()
  const text = [stdout, stderr].filter(part => part !== '').join('\n')
  if (!result.ok) {
    const reason = result.timedOut
      ? `超时（${result.durationMs}ms）`
      : result.cancelled
        ? '被取消'
        : `退出码 ${result.code ?? result.signal ?? '未知'}`
    throw new Error(`命令：${formatCommandLine(command, args)}\n原因：${reason}\n${text}`)
  }
  return { ok: true, stdout, stderr, text, code: result.code, durationMs: result.durationMs }
}

/** Write a file after making sure its directory exists. */
async function writeFileSafe(target, data) {
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, data)
  return target
}

/**
 * javac/d8 `@argfile` gotcha: a backslash starts an escape sequence on Windows,
 * so paths inside an argument file must use forward slashes.
 * @param {string} raw
 */
export function argFilePath(raw) {
  return String(raw ?? '').replace(/\\/g, '/')
}

/**
 * Decide between passing file paths on the command line and writing an
 * argument file. Short lists stay on argv because that avoids the argfile
 * encoding quirk (javac decodes an argfile with the console charset, which is
 * not UTF-8 on a Chinese Windows).
 *
 * @param {ReadonlyArray<string>} files Absolute paths.
 * @param {string} cwd Working directory the tool runs in.
 * @param {number} [limit] Character budget for argv.
 * @returns {{ mode: 'argv', args: string[] } | { mode: 'argfile', args: string[], content: string }}
 */
export function planFileArgs(files, cwd, limit = 20_000) {
  const relative = files.map(file => argFilePath(path.relative(cwd, file)))
  const direct = relative.join(' ')
  if (direct.length <= limit) return { mode: 'argv', args: relative }
  return { mode: 'argfile', args: [], content: `${relative.join('\n')}\n` }
}

// ---------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------

/**
 * Create the no-Gradle APK builder.
 *
 * @param {{
 *   env: { probe: (options?: { refresh?: boolean }) => Promise<any> },
 *   settings: { get: () => any },
 *   tasks: { start: Function, wait: Function },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} options
 */
export function createQuickBuilder(options) {
  const { env, settings, tasks } = options
  const logger = options.logger ?? {}
  /**
   * Kotlin toolchain, created on first use. A Java-only project never pays for
   * it, and a Kotlin project reuses the same instance (and its install cache)
   * across builds.
   */
  let kotlinToolchain

  /** The lazy Kotlin toolchain for this builder instance. */
  function kotlin() {
    if (kotlinToolchain === undefined) {
      kotlinToolchain = createKotlinToolchain({ settings, env, logger })
    }
    return kotlinToolchain
  }

  /**
   * Resolve everything the pipeline needs from one environment report.
   *
   * @param {any} report `env.probe()` result.
   * @param {any} config Settings snapshot.
   * @param {{ targetSdk?: number }} [overrides]
   */
  function resolveToolset(report, config, overrides = {}) {
    const targetSdk = clampInt(overrides.targetSdk, 1, 100, clampInt(config?.build?.targetSdk, 1, 100, 35))
    const buildTool = pickBuildTools(report?.sdk?.buildTools)
    const platform = pickAndroidJar(report?.sdk?.platforms, targetSdk)
    const java = report?.java ?? {}
    const keystore = resolveKeystore(config)
    /** @type {Array<{ code: string, message: string, fix: string }>} */
    const problems = []
    if (buildTool === undefined) {
      problems.push({
        code: 'build-tools/missing',
        message: '没有安装 build-tools。',
        fix: '运行 android_sdk（action=install，packages=["build-tools;35.0.0"]）。',
      })
    } else {
      if (!buildTool.aapt2) problems.push({ code: 'build-tools/aapt2', message: `build-tools ${buildTool.id} 里没有 aapt2。`, fix: '重装这个 build-tools 版本。' })
      if (!buildTool.d8) problems.push({ code: 'build-tools/d8', message: `build-tools ${buildTool.id} 里没有 d8。`, fix: '重装这个 build-tools 版本。' })
      if (!buildTool.zipalign) problems.push({ code: 'build-tools/zipalign', message: `build-tools ${buildTool.id} 里没有 zipalign。`, fix: '重装这个 build-tools 版本。' })
      if (!buildTool.apksigner) problems.push({ code: 'build-tools/apksigner', message: `build-tools ${buildTool.id} 里没有 apksigner。`, fix: '重装这个 build-tools 版本。' })
    }
    if (platform === undefined) {
      problems.push({
        code: 'platforms/missing',
        message: '没有可用的 Android 平台（android.jar）。',
        fix: '运行 android_sdk（action=install，packages=["platforms;android-35"]）。',
      })
    }
    if (java?.valid !== true) {
      problems.push({
        code: 'java/missing',
        message: '没有找到 JDK（javac）。',
        fix: '安装 JDK 17 或更高版本，或在设置里填写 Java Home。',
      })
    } else {
      if (!java.javac) problems.push({ code: 'java/javac', message: 'JDK 里没有 javac。', fix: '换成完整的 JDK（不是 JRE），或在设置里改 Java Home。' })
      if (!java.keytool) problems.push({ code: 'java/keytool', message: 'JDK 里没有 keytool，无法生成调试证书。', fix: '换成完整的 JDK，或在设置里指定 build.keystore。' })
    }
    // A configured keystore is used as-is: this pipeline has no password fields
    // in settings, so it can only sign with the fixed debug credentials. Say so
    // once rather than failing later with an opaque apksigner error.
    const notes = keystore.owned
      ? []
      : [`签名使用配置的 keystore ${keystore.path}，口令按调试约定固定为 android/android、别名 androiddebugkey。`]
    return {
      aapt2: buildTool?.aapt2 ?? '',
      d8: buildTool?.d8 ?? '',
      zipalign: buildTool?.zipalign ?? '',
      apksigner: buildTool?.apksigner ?? '',
      buildToolsId: buildTool?.id ?? '',
      buildToolsPath: buildTool?.path ?? '',
      androidJar: platform?.androidJar ?? '',
      platformId: platform?.id ?? '',
      javac: java?.javac ?? '',
      jar: java?.jar ?? '',
      keytool: java?.keytool ?? '',
      java: java?.java ?? '',
      javaHome: java?.home ?? '',
      javaVersion: java?.version ?? '',
      keystore: keystore.path,
      keystoreOwned: keystore.owned,
      problems,
      notes,
    }
  }

  /** True when a resolved toolset can run the pipeline. */
  function toolsetUsable(toolset) {
    return toolset.aapt2 !== '' && toolset.d8 !== '' && toolset.zipalign !== '' && toolset.apksigner !== ''
      && toolset.androidJar !== '' && toolset.javac !== ''
  }

  return {
    /**
     * Report whether this machine can build an APK without Gradle.
     * @returns {Promise<{ ok: boolean, aapt2: string, javac: string, d8: string, apksigner: string, zipalign: string, jar: string, androidJar: string, keystore: string, keystoreOwned: boolean, buildTools: string, platform: string, javaVersion: string, problems: Array<{ code: string, message: string, fix: string }>, notes: string[] }>}
     */
    async probe() {
      const report = await env.probe()
      const toolset = resolveToolset(report, settings.get())
      return {
        ok: toolsetUsable(toolset) && toolset.problems.length === 0,
        aapt2: toolset.aapt2,
        javac: toolset.javac,
        d8: toolset.d8,
        apksigner: toolset.apksigner,
        zipalign: toolset.zipalign,
        jar: toolset.jar,
        keytool: toolset.keytool,
        androidJar: toolset.androidJar,
        buildTools: toolset.buildToolsId,
        platform: toolset.platformId,
        javaVersion: toolset.javaVersion,
        keystore: toolset.keystore,
        keystoreOwned: toolset.keystoreOwned,
        problems: toolset.problems,
        notes: toolset.notes,
      }
    },

    /**
     * Build an installable, signed APK from a `quick` project directory.
     *
     * `mode: 'release'` only drops debug info (`javac -g:none`, `d8 --release`);
     * the APK is still signed with the debug certificate, because a release
     * keystore is the user's to provide.
     *
     * `label` is accepted for interface parity with the scaffold call but is not
     * applied here: aapt2 has no flag to rewrite the application label, so the
     * manifest (and its `@string/app_name`) stays the source of truth.
     *
     * `packageName` changes the applicationId only (`aapt2 --rename-manifest-package`):
     * the Java package and the generated `R` keep their original name, exactly
     * like AGP's `namespace` vs `applicationId`.
     *
     * Kotlin (`.kt` under the quick source dirs) is compiled too: Java and
     * `R.java` first, then `kotlinc`, then Java again when both languages are
     * present. `kotlin: false` refuses a project that has Kotlin sources instead
     * of silently producing an APK without them; `kotlinVersion` pins which
     * compiler release the first build downloads.
     *
     * @param {{
     *   projectDir: string, outApk?: string, mode?: 'debug'|'release',
     *   minSdk?: number, targetSdk?: number, versionCode?: number, versionName?: string,
     *   packageName?: string, activity?: string,
     *   label?: string,
     *   keystore?: string, keystorePass?: string, keyPass?: string, keystoreAlias?: string,
     *   javaRelease?: string,
     *   kotlin?: boolean, kotlinVersion?: string,
     *   wait?: boolean, background?: boolean, timeoutMs?: number, signal?: AbortSignal,
     * }} [input]
     * @returns {Promise<{
     *   ok: boolean, apkPath: string, stages: Array<{ name: string, ok: boolean, ms: number, output: string }>,
     *   durationMs: number, message: string, taskId?: string, packageName?: string,
     *   activity?: string, apkBytes?: number, failedStage?: string, notes?: string[],
     * }>}
     */
    async build(input = {}) {
      const projectDir = path.resolve(String(input?.projectDir ?? '.') )
      const config = settings.get()
      const timeoutMs = clampInt(input?.timeoutMs, 10_000, 3_600_000, QUICK_BUILD_TIMEOUT_MS)
      const title = `构建 APK（quick）：${path.basename(projectDir)}`
      /** @type {any} */
      let captured

      const task = tasks.start({
        kind: 'build-quick',
        title,
        run: async control => {
          captured = await runBuild(input, projectDir, control, { startedAt: Date.now(), timeoutMs })
          if (captured.ok !== true) {
            // The task has to end red when the build failed; the structured
            // result is kept in `captured` so `build()` can still return it.
            throw new Error(captured.message)
          }
          return captured
        },
      })

      if (input?.background === true) {
        return {
          ok: true,
          apkPath: '',
          stages: [],
          durationMs: 0,
          taskId: task.id,
          message: '构建已开始，用 android_task（action=get）查看进度；完成后会自动出现在任务列表里。',
        }
      }
      if (input?.wait === false) {
        return { ok: true, apkPath: '', stages: [], durationMs: 0, taskId: task.id, message: '构建已开始（未等待结果）。' }
      }

      const view = await tasks.wait(task.id, { timeoutMs, signal: input?.signal })
      if (view === undefined) {
        return { ok: false, apkPath: '', stages: [], durationMs: 0, taskId: task.id, message: '构建任务丢失（可能已被清理），请重试。' }
      }
      if (view.timedOut === true) {
        tasks.cancel?.(task.id)
        return {
          ok: false,
          apkPath: '',
          stages: captured?.stages ?? [],
          durationMs: Date.now() - (view.startedAt ?? Date.now()),
          taskId: task.id,
          failedStage: captured?.failedStage ?? '',
          message: `构建超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已取消。可以调大 timeoutMs，或先排查 build-tools 是否卡住。`,
        }
      }
      if (view.status === 'cancelled') {
        return {
          ok: false,
          apkPath: '',
          stages: captured?.stages ?? [],
          durationMs: view.durationMs ?? 0,
          taskId: task.id,
          message: '构建已取消。',
        }
      }
      if (captured !== undefined) return { ...captured, taskId: task.id }
      return {
        ok: false,
        apkPath: '',
        stages: [],
        durationMs: view.durationMs ?? 0,
        taskId: task.id,
        message: view.error === '' ? '构建失败。' : `构建失败：${view.error}`,
      }
    },

    /** Exposed so the tool layer can show the same resolution the build uses. */
    resolveToolset,

    /** Restore a missing-dir case with a Chinese message instead of an ENOENT. */
    async _assertDir(dir) {
      if (!(await isDirectory(dir))) throw new Error(`工程目录不存在：${dir}`)
    },
  }

  /**
   * Run the pipeline and return a structured result. Never throws for a build
   * failure — the stage list is the point of the result.
   *
   * @param {any} input
   * @param {string} projectDir
   * @param {any} control Task controller from `tasks.start`.
   * @param {{ startedAt: number, timeoutMs: number }} budget
   * @returns {Promise<any>}
   */
  async function runBuild(input, projectDir, control, budget) {
    const startedAt = budget.startedAt
    const deadline = startedAt + budget.timeoutMs
    /** @type {Array<{ name: string, ok: boolean, ms: number, output: string }>} */
    const stages = []
    /**
     * Extra program inputs `d8` must dex besides `build/classes` — in practice
     * the Kotlin stdlib jar, which `kotlinc` does not put in its output.
     * @type {string[]}
     */
    const kotlinRuntimeJars = []

    // One abort path for both the task's cancel button and a caller-supplied
    // signal, so cancelling kills the running tool instead of waiting it out.
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    control?.signal?.addEventListener?.('abort', onAbort, { once: true })
    input?.signal?.addEventListener?.('abort', onAbort, { once: true })

    /** Remaining time for one stage, never above the stage's own ceiling. */
    const stageTimeout = ceiling => Math.max(5_000, Math.min(ceiling, deadline - Date.now()))

    /** Run one stage, recording `{ name, ok, ms, output }`. */
    async function stage(name, percent, body) {
      control?.progress?.(percent, `正在${name}`)
      control?.log?.(`[${name}] 开始`)
      const stageStartedAt = Date.now()
      try {
        // Checked inside the stage so an exhausted budget is reported as that
        // stage's failure rather than as an anonymous abort.
        if (Date.now() > deadline) {
          throw new Error(`已达到总时限（${Math.round(budget.timeoutMs / 1000)} 秒），未开始这一步。`)
        }
        const output = await body()
        const entry = { name, ok: true, ms: Date.now() - stageStartedAt, output: clip(String(output ?? ''), STAGE_OUTPUT_LIMIT) }
        stages.push(entry)
        control?.log?.(`[${name}] 完成 ${entry.ms}ms`)
        return entry
      } catch (error) {
        const detail = String(/** @type {any} */ (error)?.message ?? error)
        const entry = { name, ok: false, ms: Date.now() - stageStartedAt, output: clip(detail, STAGE_OUTPUT_LIMIT) }
        stages.push(entry)
        control?.log?.(`[${name}] 失败 ${entry.ms}ms`)
        if (detail !== '') control?.log?.(detail)
        const failure = classifyQuickFailure(name, detail)
        const result = {
          ok: false,
          apkPath: '',
          stages,
          durationMs: Date.now() - startedAt,
          failedStage: name,
          message: failure.message,
        }
        throw Object.assign(new Error(failure.message), { buildResult: result })
      }
    }

    /** Wrap a thrown stage error so `runBuild` can return the structured result. */
    const toResult = error => {
      if (/** @type {any} */ (error)?.buildResult !== undefined) return /** @type {any} */ (error).buildResult
      const detail = String(/** @type {any} */ (error)?.message ?? error)
      return {
        ok: false,
        apkPath: '',
        stages,
        durationMs: Date.now() - startedAt,
        failedStage: stages.find(entry => entry.ok !== true)?.name ?? 'prepare',
        message: classifyQuickFailure(stages.find(entry => entry.ok !== true)?.name ?? 'prepare', detail).message,
      }
    }

    try {
      if (!(await isDirectory(projectDir))) {
        const message = `工程目录不存在：${projectDir}。先创建工程（android_build action=scaffold）或改正路径。`
        stages.push({ name: 'prepare', ok: false, ms: 0, output: message })
        return { ok: false, apkPath: '', stages, durationMs: Date.now() - startedAt, failedStage: 'prepare', message }
      }

      const config = settings.get()
      const mode = input?.mode === 'release' ? 'release' : 'debug'
      const targetSdk = clampInt(input?.targetSdk, 1, 100, clampInt(config?.build?.targetSdk, 1, 100, 35))
      const minSdk = clampInt(input?.minSdk, 1, targetSdk, clampInt(config?.build?.minSdk, 1, 100, 24))
      const versionCode = clampInt(input?.versionCode, 1, 2_147_483_647, 1)
      const versionName = typeof input?.versionName === 'string' && input.versionName.trim() !== ''
        ? input.versionName.trim()
        : '1.0'
      const buildDir = path.join(projectDir, 'build')
      const manifestPath = path.join(projectDir, 'AndroidManifest.xml')
      // Read once: the prepare stage validates it, the link stage passes the path.
      const manifestText = (await isFile(manifestPath)) ? await readFile(manifestPath, 'utf8') : ''

      /** @type {any} */
      let toolset
      /** @type {Buffer} */
      let baseApk
      let resZip = ''
      // The manifest can override the SDK levels the caller asked for (aapt2's
      // --min-sdk-version is ignored when <uses-sdk> exists), so the values the
      // dexer and the signer use come from the *linked* APK, not from the input.
      let effectiveMinSdk = minSdk
      let effectiveTargetSdk = targetSdk

      await stage('prepare', 5, async () => {
        const report = await env.probe()
        toolset = resolveToolset(report, config, { targetSdk })
        if (input?.keystore !== undefined) toolset.keystore = path.resolve(String(input.keystore))
        if (toolset.problems.length > 0) {
          const lines = toolset.problems.map(problem => `- ${problem.message}${problem.fix === '' ? '' : ` ${problem.fix}`}`)
          throw new Error(`构建工具不齐全：\n${lines.join('\n')}`)
        }
        if (manifestText === '') {
          throw new Error(`工程里没有 AndroidManifest.xml：${manifestPath}。quick 工程必须有清单文件（包名写在里面）。`)
        }
        const missingExported = findActivityMissingExported(manifestText)
        if (missingExported !== '' && targetSdk >= 31) {
          // aapt2 links this happily; the device then refuses to install it.
          throw new Error(
            `启动 Activity ${missingExported} 没有写 android:exported="true"。targetSdk ≥ 31 时这样的 APK 装不上（INSTALL_PARSE_FAILED_MANIFEST_MALFORMED）。在 AndroidManifest.xml 的 <activity> 上加 android:exported="true" 再重试。`,
          )
        }
        await rm(buildDir, { recursive: true, force: true })
        for (const sub of ['gen', 'classes', 'dex']) await mkdir(path.join(buildDir, sub), { recursive: true })
        return [
          `build-tools: ${toolset.buildToolsId}（${toolset.buildToolsPath}）`,
          `android.jar: ${toolset.androidJar}`,
          `javac: ${toolset.javac}`,
          `keystore: ${toolset.keystore}`,
          `minSdk=${minSdk} targetSdk=${targetSdk} versionCode=${versionCode} versionName=${versionName} mode=${mode}`,
        ].join('\n')
      })

      const resDir = path.join(projectDir, 'res')
      const resFiles = (await isDirectory(resDir)) ? await walkFiles(resDir, { maxDepth: 8, skip: [] }) : []
      resZip = path.join(buildDir, 'res.zip')

      await stage('aapt2-compile', 15, async () => {
        if (resFiles.length === 0) return '没有 res/ 目录或里面没有文件，跳过资源编译。'
        const result = await runTool(toolset.aapt2, ['compile', '--dir', resDir, '-o', resZip], {
          timeoutMs: stageTimeout(120_000),
          signal: controller.signal,
        })
        return `${resFiles.length} 个资源文件\n${result.text}`.trim()
      })

      const manifestPackage = manifestPackageName(manifestText)
      const requestedPackage = typeof input?.packageName === 'string' ? input.packageName.trim() : ''

      await stage('aapt2-link', 30, async () => {
        const baseApkPath = path.join(buildDir, 'base.apk')
        const genDir = path.join(buildDir, 'gen')
        const args = [
          'link',
          '-o', baseApkPath,
          '-I', toolset.androidJar,
          '--manifest', manifestPath,
          '--java', genDir,
          '--min-sdk-version', String(minSdk),
          '--target-sdk-version', String(targetSdk),
          '--version-code', String(versionCode),
          '--version-name', versionName,
          '--auto-add-overlay',
        ]
        if (requestedPackage !== '' && requestedPackage !== manifestPackage) {
          args.push('--rename-manifest-package', requestedPackage)
        }
        // A debug quick build must be debuggable: `run-as`, jdb attach, heap
        // dumps and method traces all depend on it. aapt2 writes the flag into
        // the linked manifest for us.
        if (mode === 'debug') args.push('--debug-mode')
        if (resFiles.length > 0) args.push(resZip)
        const result = await runTool(toolset.aapt2, args, {
          cwd: projectDir,
          timeoutMs: stageTimeout(120_000),
          signal: controller.signal,
        })
        const rJava = (await walkFiles(genDir, { maxDepth: 12, skip: [] })).filter(file => path.basename(file) === 'R.java')
        if (rJava.length === 0) {
          throw new Error(`aapt2 link 跑完了但没有生成 R.java（查找目录 ${genDir}）。检查清单里的包名是否合法。`)
        }
        baseApk = await readFile(baseApkPath)
        // Read back what aapt2 actually encoded: the manifest wins over the
        // --min-sdk-version/--target-sdk-version flags (spike §1.4), and the
        // dexer plus the signer must agree with the APK, not with the request.
        let linkedNote = ''
        try {
          const dump = await runTool(toolset.aapt2, ['dump', 'badging', baseApkPath], {
            timeoutMs: stageTimeout(30_000),
            signal: controller.signal,
          })
          const linked = parseBadging(dump.stdout)
          if (linked.minSdk > 0) effectiveMinSdk = linked.minSdk
          if (linked.targetSdk > 0) effectiveTargetSdk = linked.targetSdk
          if (effectiveMinSdk !== minSdk || effectiveTargetSdk !== targetSdk) {
            linkedNote = `清单覆盖了构建参数：minSdk ${minSdk}→${effectiveMinSdk}，targetSdk ${targetSdk}→${effectiveTargetSdk}（aapt2 以清单为准）`
          }
        } catch {
          // A badging failure here is not fatal: the flags we passed still ran.
          linkedNote = '读不回 APK 的 SDK 信息，继续使用构建参数。'
        }
        return [
          manifestPackage === '' ? '' : `包名 ${manifestPackage}`,
          `R.java: ${rJava[0]}`,
          `base.apk: ${formatBytes(baseApk.length)}`,
          `sdk: minSdk=${effectiveMinSdk} targetSdk=${effectiveTargetSdk}`,
          linkedNote,
          result.text,
        ].filter(line => line !== '').join('\n')
      })

      await stage('javac', 45, async () => {
        /** @type {string[]} */
        const javaSources = []
        /** @type {string[]} */
        const kotlinSources = []
        for (const sub of QUICK_SOURCE_DIRS) {
          const dir = path.join(projectDir, sub)
          if (!(await isDirectory(dir))) continue
          const found = await walkFiles(dir, { maxDepth: 12, skip: [] })
          for (const file of found) {
            const lower = file.toLowerCase()
            if (lower.endsWith('.java')) javaSources.push(file)
            else if (lower.endsWith('.kt')) kotlinSources.push(file)
          }
        }
        if (javaSources.length === 0 && kotlinSources.length === 0) {
          throw new Error(`工程里没有源码：${QUICK_SOURCE_DIRS.map(dir => `${dir}/`).join(' 与 ')} 下都没有 .java 或 .kt 文件。`)
        }
        // A Kotlin project that "builds" without its Kotlin code is worse than a
        // failure, so `kotlin: false` is an error, not a silent skip.
        if (kotlinSources.length > 0 && input?.kotlin === false) {
          throw new Error(
            `工程里有 ${kotlinSources.length} 个 Kotlin 源文件，但这次构建传了 kotlin:false。`
            + 'quick 构建必须编译 Kotlin 才能产出可用的 APK；请去掉 kotlin:false，或改用只有 Java 的工程。',
          )
        }
        const rJavaFiles = (await walkFiles(path.join(buildDir, 'gen'), { maxDepth: 12, skip: [] }))
          .filter(file => path.basename(file) === 'R.java')
        const classesDir = path.join(buildDir, 'classes')
        const requested = typeof input?.javaRelease === 'string' && input.javaRelease.trim() !== ''
          ? input.javaRelease.trim()
          : (typeof config?.build?.javaRelease === 'string' ? config.build.javaRelease.trim() : '')
        const strategies = javacStrategies(requested)

        /**
         * One javac pass.
         * `files` is what to compile; `extraClasspath` is what the pass must see
         * besides `android.jar` (the post-Kotlin pass uses `build/classes`).
         * @param {string[]} files
         * @param {string[]} [extraClasspath]
         * @returns {Promise<{ strategy: string, classCount: number, text: string }>}
         */
        const runJavacPass = async (files, extraClasspath = []) => {
          /** @type {string[]} */
          const attempts = []
          for (const [index, strategy] of strategies.entries()) {
            const args = javacArgs(strategy, {
              androidJar: toolset.androidJar,
              classesDir,
              release: mode === 'release',
              classpath: extraClasspath,
            })
            const plan = planFileArgs(files, projectDir)
            const argsFile = path.join(buildDir, 'sources.txt')
            const runArgs = plan.mode === 'argfile'
              ? [...args, `@${argFilePath(argsFile)}`]
              : [...args, ...plan.args]
            if (plan.mode === 'argfile') await writeFileSafe(argsFile, plan.content)
            try {
              const result = await runTool(toolset.javac, runArgs, {
                cwd: projectDir,
                env: jvmEnv(toolset.javaHome),
                timeoutMs: stageTimeout(180_000),
                signal: controller.signal,
              })
              const classCount = (await walkFiles(classesDir, { maxDepth: 12, skip: [] })).filter(file => file.endsWith('.class')).length
              if (classCount === 0) throw new Error('javac 没有产生任何 .class 文件。')
              return { strategy: strategy.label, classCount, text: result.text }
            } catch (error) {
              const detail = String(/** @type {any} */ (error)?.message ?? error)
              attempts.push(`${strategy.label} 失败：${firstErrorLine(detail, 160)}`)
              // Only a rejected release level is worth retrying with the next
              // strategy; a genuine compile error is the same at every level.
              const strategyRejected = /(?:invalid (?:source|target) release|release version \d+ not supported|not supported in -source|source release \d+|bootclasspath|is not a valid option)/i.test(detail)
              if (!strategyRejected || index === strategies.length - 1) {
                throw new Error(`${attempts.join('\n')}\n\n${detail}`)
              }
            }
          }
          throw new Error(attempts.join('\n'))
        }

        /** One line per compiler pass, then the verbatim tool output. */
        const summaries = []
        const outputs = []
        const kotlinSourcesPresent = kotlinSources.length > 0
        let kotlincVersion = ''

        if (!kotlinSourcesPresent) {
          // Java only: exactly the historical single pass.
          const pass = await runJavacPass([...javaSources, ...rJavaFiles])
          summaries.push(`Java：${javaSources.length} 个源文件 + ${rJavaFiles.length} 个 R.java（${pass.strategy}）→ ${pass.classCount} 个 class`)
          outputs.push(pass.text)
        } else {
          // 1. `R.java` first. Kotlin needs `R`, and `R` never depends on user
          //    code, so this pass cannot fail because of a language mix.
          if (rJavaFiles.length > 0) {
            const pass = await runJavacPass(rJavaFiles)
            summaries.push(`R.java：${rJavaFiles.length} 个源文件（${pass.strategy}）→ ${pass.classCount} 个 class`)
            if (pass.text !== '') outputs.push(pass.text)
          }

          // 2. Kotlin, before the user's Java. The Java sources are handed to
          //    kotlinc as well (it parses them for resolution but does not
          //    compile them), so Kotlin may reference Java classes. Java is
          //    compiled afterwards, which is what lets Java reference Kotlin —
          //    compiling Java first would make that direction impossible.
          const requestedKotlin = typeof input?.kotlinVersion === 'string' && input.kotlinVersion.trim() !== ''
            ? input.kotlinVersion.trim()
            : DEFAULT_KOTLIN_VERSION
          control?.log?.(`[javac] 正在准备 Kotlin 编译器 ${requestedKotlin}（第一次构建会下载，之后复用）`)
          const compiler = await kotlin().ensureCompiler({ version: requestedKotlin, signal: controller.signal })
          if (compiler.ok !== true) {
            throw new Error(
              `${compiler.message}\n`
              + 'Kotlin 编译器只在第一次构建时下载；请检查网络后重试，或先把编译器装到工具链目录。',
            )
          }
          kotlincVersion = compiler.version
          // `classCount` is counted inside `outDir`, which already holds the R
          // classes from step 1; the Kotlin contribution is the difference.
          const classesBeforeKotlin = (await walkFiles(classesDir, { maxDepth: 12, skip: [] })).filter(file => file.endsWith('.class')).length
          const compiled = await kotlin().compile({
            sources: [...kotlinSources, ...javaSources],
            outDir: classesDir,
            androidJar: toolset.androidJar,
            classpath: [classesDir],
            jvmTarget: '1.8',
            cwd: projectDir,
            timeoutMs: stageTimeout(240_000),
            signal: controller.signal,
          })
          if (compiled.ok !== true) {
            const detail = [compiled.stderr, compiled.stdout].filter(part => part !== '').join('\n')
            throw new Error(`${compiled.message}${detail === '' ? '' : `\n${detail}`}`)
          }
          const kotlinClassCount = Math.max(0, compiled.classCount - classesBeforeKotlin)
          summaries.push(`Kotlin：${kotlinSources.length} 个源文件（kotlinc ${kotlincVersion}）→ ${kotlinClassCount} 个 class`)
          outputs.push(compiled.stdout)
          for (const jar of compiled.runtimeJars ?? []) {
            if (!kotlinRuntimeJars.includes(jar)) kotlinRuntimeJars.push(jar)
          }

          // 3. Java, now that Kotlin classes exist.
          if (javaSources.length > 0) {
            const pass = await runJavacPass([...javaSources, ...rJavaFiles], [classesDir])
            summaries.push(`Java：${javaSources.length} 个源文件（${pass.strategy}）→ ${pass.classCount} 个 class（累计）`)
            if (pass.text !== '') outputs.push(pass.text)
          }
        }

        const totalClassCount = (await walkFiles(classesDir, { maxDepth: 12, skip: [] })).filter(file => file.endsWith('.class')).length
        const headline = `javac：${javaSources.length} 个 Java + ${kotlinSources.length} 个 Kotlin → ${totalClassCount} 个 class`
        return [
          headline,
          kotlincVersion === '' ? '' : `kotlinc ${kotlincVersion}`,
          ...summaries,
          ...outputs,
        ].filter(line => line !== '').join('\n').trim()
      })

      const dexFile = path.join(buildDir, 'dex', DEX_ENTRY)

      await stage('d8', 60, async () => {
        const classesDir = path.join(buildDir, 'classes')
        const classFiles = (await walkFiles(classesDir, { maxDepth: 12, skip: [] })).filter(file => file.endsWith('.class'))
        if (classFiles.length === 0) throw new Error('javac / kotlinc 没有产生 .class 文件，d8 没有输入。')
        const args = ['--lib', toolset.androidJar, '--min-api', String(effectiveMinSdk)]
        if (mode === 'release') args.push('--release')
        args.push('--output', path.join(buildDir, 'dex'))
        // Kotlin's stdlib is not part of the compiler output (kotlinc embeds no
        // runtime), so it has to be dexed as an extra program input or the app
        // dies on the device with NoClassDefFoundError: kotlin/…
        const runtimeJars = kotlinRuntimeJars.filter(jar => jar !== '')
        const plan = planFileArgs(classFiles, classesDir)
        const argsFile = path.join(buildDir, 'classes.txt')
        const runArgs = plan.mode === 'argfile'
          ? [...args, ...runtimeJars, `@${argFilePath(argsFile)}`]
          : [...args, ...runtimeJars, ...plan.args]
        if (plan.mode === 'argfile') await writeFileSafe(argsFile, plan.content)
        const result = await runTool(toolset.d8, runArgs, {
          cwd: classesDir,
          env: jvmEnv(toolset.javaHome),
          timeoutMs: stageTimeout(180_000),
          signal: controller.signal,
        })
        if (!(await isFile(dexFile))) {
          throw new Error(`d8 跑完了但没有生成 ${dexFile}。\n${result.text}`)
        }
        const size = (await stat(dexFile)).size
        /** @type {string} */
        let runtimeNote = ''
        if (runtimeJars.length > 0) {
          const jarBytes = (await Promise.all(runtimeJars.map(jar => stat(jar)))).reduce((sum, info) => sum + info.size, 0)
          runtimeNote = `\nKotlin 标准库：${runtimeJars.map(jar => path.basename(jar)).join('、')}（${formatBytes(jarBytes)}）`
        }
        return `${classFiles.length} 个 class → ${DEX_ENTRY} ${formatBytes(size)}${runtimeNote}\n${result.text}`.trim()
      })

      const alignedApk = path.join(buildDir, 'aligned.apk')
      const unalignedApk = path.join(buildDir, 'unaligned.apk')
      const outApk = input?.outApk !== undefined && String(input.outApk).trim() !== ''
        ? path.resolve(String(input.outApk))
        : path.join(buildDir, 'out.apk')

      await stage('package', 70, async () => {
        const dex = await readFile(dexFile)
        // Pure-Node zip rewrite: keep the linked APK's entries byte-identical,
        // append one entry, re-emit the central directory. See module docs.
        const patched = addZipEntry(baseApk, DEX_ENTRY, dex)
        await writeFileSafe(unalignedApk, patched)
        const names = zipEntryNames(patched)
        if (!names.includes(DEX_ENTRY)) {
          throw new Error(`写入后 APK 里仍然找不到 ${DEX_ENTRY}（共 ${names.length} 个条目）。`)
        }
        return `APK 条目：${names.join(', ')}\nunaligned.apk: ${formatBytes(patched.length)}`
      })

      await stage('zipalign', 78, async () => {
        const result = await runTool(toolset.zipalign, ['-f', '-p', '4', unalignedApk, alignedApk], {
          timeoutMs: stageTimeout(60_000),
          signal: controller.signal,
        })
        // -c re-reads the file: cheap, and it catches a silently skipped write.
        const check = await runTool(toolset.zipalign, ['-c', '-p', '4', alignedApk], {
          timeoutMs: stageTimeout(60_000),
          signal: controller.signal,
        })
        return `${formatBytes((await stat(alignedApk)).size)}\n${result.text}\n${check.text}`.trim()
      })

      const keystorePath = path.resolve(String(input?.keystore ?? toolset.keystore))
      const storePassword = typeof input?.keystorePass === 'string' && input.keystorePass !== ''
        ? input.keystorePass
        : DEBUG_KEYSTORE.storePassword
      const keyPassword = typeof input?.keyPass === 'string' && input.keyPass !== ''
        ? input.keyPass
        : DEBUG_KEYSTORE.keyPassword
      const alias = typeof input?.keystoreAlias === 'string' && input.keystoreAlias.trim() !== ''
        ? input.keystoreAlias.trim()
        : DEBUG_KEYSTORE.alias

      await stage('keytool', 84, async () => {
        if (await isFile(keystorePath)) return `复用已有证书：${keystorePath}`
        if (!toolset.keystoreOwned && input?.keystore === undefined) {
          // A configured path is the user's own keystore; inventing one there
          // with hardcoded debug passwords would be worse than refusing.
          throw new Error(`配置的签名 keystore 不存在：${keystorePath}。在设置里改路径，或清空它改用插件自带的调试证书。`)
        }
        if (toolset.keytool === '') {
          throw new Error('JDK 里没有 keytool.exe，无法生成调试证书。')
        }
        await mkdir(path.dirname(keystorePath), { recursive: true })
        const result = await runTool(toolset.keytool, [
          '-genkeypair',
          '-keystore', keystorePath,
          '-storepass', storePassword,
          '-keypass', keyPassword,
          '-alias', alias,
          '-keyalg', 'RSA',
          '-keysize', '2048',
          '-validity', '10000',
          '-dname', 'CN=Android Debug,O=Android,C=US',
        ], {
          env: jvmEnv(toolset.javaHome),
          timeoutMs: stageTimeout(60_000),
          signal: controller.signal,
        })
        if (!(await isFile(keystorePath))) throw new Error(`keytool 没有生成 ${keystorePath}。`)
        return `已生成调试证书：${keystorePath}\n${result.text}`.trim()
      })

      await stage('sign', 90, async () => {
        await mkdir(path.dirname(outApk), { recursive: true })
        const args = [
          'sign',
          '--ks', keystorePath,
          '--ks-pass', `pass:${storePassword}`,
          '--key-pass', `pass:${keyPassword}`,
          '--ks-key-alias', alias,
          '--min-sdk-version', String(effectiveMinSdk),
          '--out', outApk,
          alignedApk,
        ]
        const result = await runTool(toolset.apksigner, args, {
          env: jvmEnv(toolset.javaHome),
          timeoutMs: stageTimeout(120_000),
          signal: controller.signal,
        })
        // JDK 24+ emits a native-access warning from apksigner's conscrypt;
        // it is noise, not a result the user needs to act on.
        const cleaned = result.text
          .split(/\r?\n/)
          .filter(line => !/^WARNING:/.test(line.trim()) && line.trim() !== '')
          .join('\n')
        if (!(await isFile(outApk))) throw new Error(`apksigner 没有写出 ${outApk}。`)
        return `${formatBytes((await stat(outApk)).size)}\n${cleaned}`.trim()
      })

      await stage('verify', 96, async () => {
        const result = await runTool(toolset.apksigner, ['verify', '--print-certs', outApk], {
          env: jvmEnv(toolset.javaHome),
          timeoutMs: stageTimeout(60_000),
          signal: controller.signal,
        })
        const interesting = result.text
          .split(/\r?\n/)
          .filter(line => /^(?:V[0-9.]+ Signer|Verified using|Number of signers)/.test(line.trim()))
          .join('\n')
        return interesting === '' ? result.text : interesting
      })

      /** @type {any} */
      let badging
      await stage('badging', 99, async () => {
        const result = await runTool(toolset.aapt2, ['dump', 'badging', outApk], {
          timeoutMs: stageTimeout(60_000),
          signal: controller.signal,
        })
        badging = parseBadging(result.stdout)
        if (badging.packageName === '') {
          throw new Error(`aapt2 dump badging 没有读到包名。\n${result.text}`)
        }
        const head = result.stdout.split(/\r?\n/).filter(line => line.trim() !== '').slice(0, 12).join('\n')
        return head
      })

      const apkBytes = (await stat(outApk)).size
      const durationMs = Date.now() - startedAt
      control?.progress?.(100, '构建完成')
      control?.log?.(`[done] ${formatBytes(apkBytes)}，总耗时 ${durationMs}ms`)
      return {
        ok: true,
        apkPath: outApk,
        stages,
        durationMs,
        packageName: badging?.packageName ?? requestedPackage ?? manifestPackage,
        activity: badging?.launchableActivity !== '' ? badging.launchableActivity : qualifiedActivity(manifestPackage, manifestActivityName(manifestText)),
        versionCode: badging?.versionCode ?? versionCode,
        versionName: badging?.versionName ?? versionName,
        label: badging?.label ?? '',
        apkBytes,
        minSdk: effectiveMinSdk,
        targetSdk: effectiveTargetSdk,
        requestedMinSdk: minSdk,
        requestedTargetSdk: targetSdk,
        mode,
        keystore: keystorePath,
        // `apksigner verify` exits non-zero on any signature problem, so
        // reaching this line already means the signature checks out; the
        // schemes it used are in the verify stage's output.
        verified: true,
        stageLines: summarizeStages(stages).lines,
        message: `构建成功：${badging?.packageName ?? '未知包名'}（${formatBytes(apkBytes)}），用时 ${durationMs}ms。APK：${outApk}`,
        notes: toolset.notes ?? [],
      }
    } catch (error) {
      return toResult(error)
    } finally {
      control?.signal?.removeEventListener?.('abort', onAbort)
      input?.signal?.removeEventListener?.('abort', onAbort)
      try {
        controller.abort()
      } catch {
        /* nothing is listening any more */
      }
    }
  }
}

/** Re-exported so `gradle.js` reuses the same bounded walker and stat helpers. */
export { isDirectory, isFile }



