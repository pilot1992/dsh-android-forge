/**
 * Kotlin support for the Gradle-free quick build.
 *
 * The quick pipeline (`lib/build/quick.js`) compiles Java with `javac` and hands
 * the resulting `.class` files to `d8`. Kotlin can reuse that exact stage, but
 * three things `javac` does for free have to be done by hand first:
 *
 * - **A compiler has to exist.** No Android SDK and no JDK ships with `kotlinc`,
 *   so it is downloaded once from the fixed catalog below and unpacked into the
 *   plugin's toolchains directory (same directory `lib/toolchain.js` uses for
 *   JDKs and Gradle, so one setting covers all of them).
 * - **`android.jar` is the platform classpath, not the JDK's.** `kotlinc` runs
 *   on a JDK but must resolve `android.*` against `android.jar`, otherwise
 *   `Activity`, `Toast`, `R` and friends are "unresolved reference". The JDK is
 *   only the runtime that executes the compiler, so `JAVA_HOME` is pinned.
 * - **Kotlin emits JVM bytecode, so `d8` needs no changes** — except that
 *   `kotlinc` embeds no runtime and, on the versions this module ships, does not
 *   put its own stdlib on the *compile* classpath either (verified on 2.2.20:
 *   `kotlinc -version` works, but `println`/`@JvmStatic` are "unresolved
 *   reference" until `<home>/lib/kotlin-stdlib.jar` is passed as `-classpath`).
 *   So {@link compile} adds the stdlib to the compile classpath and reports the
 *   same jar as `runtimeJars`, which the builder must feed to `d8` as an extra
 *   input — otherwise the app dies on the device with `NoClassDefFoundError`.
 * - **A joined classpath cannot go through `kotlinc.bat` as a bare argv.**
 *   On Windows `kotlinc` is a batch file, so `runProcess` wraps it in
 *   `cmd.exe /d /s /c`, and cmd splits batch arguments on `;` — the joined
 *   classpath silently arrives as two arguments (verified: kotlinc then reports
 *   the stdlib jar as "source entry is not a Kotlin file"). Passing it through
 *   an `@argfile` avoids the split entirely and also keeps a long source list
 *   under the command-line limit; the file is written with forward slashes and
 *   quoted paths because kotlinc's argfile parser treats `\` as an escape.
 *
 * Design rules, each one earned by the same rule in `lib/toolchain.js`:
 *
 * - **One fixed catalog, never a caller-supplied URL.** `ensureCompiler` takes a
 *   *version*; the URL is built from it and only catalogued versions are
 *   accepted, so this cannot become an arbitrary-download gadget.
 * - **The archive is untrusted input.** Every entry is listed and checked
 *   (absolute path, `..`, drive letter) *before* `tar.exe` runs; extraction must
 *   produce exactly one top-level directory; links that escape it are refused.
 *   Windows' bsdtar (`tar.exe`) reads zip and ships with the OS.
 * - **A `.part` file exists for the entire transfer**, so a failure or a cancel
 *   can always delete it. The archive is only renamed into place after the
 *   received byte count matches the advertised length, and never re-downloaded
 *   once complete.
 * - **`kotlinc.bat` cannot be spawned directly on Windows.** Every invocation
 *   goes through `runProcess`, which detects `.bat` and wraps it in
 *   `cmd.exe /d /s /c` with correct quoting (see `lib/process.js`).
 * - **Compose is out of scope.** The Compose compiler is a Gradle/AGP plugin;
 *   the quick build targets Kotlin + XML views only, and a Compose import is
 *   classified as such instead of surfacing as a bare "unresolved reference".
 *
 * @module dsh-android-forge/lib/build/kotlin
 */

import { statSync } from 'node:fs'
import { cp, mkdir, open, readdir, readlink, rename, rm, stat, writeFile } from 'node:fs/promises'
import { get as httpsGet } from 'node:https'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import { JAVA_ENV, resolveExecutable, runProcess } from 'dsh-android-forge/lib/process.js'
import { cleanJson, formatBytes, formatDuration, oneLine, shortId } from 'dsh-android-forge/lib/util.js'

// ---------------------------------------------------------------------------
// Fixed catalog
// ---------------------------------------------------------------------------

/** GitHub release download prefix; only the version part of the URL varies. */
const KOTLIN_RELEASE_BASE = 'https://github.com/JetBrains/kotlin/releases/download'

/**
 * Compilers this module is allowed to download.
 *
 * `bytes` are the measured sizes of the release assets (verified with a HEAD
 * request on 2026-12-07), used only to show a size before the first download and
 * to notice a truncated transfer; they are never treated as a checksum.
 * Newest first: the first entry is what `ensureCompiler` installs by default.
 */
export const KOTLIN_CATALOG = Object.freeze([
  Object.freeze({
    version: '2.2.20',
    url: `${KOTLIN_RELEASE_BASE}/v2.2.20/kotlin-compiler-2.2.20.zip`,
    bytes: 78_709_601,
  }),
  Object.freeze({
    version: '2.1.20',
    url: `${KOTLIN_RELEASE_BASE}/v2.1.20/kotlin-compiler-2.1.20.zip`,
    bytes: 86_919_262,
  }),
  Object.freeze({
    version: '2.0.21',
    url: `${KOTLIN_RELEASE_BASE}/v2.0.21/kotlin-compiler-2.0.21.zip`,
    bytes: 85_822_011,
  }),
])

/** Version installed when the caller does not pin one. */
export const DEFAULT_KOTLIN_VERSION = KOTLIN_CATALOG[0].version

/**
 * Bytecode level handed to `d8`.
 *
 * `d8 --min-api 24` accepts Java 8 class files (major version 52) directly; a
 * newer target compiles fine but pulls in extra desugaring for lambdas and
 * default methods that the quick pipeline does not run. `1.8` is also what the
 * Java half of the pipeline targets (`-source 8 -target 8`).
 */
export const DEFAULT_JVM_TARGET = '1.8'

/** Launcher file name inside `<kotlin home>/bin`. */
const LAUNCHER_NAME = process.platform === 'win32' ? 'kotlinc.bat' : 'kotlinc'

/** Redirect hops followed while downloading (GitHub → release-assets). */
const MAX_REDIRECTS = 5

/** Whole-transfer budget for the ~80 MB archive. */
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000

/** `tar.exe` listing/extraction budget. */
const EXTRACT_TIMEOUT_MS = 300_000

/** Budget for `kotlinc -version` (JVM start, possibly under load). */
const VERSION_TIMEOUT_MS = 60_000

/** Budget for one `kotlinc` compile. */
const COMPILE_TIMEOUT_MS = 240_000

/** Archive listing can be a few hundred kB; keep all of it for validation. */
const ARCHIVE_LIST_LIMIT = 8_000_000

/** Compiler diagnostics can be long; the first error line is what matters. */
const COMPILE_OUTPUT_LIMIT = 400_000

/** Hard ceiling on directory walks (class counting, link scanning). */
const MAX_WALK_ENTRIES = 20_000

/** Progress log step while downloading. */
const PROGRESS_STEP_BYTES = 10 * 1024 * 1024

/**
 * Command-line budget before the invocation moves into an argument file.
 * `cmd.exe` truncates a batch command line at 8191 characters.
 */
const ARGV_BUDGET = 6_000

// ---------------------------------------------------------------------------
// Paths and small filesystem helpers
// ---------------------------------------------------------------------------

/** Toolchains root used when the user configured none. */
function defaultToolchainsDir() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = configured !== '' ? configured : path.join(homedir(), '.dsh')
  return path.join(home, 'android-forge', 'toolchains')
}

/** Absolute toolchains root for a settings snapshot. */
function toolchainsRoot(config) {
  const configured = typeof config?.toolchains?.dir === 'string' ? config.toolchains.dir.trim() : ''
  return path.resolve(configured !== '' ? configured : defaultToolchainsDir())
}

/** True when `child` is `parent` or below it. */
function isInside(parent, child) {
  const base = path.resolve(parent)
  const target = path.resolve(child)
  return target === base || target.startsWith(`${base}${path.sep}`)
}

/** True when a path is an existing file (sync; used for cheap checks). */
function isFileSync(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/** True when a path is an existing directory. */
async function isDir(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/** True when a path is an existing file. */
async function isFile(target) {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}

/** Size of a file in bytes, or -1 when it does not exist. */
async function fileSize(target) {
  try {
    return (await stat(target)).size
  } catch {
    return -1
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable without a compiler or a network)
// ---------------------------------------------------------------------------

/**
 * Read the compiler version out of `kotlinc -version` output.
 *
 * Both shapes the launcher has used are accepted, plus a bare version so the
 * helper also works on a log line:
 *
 * - `info: kotlinc-jvm 2.1.20 (JRE 17.0.2+8)` (the current shape, on stdout)
 * - `Kotlin Compiler version 2.0.21` (older releases, on stderr)
 *
 * @param {unknown} text
 * @returns {string} Dotted version (`2.1.20`), or `''` when none was found.
 */
export function parseKotlincVersion(text) {
  const body = String(text ?? '')
  if (body.trim() === '') return ''
  const patterns = [
    /kotlinc(?:-jvm)?\s+v?(\d+\.\d+\.\d+)/i,
    /kotlin\s+compiler\s+version\s+v?(\d+\.\d+\.\d+)/i,
    /kotlinc\s+version\s+v?(\d+\.\d+\.\d+)/i,
    // Last resort: any version-shaped token (a bare `2.2.20` in a log line).
    /\b(\d+\.\d+\.\d+)(?:[-+][0-9A-Za-z.-]*)?\b/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(body)
    if (match !== null) return match[1]
  }
  return ''
}

/** Every non-empty classpath entry, in caller order (android.jar first). */
function classpathEntries(options) {
  /** @type {string[]} */
  const entries = []
  const androidJar = typeof options?.androidJar === 'string' ? options.androidJar.trim() : ''
  if (androidJar !== '') entries.push(androidJar)
  const extra = options?.classpath
  if (Array.isArray(extra)) {
    for (const entry of extra) {
      const text = typeof entry === 'string' ? entry.trim() : ''
      if (text !== '') entries.push(text)
    }
  } else if (typeof extra === 'string' && extra.trim() !== '') {
    entries.push(extra.trim())
  }
  return entries
}

/**
 * Build the `kotlinc` argument vector.
 *
 * `compiler` is accepted for symmetry with the command line (`[compiler,
 * ...buildKotlincArgs(...)]`) but no path is ever embedded in the arguments; the
 * caller spawns it. Order follows the documented invocation:
 * `-classpath … -d … -jvm-target … <sources…>`.
 *
 * On Windows the classpath is joined with `;` (`path.delimiter`); `-classpath`
 * is omitted entirely when there is nothing to put in it, because an empty
 * `-classpath ""` makes `kotlinc` fail on a stray empty entry.
 *
 * Caveat for callers that spawn `kotlinc.bat` themselves: cmd.exe splits batch
 * arguments on `;`, so a multi-entry classpath from this vector must go through
 * an `@argfile` (what {@link createKotlinToolchain}'s `compile` does). Spawning
 * the vector directly only works while the classpath has a single entry.
 *
 * @param {{
 *   compiler?: string,
 *   sources?: readonly string[],
 *   androidJar?: string,
 *   classpath?: readonly string[] | string,
 *   outDir?: string,
 *   jvmTarget?: string,
 * }} [options]
 * @returns {string[]}
 */
export function buildKotlincArgs(options = {}) {
  /** @type {string[]} */
  const args = []
  const classpath = classpathEntries(options).join(path.delimiter)
  if (classpath !== '') args.push('-classpath', classpath)
  const outDir = typeof options.outDir === 'string' ? options.outDir.trim() : ''
  if (outDir !== '') args.push('-d', outDir)
  const jvmTarget = typeof options.jvmTarget === 'string' && options.jvmTarget.trim() !== ''
    ? options.jvmTarget.trim()
    : DEFAULT_JVM_TARGET
  args.push('-jvm-target', jvmTarget)
  const sources = Array.isArray(options.sources) ? options.sources : []
  for (const source of sources) {
    const text = typeof source === 'string' ? source : String(source ?? '')
    if (text !== '') args.push(text)
  }
  return args
}

/** Render an argv for a log/result so the user can paste it into a shell. */
function formatCommandLine(command, args) {
  const parts = [command, ...(Array.isArray(args) ? args : [])].map(part => {
    const text = String(part ?? '')
    return /[\s"&|<>^()]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
  })
  return parts.join(' ')
}

/**
 * Render argv lines for a `kotlinc` argument file.
 *
 * kotlinc's argfile parser splits on whitespace, honours double quotes, and
 * treats `\` as an escape character (so `D:\a\b.jar` loses every separator).
 * Paths therefore go in with forward slashes, quoted only when they contain a
 * space; flags and values (`-jvm-target`, `1.8`) stay as they are.
 *
 * @param {readonly string[]} args
 * @returns {string}
 */
function argsFileContent(args) {
  return args
    .map(argument => {
      const text = String(argument ?? '').replace(/\\/g, '/')
      return /\s/.test(text) ? `"${text}"` : text
    })
    .join('\n')
}

/**
 * Decide how to hand the argument vector to `kotlinc`.
 *
 * On Windows `kotlinc` is `kotlinc.bat`, so the process goes through
 * `cmd.exe /d /s /c`, and cmd splits batch arguments on `;`: a joined
 * classpath arrives as two separate arguments unless it happens to contain a
 * space (only then does `quoteWindowsArg` quote it). An `@argfile` sidesteps
 * that, keeps long source lists legal, and is what `javac`/`d8` already use in
 * `quick.js`. The file lives in the OS temp directory (the build output stays
 * clean) and is kept after the run so the exact invocation can be replayed.
 *
 * @param {string[]} args
 * @returns {Promise<{ argv: string[], argsFile: string }>}
 */
async function planInvocation(args) {
  const classpathIndex = args.indexOf('-classpath')
  const classpath = classpathIndex === -1 ? '' : String(args[classpathIndex + 1] ?? '')
  const needsFile = process.platform === 'win32'
    && (classpath.includes(path.delimiter) || args.join(' ').length > ARGV_BUDGET)
  if (!needsFile) return { argv: args, argsFile: '' }
  const argsFile = path.join(tmpdir(), `kotlinc-${shortId('k')}.args`)
  await writeFile(argsFile, `${argsFileContent(args)}\n`, 'utf8')
  return { argv: [`@${argsFile}`], argsFile }
}

/** The lexically best error line out of compiler output. */
function firstKotlinErrorLine(text, limit = 240) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
    .filter(line => !line.startsWith('Picked up JAVA_TOOL_OPTIONS:'))
    .filter(line => !/^warning:/i.test(line))
  const errorish = lines.find(line => /error:/i.test(line))
    ?? lines.find(line => /\b(?:exception|error|failed|cannot|unable)\b/i.test(line))
    ?? lines[0]
    ?? ''
  return oneLine(errorish, limit)
}

/** What a failed `kotlinc` run means for the user, and what to do about it. */
const KOTLIN_HINTS = {
  compose: {
    summary: 'Kotlin 编译失败：代码用到了 Jetpack Compose。',
    hint: 'quick 构建不支持 Compose（它需要 Gradle 和 Compose 编译器插件）；请改成 Kotlin + XML 视图，或改用 Gradle 构建。',
  },
  unresolved: {
    summary: 'Kotlin 编译失败：有未解析的引用（unresolved reference）。',
    hint: '检查 import 与拼写；如果引用了 R 或工程里的 Java 类，先把它们编译出来，并把那个 classes 目录加到 classpath。',
  },
  jdk: {
    summary: 'Kotlin 编译失败：kotlinc 用不了当前 JDK。',
    hint: '在设置里把 Java Home 指到一个 JDK 17 或 21（JDK 太新时 kotlinc 读不了它的类库）。',
  },
  target: {
    summary: 'Kotlin 编译失败：-jvm-target 不被接受。',
    hint: `把 jvmTarget 设回 ${DEFAULT_JVM_TARGET}（d8 的 --min-api 24 直接吃 Java 8 字节码，更高的版本要额外脱糖）。`,
  },
  syntax: {
    summary: 'Kotlin 编译失败：源码有语法错误。',
    hint: '按上面的「文件:行号」修正源码。',
  },
  default: {
    summary: 'Kotlin 编译失败（kotlinc）。',
    hint: '按 stderr 的第一条报错定位；改完删掉 build/classes 重试。',
  },
}

/**
 * Turn `kotlinc` output into a Chinese sentence plus the original error line.
 * @param {unknown} detail Verbatim stdout + stderr.
 * @param {number | null} [exitCode]
 */
function classifyKotlinFailure(detail, exitCode = null) {
  const text = String(detail ?? '')
  const known = /androidx\.compose|org\.jetbrains\.compose|@Composable/i.test(text)
    ? KOTLIN_HINTS.compose
    : /unresolved reference|unresolved references/i.test(text)
      ? KOTLIN_HINTS.unresolved
      : /Unsupported class file major version|class file major version|Unsupported Java version|Unknown Java version|JDK \d+ is not supported|jdk-release/i.test(text)
        ? KOTLIN_HINTS.jdk
        : /unknown JVM target version|invalid value for -jvm-target|inconsistent JVM-target|invalid jvm-target/i.test(text)
          ? KOTLIN_HINTS.target
          : /expecting|syntax error|Expecting .*\.kt|unexpected token|missing [)'\]]/i.test(text)
            ? KOTLIN_HINTS.syntax
            : KOTLIN_HINTS.default
  const line = firstKotlinErrorLine(text)
  const reason = typeof exitCode === 'number' ? `（退出码 ${exitCode}）` : ''
  // kotlinc reports many errors in English, so the line often already ends in a
  // period; adding a Chinese full stop after it would read as `foo.。`.
  const terminated = line === '' || /[.。!?！？]$/.test(line)
  const head = line === '' ? `${known.summary}${reason}` : `${known.summary}${line}${terminated ? '' : '。'}`
  return {
    summary: known.summary,
    detailLine: line,
    hint: known.hint,
    message: `${head}${known.hint}`,
  }
}

// ---------------------------------------------------------------------------
// HTTP (the injectable seam)
// ---------------------------------------------------------------------------

/** Header lookup that works for plain objects and `Headers`. */
function headerOf(response, name) {
  const headers = response?.headers
  if (headers === undefined || headers === null) return ''
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return value === undefined || value === null ? '' : String(value)
  }
  const lower = String(name).toLowerCase()
  const raw = headers[lower] ?? headers[name] ?? headers[String(name).toUpperCase()]
  if (Array.isArray(raw)) return raw.length === 0 ? '' : String(raw[0])
  return raw === undefined || raw === null ? '' : String(raw)
}

/** The readable body of a response, whatever shape the seam produced. */
function responseStream(response) {
  if (response === undefined || response === null) return undefined
  if (response.stream !== undefined && response.stream !== null) return response.stream
  if (response.body !== undefined && response.body !== null) return response.body
  return response
}

/** Close a response we are not going to read (a redirect hop). */
function destroyResponse(response) {
  try {
    if (typeof response?.destroy === 'function') response.destroy()
    else if (typeof response?.stream?.destroy === 'function') response.stream.destroy()
  } catch {
    /* already gone */
  }
}

/** An error that means "cancelled", not "the server failed". */
function cancellationError() {
  const error = new Error('已取消。')
  error.code = 'kotlin/cancelled'
  return error
}

/**
 * Real HTTP GET returning a stream.
 *
 * `fetchImpl` exists so tests never download 80 MB; this is what runs in the
 * product. Redirects are handled by the caller (it must see the 30x), so this
 * deliberately does not follow them.
 */
function realFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(url)
    } catch (error) {
      reject(new Error(`下载地址不合法：${String(/** @type {any} */ (error)?.message ?? error)}`))
      return
    }
    const request = httpsGet(target, { headers: { 'user-agent': 'dsh-android-forge/1.0 (kotlin)' } }, response => {
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers ?? {},
        stream: response,
        destroy() {
          try {
            response.destroy()
          } catch {
            /* ignore */
          }
        },
      })
    })
    request.on('error', error => reject(error))
    // Socket inactivity, not total transfer time.
    request.setTimeout(Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120_000, () => {
      request.destroy(new Error('连接超时。'))
    })
    if (options.signal !== undefined) {
      const onAbort = () => {
        try {
          request.destroy(cancellationError())
        } catch {
          /* ignore */
        }
      }
      if (options.signal.aborted === true) {
        onAbort()
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

// ---------------------------------------------------------------------------
// Archive validation (shared by listing and post-extract checks)
// ---------------------------------------------------------------------------

/**
 * Reject one archive entry that could be written outside the temp directory.
 *
 * `tar.exe` refuses `..` on its own, but it stops halfway and leaves a partially
 * extracted tree behind; checking the listing first means nothing is ever
 * written for a hostile archive.
 *
 * @param {unknown} name
 * @param {string} destDir
 */
function assertSafeArchiveEntry(name, destDir) {
  const raw = String(name ?? '').trim()
  if (raw === '') throw new Error('Kotlin 压缩包里有一个空条目名，已拒绝解压。')
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`Kotlin 压缩包里有绝对路径条目（${raw}），已拒绝解压。`)
  }
  if (raw.split(/[\\/]/).some(segment => segment === '..')) {
    throw new Error(`Kotlin 压缩包里有不安全的路径（${raw}），已拒绝解压。`)
  }
  const root = path.resolve(destDir)
  const resolved = path.resolve(root, raw)
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Kotlin 压缩包条目会写到临时目录之外（${raw}），已拒绝解压。`)
  }
}

/** Refuse any link inside `dir` whose target escapes `root`. */
async function assertNoEscapingLinks(dir, root, budget = MAX_WALK_ENTRIES) {
  const base = path.resolve(root)
  const stack = [dir]
  let seen = 0
  while (stack.length > 0) {
    const current = stack.pop()
    let entries = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      seen += 1
      if (seen > budget) return
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) {
        let target = ''
        try {
          target = await readlink(full)
        } catch {
          target = ''
        }
        const resolved = path.resolve(path.dirname(full), target)
        if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
          throw new Error(`Kotlin 压缩包里有指向目录外的链接（${full}），已拒绝安装。`)
        }
        continue
      }
      if (entry.isDirectory()) stack.push(full)
    }
  }
}

/** Count `.class` files below `dir`, bounded. */
async function countClassFiles(dir) {
  let count = 0
  let seen = 0
  const stack = [dir]
  while (stack.length > 0 && seen < MAX_WALK_ENTRIES) {
    const current = stack.pop()
    let entries = []
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      seen += 1
      if (seen >= MAX_WALK_ENTRIES) break
      if (entry.isDirectory()) stack.push(path.join(current, entry.name))
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.class')) count += 1
    }
  }
  return count
}

/** Parse `2.1.20` out of a directory such as `kotlin-2.1.20`. */
function versionFromPath(target) {
  const match = /kotlin-(\d+\.\d+\.\d+)/i.exec(path.basename(String(target ?? '')))
  return match === null ? '' : match[1]
}

// ---------------------------------------------------------------------------
// The factory
// ---------------------------------------------------------------------------

/**
 * Create the Kotlin toolchain service.
 *
 * @param {{
 *   settings?: { get?: () => any } | any,
 *   env?: { probe?: (options?: { refresh?: boolean }) => Promise<any> },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   fetchImpl?: (url: string, options?: { signal?: AbortSignal, timeoutMs?: number }) => Promise<{
 *     status: number, headers?: Record<string, unknown>, stream?: any, body?: any, destroy?: () => void,
 *   }>,
 *   execImpl?: (command: string, args?: readonly string[], options?: Record<string, unknown>) => Promise<{
 *     ok?: boolean, code?: number | null, stdout?: string, stderr?: string, cancelled?: boolean,
 *   }>,
 *   tarExec?: string | (() => string),
 * }} [options]
 */
export function createKotlinToolchain(options = {}) {
  const logger = options.logger ?? {}
  /** Download seam: production uses `https`, tests inject bytes. */
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : realFetch
  /**
   * Process seam for `kotlinc -version`, `tar.exe` and the compiler itself.
   * Production uses `runProcess`, which knows how to spawn a `.bat`.
   */
  const execImpl = typeof options.execImpl === 'function' ? options.execImpl : runProcess

  /** The compiler this service last resolved, so `compile` need not re-download. */
  let compilerCache
  /** Parsed `kotlinc -version` answers, keyed by launcher path. */
  const versionCache = new Map()
  /** Resolved `tar` executable ('' when the machine has none). */
  let tarPathCache
  /** One chained promise per install target, so parallel calls cannot race. */
  const targetLocks = new Map()

  // -------------------------------------------------------------------------
  // Settings, directories, JDK
  // -------------------------------------------------------------------------

  /** Current settings snapshot, tolerating a stub (or a bare object) in tests. */
  function readSettings() {
    try {
      if (typeof options.settings?.get === 'function') {
        const value = options.settings.get()
        return value !== undefined && value !== null ? value : {}
      }
      const value = options.settings
      return value !== undefined && value !== null ? value : {}
    } catch (error) {
      logger.warn?.(`android-forge: cannot read settings for Kotlin: ${String(error)}`)
      return {}
    }
  }

  /** `{ root, downloads }` for the configured toolchains directory. */
  async function dirs() {
    const root = toolchainsRoot(readSettings())
    return { root, downloads: path.join(root, 'downloads') }
  }

  /** The JDK's `java` launcher, or '' when `home` is not a JDK. */
  async function javaBinaryIn(home) {
    if (typeof home !== 'string' || home.trim() === '') return ''
    const bin = path.join(home.trim(), 'bin')
    const candidates = process.platform === 'win32'
      ? [path.join(bin, 'java.exe'), path.join(bin, 'java')]
      : [path.join(bin, 'java')]
    for (const candidate of candidates) {
      if (await isFile(candidate)) return candidate
    }
    return ''
  }

  /**
   * The JDK `kotlinc` will run on: `settings.paths.javaHome` first, then the
   * probed environment (env.js validates it), then `JAVA_HOME`.
   *
   * A configured path that no longer exists is skipped rather than trusted, so
   * deleting a JDK does not make every Kotlin compile fail with ENOENT.
   *
   * @returns {Promise<string>} Absolute JDK home, or '' when none is usable.
   */
  async function javaHome() {
    /** @type {string[]} */
    const candidates = []
    const config = readSettings()
    const configured = typeof config?.paths?.javaHome === 'string' ? config.paths.javaHome.trim() : ''
    if (configured !== '') candidates.push(configured)
    try {
      const report = typeof options.env?.probe === 'function' ? await options.env.probe() : undefined
      const home = typeof report?.java?.home === 'string' ? report.java.home.trim() : ''
      if (home !== '') candidates.push(home)
    } catch (error) {
      logger.warn?.(`android-forge: cannot read environment for Kotlin: ${String(error)}`)
    }
    const fromEnv = typeof process.env.JAVA_HOME === 'string' ? process.env.JAVA_HOME.trim() : ''
    if (fromEnv !== '') candidates.push(fromEnv)
    for (const home of candidates) {
      if ((await javaBinaryIn(home)) !== '') return home
    }
    return ''
  }

  /** Child environment for a JVM tool: English diagnostics, UTF-8, explicit JDK. */
  function jvmEnv(java) {
    /** @type {Record<string, string>} */
    const env = { ...JAVA_ENV }
    if (typeof java === 'string' && java !== '') env.JAVA_HOME = java
    return env
  }

  // -------------------------------------------------------------------------
  // Bounded command helper
  // -------------------------------------------------------------------------

  /** Run one command through the injectable seam, never throwing. */
  async function runCommand(command, args, runOptions = {}) {
    try {
      const result = await execImpl(command, args, { mustSucceed: false, ...runOptions })
      return {
        ok: result?.ok === true,
        cancelled: result?.cancelled === true,
        code: typeof result?.code === 'number' ? result.code : null,
        stdout: String(result?.stdout ?? ''),
        stderr: String(result?.stderr ?? ''),
      }
    } catch (error) {
      return {
        ok: false,
        cancelled: /** @type {any} */ (error)?.cancelled === true,
        code: null,
        stdout: '',
        stderr: String(/** @type {any} */ (error)?.message ?? error),
      }
    }
  }

  /** `tar.exe` (or `tar`) this machine provides, cached. */
  function tarExecutable() {
    if (tarPathCache !== undefined) return tarPathCache
    const override = typeof options.tarExec === 'function' ? options.tarExec() : options.tarExec
    if (typeof override === 'string' && override.trim() !== '') {
      tarPathCache = override.trim()
      return tarPathCache
    }
    const candidates = process.platform === 'win32'
      ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')]
      : []
    tarPathCache = resolveExecutable(candidates, ['tar'])
    return tarPathCache
  }

  // -------------------------------------------------------------------------
  // Launcher resolution
  // -------------------------------------------------------------------------

  /** `<home>/bin/kotlinc(.bat)`, or '' when this home is not a compiler. */
  function launcherIn(home) {
    if (typeof home !== 'string' || home.trim() === '') return ''
    const candidate = path.join(home.trim(), 'bin', LAUNCHER_NAME)
    return isFileSync(candidate) ? candidate : ''
  }

  /** `kotlin-stdlib.jar`, which `d8` needs as an extra input because Kotlin embeds no runtime. */
  function stdlibIn(home) {
    if (typeof home !== 'string' || home.trim() === '') return ''
    const candidate = path.join(home.trim(), 'lib', 'kotlin-stdlib.jar')
    return isFileSync(candidate) ? candidate : ''
  }

  /**
   * Run `kotlinc -version` (cached per launcher path).
   *
   * Returns both the parsed version and the raw text: the version is what
   * `status`/`compile` report, the text is the only useful evidence when a
   * freshly unpacked compiler cannot start (usually a JDK problem).
   */
  async function probeKotlinc(kotlinc, java, probeOptions = {}) {
    const cached = versionCache.get(kotlinc)
    if (cached !== undefined) return cached
    const result = await runCommand(kotlinc, ['-version'], {
      env: jvmEnv(java),
      signal: probeOptions.signal,
      timeoutMs: VERSION_TIMEOUT_MS,
      maxOutputChars: 40_000,
      raw: true,
    })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    const version = parseKotlincVersion(text)
    const answer = { version, text }
    if (version !== '') versionCache.set(kotlinc, answer)
    else logger.debug?.(`android-forge: kotlinc -version produced no version: ${oneLine(text, 200)}`)
    return answer
  }

  /** True when a directory exists and holds no entries. */
  async function isEmptyDir(target) {
    try {
      const entries = await readdir(target)
      return entries.length === 0
    } catch {
      return false
    }
  }

  /** Result shape `ensureCompiler` always fills in, even when it fails. */
  function ensureFailure(message, extra = {}) {
    return cleanJson({
      ok: false,
      home: '',
      kotlinc: '',
      version: '',
      downloaded: false,
      ...extra,
      message,
    })
  }

  /** Copy an unpacked directory into place, copying when rename spans volumes. */
  async function placeDirectory(source, target) {
    await mkdir(path.dirname(target), { recursive: true })
    try {
      await rename(source, target)
      return
    } catch (error) {
      const code = String(/** @type {any} */ (error)?.code ?? '')
      if (!['EXDEV', 'EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'ENOENT'].includes(code)) throw error
    }
    await cp(source, target, { recursive: true, force: true, errorOnExist: false })
    await rm(source, { recursive: true, force: true, maxRetries: 3 })
  }

  // -------------------------------------------------------------------------
  // Download and unpack
  // -------------------------------------------------------------------------

  /** Follow redirects and stream one archive into `<file>.part`. */
  async function downloadArchive(url, partPath, downloadOptions = {}) {
    const { signal, onProgress } = downloadOptions
    if (signal?.aborted === true) throw cancellationError()
    const controller = new AbortController()
    let timedOut = false
    const deadline = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, DOWNLOAD_TIMEOUT_MS)
    const abort = () => {
      try {
        controller.abort()
      } catch {
        /* ignore */
      }
    }
    signal?.addEventListener?.('abort', abort, { once: true })

    let received = 0
    let contentLength = 0
    let finalUrl = url
    let response
    let source
    /** @type {import('node:fs/promises').FileHandle | undefined} */
    let handle

    // Aborting must interrupt a `for await` that is waiting on the socket, not
    // just mark a flag, so the response is destroyed from the abort listener.
    const destroyBody = () => {
      try {
        if (typeof source?.destroy === 'function') source.destroy()
        else if (typeof response?.destroy === 'function') response.destroy()
      } catch {
        /* already gone */
      }
    }
    const onAbort = () => {
      destroyBody()
    }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    if (controller.signal.aborted) onAbort()

    try {
      let currentUrl = url
      for (let hop = 0; ; hop += 1) {
        response = await fetchImpl(currentUrl, { signal: controller.signal, timeoutMs: DOWNLOAD_TIMEOUT_MS })
        const status = Number(response?.status ?? 0)
        if (status >= 300 && status < 400) {
          const location = headerOf(response, 'location')
          destroyResponse(response)
          if (hop >= MAX_REDIRECTS) throw new Error(`下载地址跳转了 ${hop + 1} 次仍未结束，已放弃。`)
          if (location === '') throw new Error(`下载地址返回 ${status}，但没有给出跳转目标。`)
          currentUrl = new URL(location, currentUrl).href
          continue
        }
        if (status !== 200) {
          destroyResponse(response)
          throw new Error(`下载失败：服务器返回 HTTP ${status}。`)
        }
        finalUrl = currentUrl
        break
      }

      contentLength = Number(headerOf(response, 'content-length') ?? 0) || 0
      source = responseStream(response)
      if (source === undefined || source === null || typeof source[Symbol.asyncIterator] !== 'function') {
        throw new Error('下载失败：服务器没有返回可读的响应内容。')
      }
      // Opening the file before reading means the `.part` exists for the whole
      // transfer, so a failure or a cancel can always delete it.
      handle = await open(partPath, 'w')
      let nextReport = PROGRESS_STEP_BYTES
      for await (const chunk of source) {
        if (controller.signal.aborted) throw cancellationError()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        await handle.write(buffer)
        received += buffer.length
        if (received >= nextReport) {
          nextReport += PROGRESS_STEP_BYTES
          onProgress?.(received, contentLength)
        }
      }
      if (signal?.aborted === true) throw cancellationError()
      onProgress?.(received, contentLength)
      return { bytes: received, contentLength, finalUrl }
    } catch (error) {
      if (signal?.aborted === true) throw cancellationError()
      if (timedOut === true) throw new Error(`下载超时（超过 ${Math.round(DOWNLOAD_TIMEOUT_MS / 60_000)} 分钟），已中止。`)
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      destroyBody()
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          /* already closed */
        }
      }
      clearTimeout(deadline)
      signal?.removeEventListener?.('abort', abort)
    }
  }

  /**
   * List, validate, then extract an archive into `destDir`.
   *
   * Both `tar` calls go through the process seam; the listing is validated
   * before anything is written, so a hostile archive leaves no files behind.
   */
  async function extractArchive(archivePath, destDir, extractOptions = {}) {
    const { signal } = extractOptions
    const tar = tarExecutable()
    if (tar === '') {
      throw new Error('找不到 tar.exe，无法解压 Kotlin 编译器。Windows 10 及以上系统自带该工具。')
    }
    const listing = await runCommand(tar, ['-tf', archivePath], {
      timeoutMs: EXTRACT_TIMEOUT_MS,
      signal,
      maxOutputChars: ARCHIVE_LIST_LIMIT,
    })
    if (signal?.aborted === true || listing.cancelled === true) throw cancellationError()
    if (!listing.ok) throw new Error(`读取 Kotlin 压缩包目录失败：${oneLine(listing.stderr || listing.stdout)}`)
    const names = listing.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
    if (names.length === 0) throw new Error('Kotlin 压缩包是空的，已放弃安装。')
    for (const name of names) assertSafeArchiveEntry(name, destDir)
    logger.debug?.(`android-forge: kotlin archive has ${names.length} entries, all paths validated`)

    const extracted = await runCommand(tar, ['-xf', archivePath, '-C', destDir], {
      timeoutMs: EXTRACT_TIMEOUT_MS,
      signal,
      maxOutputChars: 400_000,
    })
    if (signal?.aborted === true || extracted.cancelled === true) throw cancellationError()
    if (!extracted.ok) throw new Error(`解压 Kotlin 编译器失败：${oneLine(extracted.stderr || extracted.stdout)}`)
  }

  /** The single top-level directory an archive must have unpacked to. */
  async function singleTopLevelDirectory(extractDir) {
    let entries = []
    try {
      entries = await readdir(extractDir, { withFileTypes: true })
    } catch {
      entries = []
    }
    if (entries.length !== 1) {
      throw new Error(`Kotlin 压缩包解压后应该只有一个顶层目录，实际有 ${entries.length} 个，已放弃安装。`)
    }
    const only = entries[0]
    if (!only.isDirectory()) {
      throw new Error(`Kotlin 压缩包的顶层不是目录（${only.name}），已放弃安装。`)
    }
    await assertNoEscapingLinks(path.join(extractDir, only.name), extractDir)
    return path.join(extractDir, only.name)
  }

  // -------------------------------------------------------------------------
  // ensureCompiler()
  // -------------------------------------------------------------------------

  /**
   * Serialize installs per target directory.
   *
   * Two compiles racing on a cold machine would otherwise both download and
   * both rename into `<root>/kotlin-<version>`; the second caller waits here and
   * then takes the "already installed" path.
   */
  async function withTargetLock(target, task) {
    const previous = targetLocks.get(target) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    targetLocks.set(target, tail)
    try {
      return await run
    } finally {
      if (targetLocks.get(target) === tail) targetLocks.delete(target)
    }
  }

  /** The long half of an install: download, extract, validate, place, probe. */
  async function installCompiler(context) {
    const { entry, target, info, signal } = context
    const startedAt = Date.now()
    const version = entry.version
    const archivePath = path.join(info.downloads, `kotlin-compiler-${version}.zip`)
    const partPath = `${archivePath}.part`
    const extractDir = path.join(info.downloads, `extract-${shortId('kotlin')}`)
    const java = await javaHome()
    if (java === '') {
      return ensureFailure(
        'Kotlin 编译器需要 JDK 才能运行，但没有找到可用的 JDK。请在设置里填写 Java Home，或安装 JDK 17/21 后重试。',
        { version, code: 'kotlin/no-jdk' },
      )
    }
    if (signal?.aborted === true) {
      return ensureFailure(`已取消：Kotlin 编译器（${version}）安装被中止。`, { version, code: 'kotlin/cancelled' })
    }

    await mkdir(info.downloads, { recursive: true })
    await mkdir(info.root, { recursive: true })
    logger.debug?.(`android-forge: installing Kotlin ${version} into ${target} (JDK: ${java})`)
    let placed = false
    try {
      // 1. Archive: reuse a complete one, otherwise download to `.part`.
      let downloaded = false
      let downloadedBytes = 0
      const existingBytes = await fileSize(archivePath)
      const expected = Number(entry.bytes) || 0
      if (existingBytes > 0 && (expected === 0 || existingBytes === expected)) {
        logger.debug?.(`android-forge: reusing Kotlin archive ${archivePath} (${existingBytes} bytes)`)
        downloadedBytes = existingBytes
      } else {
        if (existingBytes >= 0) await rm(archivePath, { force: true })
        logger.debug?.(`android-forge: downloading ${entry.url}`)
        const download = await downloadArchive(entry.url, partPath, {
          signal,
          onProgress: (received, total) => {
            logger.debug?.(`android-forge: Kotlin ${version} download ${formatBytes(received)}${total > 0 ? ` / ${formatBytes(total)}` : ''}`)
          },
        })
        if (download.contentLength > 0 && download.bytes !== download.contentLength) {
          throw new Error(`下载不完整：收到 ${download.bytes} 字节，应为 ${download.contentLength} 字节，请重试。`)
        }
        if (expected > 0 && download.bytes !== expected) {
          logger.warn?.(`android-forge: Kotlin ${version} archive is ${download.bytes} bytes, catalog says ${expected}; the release asset may have been replaced`)
        }
        if (download.bytes === 0) throw new Error('下载到的 Kotlin 压缩包是空的，请重试。')
        await rename(partPath, archivePath)
        downloaded = true
        downloadedBytes = download.bytes
      }
      if (signal?.aborted === true) throw cancellationError()

      // 2. Extract into a private temp directory and validate the layout.
      await mkdir(extractDir, { recursive: true })
      logger.debug?.(`android-forge: extracting Kotlin ${version} into ${extractDir}`)
      await extractArchive(archivePath, extractDir, { signal })
      const top = await singleTopLevelDirectory(extractDir)
      const unpackedLauncher = launcherIn(top)
      if (unpackedLauncher === '') {
        throw new Error(`Kotlin 压缩包解压后没有 bin/${LAUNCHER_NAME}，压缩包可能不完整。`)
      }

      // 3. Move into place.
      await placeDirectory(top, target)
      placed = true
      const kotlinc = launcherIn(target)
      if (kotlinc === '') {
        throw new Error(`Kotlin 编译器已解压到 ${target}，但里面没有 bin/${LAUNCHER_NAME}。`)
      }

      // 4. Prove it runs and read its real version. A freshly unpacked compiler
      //    that cannot start is a JDK problem, and reporting it here is far
      //    more useful than an opaque compile failure later.
      const probed = await probeKotlinc(kotlinc, java, { signal })
      if (probed.version === '') {
        return cleanJson({
          ok: false,
          home: target,
          kotlinc,
          version,
          downloaded,
          bytes: downloadedBytes,
          durationMs: Date.now() - startedAt,
          stdlib: stdlibIn(target),
          code: 'kotlin/verify',
          message: `Kotlin 编译器已解压到 ${target}，但 ${LAUNCHER_NAME} -version 跑不起来（多半是 JDK 不兼容）：${oneLine(probed.text) || '没有任何输出'}`,
        })
      }
      const resolvedVersion = probed.version
      compilerCache = { home: target, kotlinc, version: resolvedVersion }
      logger.debug?.(`android-forge: Kotlin ${resolvedVersion} ready in ${target}`)
      return cleanJson({
        ok: true,
        home: target,
        kotlinc,
        version: resolvedVersion,
        downloaded,
        bytes: downloadedBytes,
        durationMs: Date.now() - startedAt,
        stdlib: stdlibIn(target),
        code: '',
        message: downloaded
          ? `已安装 Kotlin 编译器 ${resolvedVersion}（${formatBytes(downloadedBytes)}，用时 ${formatDuration(Date.now() - startedAt)}）：${target}`
          : `Kotlin 编译器 ${resolvedVersion} 已就绪：${target}`,
      })
    } catch (error) {
      const failure = /** @type {any} */ (error)
      const cancelled = failure?.code === 'kotlin/cancelled' || signal?.aborted === true
      if (placed) {
        // A half-placed tree is worse than none; the archive is kept so a retry
        // does not download 80 MB again.
        try {
          await rm(target, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      if (cancelled) {
        return ensureFailure(
          `已取消：Kotlin 编译器（${version}）安装被中止，下载缓存已清理。`,
          { version, code: 'kotlin/cancelled' },
        )
      }
      logger.warn?.(`android-forge: Kotlin ${version} install failed: ${String(failure?.message ?? error)}`)
      return ensureFailure(
        `安装 Kotlin 编译器 ${version} 失败：${oneLine(failure?.message ?? error, 300)}`,
        { version, home: placed ? target : '', code: 'kotlin/install' },
      )
    } finally {
      try {
        await rm(partPath, { force: true })
      } catch {
        /* ignore */
      }
      try {
        await rm(extractDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Make sure a Kotlin compiler is unpacked and runnable.
   *
   * Reruns are cheap: an existing extraction with `bin/kotlinc.bat` is reused,
   * and a complete archive in `downloads/` is not fetched again.
   *
   * @param {{ version?: string, dir?: string, signal?: AbortSignal }} [input]
   * @returns {Promise<{ ok: boolean, home: string, kotlinc: string, version: string, downloaded: boolean, message: string }>}
   */
  async function ensureCompiler(input = {}) {
    const signal = input?.signal
    const requested = typeof input?.version === 'string' && input.version.trim() !== ''
      ? input.version.trim()
      : DEFAULT_KOTLIN_VERSION
    const info = await dirs()
    const explicitDir = typeof input?.dir === 'string' && input.dir.trim() !== ''
    const target = explicitDir
      ? path.resolve(input.dir.trim())
      : path.join(info.root, `kotlin-${requested}`)
    const entry = KOTLIN_CATALOG.find(item => item.version === requested)

    if (signal?.aborted === true) {
      return ensureFailure(`已取消：Kotlin 编译器（${requested}）安装被中止。`, { version: requested, code: 'kotlin/cancelled' })
    }
    // `dir` only says *where* to install; the version still has to come from the
    // catalog, because the download URL is built from it.
    if (entry === undefined) {
      return ensureFailure(
        `不支持的 Kotlin 版本：${requested}。可选版本：${KOTLIN_CATALOG.map(item => item.version).join('、')}。`,
        { version: requested, code: 'kotlin/unknown-version' },
      )
    }

    /** The reuse answer for an existing tree. */
    const reuse = async () => {
      const kotlinc = launcherIn(target)
      if (kotlinc === '') return undefined
      const java = await javaHome()
      const known = entry?.version ?? versionFromPath(target) ?? ''
      const probed = await probeKotlinc(kotlinc, java, { signal })
      const version = probed.version !== '' ? probed.version : known
      compilerCache = { home: target, kotlinc, version }
      return cleanJson({
        ok: true,
        home: target,
        kotlinc,
        version,
        downloaded: false,
        bytes: 0,
        stdlib: stdlibIn(target),
        code: '',
        message: `Kotlin 编译器${version === '' ? '' : ` ${version}`} 已安装：${target}`,
      })
    }

    // Fast path: already unpacked (also covers a manual `dir`).
    const existing = await reuse()
    if (existing !== undefined) return existing

    if (await isDir(target)) {
      // The directory exists but holds no launcher. A directory this module
      // created itself is a crashed extraction and is cleared; a directory the
      // caller named explicitly is only accepted when empty, because deleting
      // their files is not this module's call.
      const owned = !explicitDir && isInside(info.root, target)
      if (owned || (await isEmptyDir(target))) {
        logger.warn?.(`android-forge: removing incomplete Kotlin install at ${target}`)
        await rm(target, { recursive: true, force: true })
      } else {
        return ensureFailure(
          `目标目录 ${target} 已存在，但里面没有 bin/${LAUNCHER_NAME}；请先清理它或换一个目录。`,
          { home: target, version: requested, code: 'kotlin/target-occupied' },
        )
      }
    }

    // Coordinate parallel installs of the same target, then re-check: the
    // caller that just finished may have installed it while we waited.
    return await withTargetLock(target, async () => {
      const ready = await reuse()
      if (ready !== undefined) return ready
      return await installCompiler({ entry, target, info, signal })
    })
  }

  // -------------------------------------------------------------------------
  // compile()
  // -------------------------------------------------------------------------

  /** Reuse the cached compiler, or install the default one. */
  async function resolveCompiler(signal) {
    if (compilerCache !== undefined && isFileSync(compilerCache.kotlinc)) {
      return {
        ok: true,
        home: compilerCache.home,
        kotlinc: compilerCache.kotlinc,
        version: compilerCache.version,
        downloaded: false,
        message: '',
      }
    }
    return await ensureCompiler({ signal })
  }

  /**
   * Compile Kotlin sources into a classes directory ready for `d8`.
   *
   * The class files are laid out exactly like `javac` output (package
   * directories below `outDir`), so the existing `d8` stage consumes
   * `classes/**\/*.class` unchanged. `runtimeJars` lists the Kotlin stdlib: it is
   * not on the compile output and must be added as a `d8` input, or the app
   * crashes on the device with `NoClassDefFoundError: kotlin/…`.
   *
   * The compiler's own `lib/kotlin-stdlib.jar` is added to the compile
   * classpath here (the shipped CLI does not add it itself), and the caller's
   * `classpath` entries are kept in order after `android.jar`.
   *
   * `classCount` is the number of `.class` files in `outDir` after the run. A
   * caller that shares `outDir` with `javac` therefore sees a cumulative count;
   * subtract the count taken before this call to get Kotlin's own output (that
   * is what `quick.js` reports in its stage text).
   *
   * On Windows the invocation may be handed over through an `@argfile` (see
   * {@link planInvocation}); `argsFile` reports that path when it happened, and
   * `command` is always the line that actually ran.
   *
   * @param {{
   *   sources?: readonly string[],
   *   outDir?: string,
   *   androidJar?: string,
   *   classpath?: readonly string[] | string,
   *   jvmTarget?: string,
   *   signal?: AbortSignal,
   *   cwd?: string,
   *   timeoutMs?: number,
   * }} [input]
   * @returns {Promise<{
   *   ok: boolean, classesDir: string, classCount: number, durationMs: number,
   *   command: string, argsFile: string, stdout: string, stderr: string,
   *   message: string, runtimeJars: string[], version: string, code: string,
   * }>}
   */
  async function compile(input = {}) {
    const startedAt = Date.now()
    const signal = input?.signal
    const sources = Array.isArray(input?.sources)
      ? input.sources.map(value => String(value ?? '').trim()).filter(value => value !== '')
      : []
    const outDir = typeof input?.outDir === 'string' && input.outDir.trim() !== ''
      ? path.resolve(input.outDir.trim())
      : ''
    /** @param {string} message @param {string} code */
    const failure = (message, code) => cleanJson({
      ok: false,
      classesDir: outDir,
      classCount: 0,
      durationMs: Date.now() - startedAt,
      command: '',
      argsFile: '',
      stdout: '',
      stderr: '',
      message,
      runtimeJars: [],
      version: '',
      code,
    })

    if (sources.length === 0) return failure('没有 Kotlin 源文件：sources 是空的。', 'kotlin/no-sources')
    if (outDir === '') return failure('没有指定 class 输出目录（outDir）。', 'kotlin/no-outdir')
    if (signal?.aborted === true) return failure('已取消。', 'kotlin/cancelled')

    const compiler = await resolveCompiler(signal)
    if (compiler.ok !== true) return failure(compiler.message, compiler.code ?? 'kotlin/no-compiler')
    const java = await javaHome()
    if (java === '') {
      return failure(
        'Kotlin 编译器需要 JDK 才能运行，但没有找到可用的 JDK。请在设置里填写 Java Home，或安装 JDK 17/21 后重试。',
        'kotlin/no-jdk',
      )
    }
    if (signal?.aborted === true) return failure('已取消。', 'kotlin/cancelled')

    await mkdir(outDir, { recursive: true })
    const stdlib = stdlibIn(compiler.home)
    // The compiler's own stdlib is not on the compile classpath of the shipped
    // versions (see the module header), so it is added explicitly. Kotlin
    // resolves `kotlin.*` from here; `d8` needs the same jar as an input.
    /** @type {string[]} */
    const extraClasspath = []
    if (Array.isArray(input?.classpath)) {
      for (const entry of input.classpath) {
        const text = typeof entry === 'string' ? entry.trim() : ''
        if (text !== '') extraClasspath.push(text)
      }
    } else if (typeof input?.classpath === 'string' && input.classpath.trim() !== '') {
      extraClasspath.push(input.classpath.trim())
    }
    if (stdlib !== '') extraClasspath.push(stdlib)
    const args = buildKotlincArgs({
      compiler: compiler.kotlinc,
      sources,
      androidJar: input?.androidJar,
      classpath: extraClasspath,
      outDir,
      jvmTarget: input?.jvmTarget,
    })
    const invocation = await planInvocation(args).catch(error => {
      logger.warn?.(`android-forge: cannot write the kotlinc argument file: ${String(error)}`)
      return undefined
    })
    if (invocation === undefined) {
      return failure(
        `无法写入 kotlinc 参数文件（临时目录不可写？）：${oneLine(String(/** @type {any} */ (error)) || '')}`,
        'kotlin/argsfile',
      )
    }
    const command = formatCommandLine(compiler.kotlinc, invocation.argv)
    logger.debug?.(`android-forge: kotlinc ${sources.length} source(s) -> ${outDir}${invocation.argsFile === '' ? '' : ` (args file ${invocation.argsFile})`}`)

    const result = await runCommand(compiler.kotlinc, invocation.argv, {
      cwd: typeof input?.cwd === 'string' && input.cwd.trim() !== '' ? path.resolve(input.cwd.trim()) : undefined,
      env: jvmEnv(java),
      timeoutMs: Number.isFinite(input?.timeoutMs) && Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : COMPILE_TIMEOUT_MS,
      signal,
      maxOutputChars: COMPILE_OUTPUT_LIMIT,
      raw: true,
    })
    const durationMs = Date.now() - startedAt
    const stdout = String(result.stdout ?? '').trim()
    const stderr = String(result.stderr ?? '').trim()
    const detail = [stdout, stderr].filter(part => part !== '').join('\n')
    const classCount = await countClassFiles(outDir)
    const runtimeJars = stdlib === '' ? [] : [stdlib]
    const base = {
      classesDir: outDir,
      classCount,
      command,
      argsFile: invocation.argsFile,
      stdout,
      stderr,
      runtimeJars,
      version: compiler.version,
    }

    if (signal?.aborted === true || result.cancelled === true) {
      return cleanJson({ ...base, ok: false, durationMs, code: 'kotlin/cancelled', message: '已取消：Kotlin 编译被中止。' })
    }
    if (result.ok !== true) {
      const classified = classifyKotlinFailure(detail || `kotlinc 退出码 ${result.code ?? '未知'}`, result.code)
      return cleanJson({
        ...base,
        ok: false,
        durationMs,
        code: 'kotlin/compile',
        message: classified.message,
      })
    }
    if (classCount === 0) {
      return cleanJson({
        ...base,
        ok: false,
        durationMs,
        code: 'kotlin/empty',
        message: 'kotlinc 跑完了但没有产生任何 .class 文件，检查源文件是否被包在 main 之外（或包名与目录不匹配）。',
      })
    }
    return cleanJson({
      ...base,
      ok: true,
      durationMs,
      code: '',
      message: `Kotlin 编译完成：${sources.length} 个源文件 → ${classCount} 个 class（${formatDuration(durationMs)}）`,
    })
  }

  // -------------------------------------------------------------------------
  // status()
  // -------------------------------------------------------------------------

  /** The first installed compiler, newest catalogued version first. */
  async function findInstalled(info) {
    if (compilerCache !== undefined && launcherIn(compilerCache.home) !== '') return compilerCache
    for (const entry of KOTLIN_CATALOG) {
      const home = path.join(info.root, `kotlin-${entry.version}`)
      const kotlinc = launcherIn(home)
      if (kotlinc !== '') return { home, kotlinc, version: entry.version }
    }
    return undefined
  }

  /**
   * What is installed right now. Never downloads or creates directories.
   *
   * @returns {Promise<{
   *   ok: boolean,
   *   compiler: { home: string, kotlinc: string, version: string } | null,
   *   dirs: { root: string, downloads: string },
   *   message: string,
   * }>}
   */
  async function status() {
    const info = await dirs()
    const found = await findInstalled(info)
    const dirsResult = { root: info.root, downloads: info.downloads }
    if (found === undefined) {
      const version = DEFAULT_KOTLIN_VERSION
      return cleanJson({
        ok: false,
        compiler: null,
        dirs: dirsResult,
        message: `还没有安装 Kotlin 编译器；第一次编译会自动下载到 ${path.join(info.root, `kotlin-${version}`)}（约 ${formatBytes(KOTLIN_CATALOG[0].bytes)}）。`,
      })
    }
    const java = await javaHome()
    const suffix = java === ''
      ? '（还没找到 JDK，编译前需要先在设置里填 Java Home）'
      : `（JDK：${java}）`
    return cleanJson({
      ok: true,
      compiler: { home: found.home, kotlinc: found.kotlinc, version: found.version },
      dirs: dirsResult,
      message: `Kotlin 编译器${found.version === '' ? '' : ` ${found.version}`} 已安装：${found.home}${suffix}`,
    })
  }

  return { ensureCompiler, compile, status }
}


