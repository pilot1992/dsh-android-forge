/**
 * Choosing, downloading, and installing the JDK and Gradle this plugin runs.
 *
 * A machine can have several JDKs and several Gradle distributions, and the one
 * that happens to be first on PATH is often the wrong one: during the Android
 * spike this machine's default JDK 27 made every Gradle build fail with
 * "Unsupported class file major version 71" because Gradle 8.x/9.x stop at JDK
 * 23. The useful answer is therefore not "here is a diagnostic" but "here is
 * every JDK I can see, here is which one is in use, here is whether it can run
 * the Gradle you have, and here is a button that installs JDK 21 for you".
 *
 * That splits into three jobs, each with its own risk and its own narrow rule:
 *
 * - **Scan** (`state`). Candidates come from settings, `JAVA_HOME`, the
 *   registry, Program Files, Android Studio's JBR, the Gradle wrapper cache,
 *   and the plugin's own toolchains directory. Every probe is bounded (15 s for
 *   `java -version`, 60 s for `gradle --version`) and cached, because the
 *   settings page polls this.
 * - **Download** (`versions` + `install`). Only the fixed catalog below is ever
 *   fetched — the caller picks a *version*, never a URL, so this cannot become
 *   an arbitrary-download gadget. Redirects (Adoptium and Gradle both answer
 *   307 → GitHub → release-assets) are followed, progress is reported against
 *   `content-length`, and the task's abort signal tears the transfer down and
 *   deletes the `.part` file.
 * - **Unpack** (`install`). A zip from the internet is untrusted input: every
 *   entry name is checked (no absolute path, no `..`) *before* `tar.exe` runs,
 *   and after it runs the tree must be exactly one top-level directory with no
 *   link escaping the temporary directory. Only then is it moved into
 *   `<toolchains>` and written into settings.
 *
 * @module dsh-android-forge/lib/toolchain
 */

import { statSync } from 'node:fs'
import { cp, mkdir, open, readdir, readFile, readlink, rename, rm, stat } from 'node:fs/promises'
import { get as httpsGet } from 'node:https'
import { homedir } from 'node:os'
import path from 'node:path'

import { JAVA_ENV, resolveExecutable, runProcess } from 'dsh-android-forge/lib/process.js'
import { cleanJson, compareVersionsDesc, formatBytes, oneLine, shortId, sleep } from 'dsh-android-forge/lib/util.js'

// ---------------------------------------------------------------------------
// Fixed catalog: the only things this module ever downloads
// ---------------------------------------------------------------------------

/** Adoptium binary endpoint; only the major version and platform vary. */
const ADOPTIUM_BINARY = 'https://api.adoptium.net/v3/binary/latest'

/** Where Gradle publishes its version index. */
export const GRADLE_VERSIONS_URL = 'https://services.gradle.org/versions/all'

/** Where Gradle distributions live. */
const GRADLE_DISTRIBUTION_BASE = 'https://services.gradle.org/distributions'

/**
 * JDKs the settings page can one-click install.
 *
 * Two sources are offered for the same major because they fail independently:
 * Adoptium redirects to GitHub release assets (200 MB) and Microsoft serves the
 * same OpenJDK build from its own CDN, which supports HTTP `Range` and stayed
 * reachable while `github.com:443` timed out on this machine. `version` is the
 * catalogue key and also names the install directory (`jdk-21`, `jdk-21-ms`),
 * so the two can coexist.
 *
 * `bytes` are the measured sizes of the redirect targets, used only to show a
 * download size before the user commits.
 */
export const JDK_CATALOG = Object.freeze([
  Object.freeze({
    version: '21',
    label: 'Temurin 21 (LTS)',
    vendor: 'Adoptium',
    url: `${ADOPTIUM_BINARY}/21/ga/windows/x64/jdk/hotspot/normal/eclipse`,
    bytes: 205_447_663,
  }),
  Object.freeze({
    version: '21-ms',
    label: 'Microsoft OpenJDK 21.0.13 (LTS)',
    vendor: 'Microsoft',
    url: 'https://aka.ms/download-jdk/microsoft-jdk-21.0.13.1-1-windows-x64.zip',
    bytes: 202_060_375,
  }),
  Object.freeze({
    version: '17',
    label: 'Temurin 17 (LTS)',
    vendor: 'Adoptium',
    url: `${ADOPTIUM_BINARY}/17/ga/windows/x64/jdk/hotspot/normal/eclipse`,
    bytes: 191_150_540,
  }),
  Object.freeze({
    version: '17-ms',
    label: 'Microsoft OpenJDK 17 (LTS)',
    vendor: 'Microsoft',
    // Microsoft's own "latest 17" alias; a patch-pinned aka.ms link is retired
    // as soon as the next update ships.
    url: 'https://aka.ms/download-jdk/microsoft-jdk-17-windows-x64.zip',
    bytes: 187_838_519,
  }),
])

/**
 * Gradle distributions known to exist, used when the live index is unreachable.
 *
 * They are also accepted by {@link install} when the live catalog happens to
 * list newer patches only, which is how the contract's 8.11.1 end-to-end case
 * keeps working after a Gradle release moves the "latest eight" forward.
 */
export const GRADLE_FALLBACK_VERSIONS = Object.freeze([
  '8.11.1', '8.10.2', '8.9', '8.7', '8.5', '8.13', '9.0.0', '9.1.0',
])

/** How many stable Gradle versions the page offers. */
export const GRADLE_CATALOG_LIMIT = 8

/** Build the distribution URL for one Gradle version (never a caller URL). */
function gradleDownloadUrl(version) {
  return `${GRADLE_DISTRIBUTION_BASE}/gradle-${version}-bin.zip`
}

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** `java -version` / `javac` probes. */
const VERSION_TIMEOUT_MS = 15_000

/** `gradle --version` while scanning (contract: 60 s). */
const GRADLE_VERSION_TIMEOUT_MS = 60_000

/** `gradle --version` right after an install; a cold JVM may be slow. */
const GRADLE_VERIFY_TIMEOUT_MS = 180_000

/** One registry query. */
const REGISTRY_TIMEOUT_MS = 5_000

/** The Gradle version index (contract: 60 s). */
const CATALOG_TIMEOUT_MS = 60_000

/** Overall deadline for one archive download (contract: 30 min). */
const DOWNLOAD_TIMEOUT_MS = 1_800_000

/**
 * Socket inactivity timeout for one archive request.
 *
 * A live but slow link must not be killed (this network delivers a 200 MB JDK
 * at well under 1 MB/s for minutes at a time), so this is a stall detector, not
 * a deadline; the real deadline is `DOWNLOAD_TIMEOUT_MS`.
 */
const SOCKET_IDLE_TIMEOUT_MS = 180_000

/** `tar -tf` / `tar -xf`; a 200 MB JDK takes a while on a slow disk. */
const EXTRACT_TIMEOUT_MS = 600_000

/** Redirect hops allowed while downloading (contract: 5). */
const MAX_REDIRECTS = 5

/** Attempts for one download; a dropped connection resumes from `.part`. */
const MAX_DOWNLOAD_ATTEMPTS = 3

/** Pause before retry 2 and retry 3, in milliseconds. */
const RETRY_BACKOFF_MS = Object.freeze([2_000, 5_000])

/** Most JDK candidates probed in one scan. */
const MAX_JDK_CANDIDATES = 12

/** Most Gradle candidates probed in one scan. */
const MAX_GRADLE_CANDIDATES = 12

/** Directory listings are capped so a huge folder cannot stall a scan. */
const MAX_DIR_ENTRIES = 60

/** How long a whole scan stays fresh. */
const STATE_TTL_MS = 5_000

/** How long one `java -version` answer stays fresh. */
const JAVA_VERSION_TTL_MS = 60_000

/** How long one `gradle --version` answer stays fresh (contract: 60 s). */
const GRADLE_VERSION_TTL_MS = 60_000

/** How long the Gradle version index stays fresh (contract: 10 min). */
const CATALOG_TTL_MS = 600_000

/** How long a measured directory size stays fresh. */
const SIZE_TTL_MS = 600_000

/** Wall-clock budget for measuring one installed directory. */
const SIZE_BUDGET_MS = 3_000

/** Entry budget for the same measurement. */
const SIZE_ENTRY_LIMIT = 40_000

/** JDK majors Gradle 8.x/9.x accept (contract: 17–23). */
const GRADLE_JDK_MIN = 17
const GRADLE_JDK_MAX = 23

/** JDK binary names for this platform. */
const JDK_BINARIES = process.platform === 'win32'
  ? Object.freeze({ java: 'java.exe', javac: 'javac.exe' })
  : Object.freeze({ java: 'java', javac: 'javac' })

/** Gradle launcher names inside `<dist>/bin`, most specific first. */
const GRADLE_LAUNCHERS = process.platform === 'win32'
  ? Object.freeze(['gradle.bat', 'gradle'])
  : Object.freeze(['gradle', 'gradle.bat'])

/** Directories that commonly hold a full JDK on Windows. */
const COMMON_JDK_ROOTS = [
  'C:\\Program Files\\Java',
  'C:\\Program Files\\Eclipse Adoptium',
  'C:\\Program Files\\Amazon Corretto',
  'C:\\Program Files\\Zulu',
  'C:\\Program Files\\BellSoft',
  'D:\\Program Files\\Java',
  'D:\\Program Files\\Eclipse Adoptium',
]

/** Microsoft's JDK lives one level below its own directory. */
const MICROSOFT_JDK_ROOT = 'C:\\Program Files\\Microsoft'

/** Android Studio bundles a JBR that is a complete JDK. */
const ANDROID_STUDIO_JBR = [
  'C:\\Program Files\\Android\\Android Studio\\jbr',
  'D:\\Program Files\\Android\\Android Studio\\jbr',
]

/** Registry locations that record a JDK home (best effort; failures are silent). */
const REGISTRY_KEYS = [
  'HKLM\\SOFTWARE\\JavaSoft\\JDK',
  'HKLM\\SOFTWARE\\WOW6432Node\\JavaSoft\\JDK',
  'HKLM\\SOFTWARE\\Eclipse Adoptium',
  'HKLM\\SOFTWARE\\Microsoft',
]

// ---------------------------------------------------------------------------
// Small filesystem helpers
// ---------------------------------------------------------------------------

/** True when the path is an existing file. */
function isFile(target) {
  if (typeof target !== 'string' || target === '') return false
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/** True when the path is an existing directory. */
function isDir(target) {
  if (typeof target !== 'string' || target === '') return false
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** First existing file among the candidates, or an empty string. */
function firstFile(candidates) {
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return ''
}

/** Directory listing that never throws, capped at `limit` entries. */
async function listDir(dir, limit = MAX_DIR_ENTRIES) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.slice(0, limit)
  } catch {
    return []
  }
}

/** Normalise a path for comparisons: absolute, lower case (Windows is case-blind). */
function pathKey(target) {
  const text = typeof target === 'string' ? target.trim() : ''
  if (text === '') return ''
  try {
    return path.resolve(text).toLowerCase()
  } catch {
    return text.toLowerCase()
  }
}

/** True when `child` is `parent` itself or lives below it. */
function isInside(parent, child) {
  const base = pathKey(parent)
  const target = pathKey(child)
  if (base === '' || target === '') return false
  return target === base || target.startsWith(`${base}${path.sep}`)
}

/** Absolute home for a JDK launcher (`…\bin\java.exe` → `…`). */
function homeOfBinary(binary) {
  const file = typeof binary === 'string' ? binary : ''
  if (file === '') return ''
  const binDir = path.dirname(file)
  return path.basename(binDir).toLowerCase() === 'bin' ? path.dirname(binDir) : binDir
}

/** Gradle launcher inside one distribution directory, or an empty string. */
function gradleLauncherIn(dir) {
  return firstFile(GRADLE_LAUNCHERS.map(name => path.join(dir, 'bin', name)))
}

/** Pull `8.11.1` out of `…\gradle-8.11.1\bin\gradle.bat`. */
function versionFromPath(target) {
  const match = /gradle-([0-9][0-9.]*)/.exec(String(target ?? ''))
  return match === null ? '' : match[1].replace(/\.$/, '')
}

/** Major component of a dotted version, or 0. */
function majorOf(version) {
  const match = /^(\d+)/.exec(String(version ?? ''))
  return match === null ? 0 : Number(match[1])
}

/** Toolchains root used when the user configured none. */
function defaultToolchainsDir() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = configured !== '' ? configured : path.join(homedir(), '.dsh')
  return path.join(home, 'android-forge', 'toolchains')
}

// ---------------------------------------------------------------------------
// Version parsing and compatibility
// ---------------------------------------------------------------------------

/**
 * Guess the vendor from a JDK path and the text `java -version` printed.
 *
 * Paths are more reliable than the banner (Oracle's banner does not say
 * "Oracle"), and the contract wants a guess over a wrong answer, so anything
 * unrecognised stays `unknown`.
 *
 * @param {string} home
 * @param {string} [text]
 */
export function vendorOf(home, text = '') {
  const hints = `${String(home ?? '')} ${String(text ?? '')}`
  if (/temurin|adoptium/i.test(hints)) return 'Adoptium'
  if (/microsoft|msft/i.test(hints)) return 'Microsoft'
  if (/corretto|zulu|azul|bellsoft|liberica|semeru|ibm/i.test(hints)) return 'unknown'
  if (/oracle|javapath|\\java\\/i.test(hints)) return 'Oracle'
  return 'unknown'
}

/**
 * Parse a JDK version out of `java -version` output.
 *
 * Both banners are common:
 *   `openjdk version "21.0.13" 2026-01-15`   (Temurin, Microsoft, Corretto)
 *   `java version "27.0.1.0.3" 2026-10-25`   (Oracle)
 *
 * @param {unknown} text
 * @returns {{ version: string, major: number }}
 */
export function parseJavaVersionText(text) {
  const source = String(text ?? '')
  const match = /(?:openjdk|java)\s+version\s+"([^"]+)"/i.exec(source)
    ?? /version\s+"([^"]+)"/i.exec(source)
  const version = match === null ? '' : match[1].trim()
  return { version, major: majorOf(version) }
}

/**
 * Parse a Gradle version out of `gradle --version`.
 * @param {unknown} text
 */
export function parseGradleVersionText(text) {
  const match = /Gradle\s+([0-9][0-9.]*)/i.exec(String(text ?? ''))
  return match === null ? '' : match[1].replace(/\.$/, '')
}

/**
 * Whether a JDK major can run a Gradle version, and the sentence to show.
 *
 * Gradle 8.x and 9.x support JDK 17–23; a newer JDK fails at the first class
 * file with "Unsupported class file major version 71", which is exactly the
 * failure this whole module exists to prevent.
 *
 * `compat` is the coarse label the settings page renders (「太新」/「太旧」);
 * `compatible` stays the exact tri-state the contract specifies.
 *
 * @param {number} javaMajor
 * @param {string} gradleVersion
 * @returns {{ compatible: boolean | null, compat: 'ok'|'too-new'|'too-old'|'unknown', note: string }}
 */
export function compatibilityNote(javaMajor, gradleVersion) {
  const version = String(gradleVersion ?? '')
  const gradleMajor = majorOf(version)
  if (gradleMajor === 0) {
    return { compatible: null, compat: 'unknown', note: '未检测到 Gradle，无法判断兼容性。' }
  }
  if (!Number.isFinite(javaMajor) || javaMajor <= 0) {
    return {
      compatible: null,
      compat: 'unknown',
      note: `没有读到 JDK 版本，无法判断能否配合 Gradle ${version}。`,
    }
  }
  if (javaMajor > GRADLE_JDK_MAX) {
    return {
      compatible: false,
      compat: 'too-new',
      note: `对 Gradle ${version} 太新，需要 ${GRADLE_JDK_MIN}–${GRADLE_JDK_MAX}。`,
    }
  }
  if (javaMajor < GRADLE_JDK_MIN) {
    return {
      compatible: false,
      compat: 'too-old',
      note: `对 Gradle ${version} 太旧，需要 ${GRADLE_JDK_MIN} 以上。`,
    }
  }
  if (gradleMajor > 9) {
    return {
      compatible: true,
      compat: 'ok',
      note: `Gradle ${version} 对 JDK ${javaMajor} 的支持未在本机验证。`,
    }
  }
  return { compatible: true, compat: 'ok', note: `可以配合 Gradle ${version} 使用。` }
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

/** Total byte length from `Content-Range: bytes 100-199/2000`, or 0. */
function totalFromContentRange(value) {
  const match = /\/(\d+)\s*$/.exec(String(value ?? ''))
  return match === null ? 0 : Number(match[1])
}

/** Size of a file in bytes, or 0 when it is missing. */
async function fileSizeOf(target) {
  try {
    const info = await stat(target)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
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

/** An error that means "the task was cancelled", not "the server failed". */
function cancellationError() {
  const error = new Error('已取消。')
  error.code = 'toolchain/cancelled'
  return error
}

/**
 * An error worth retrying never is a server verdict: a 404, a broken redirect
 * chain, or an invalid URL will answer the same way again.
 */
function fatalDownloadError(message) {
  const error = new Error(message)
  /** @type {any} */ (error).retryable = false
  return error
}

/**
 * Real HTTP GET returning a stream.
 *
 * `fetchImpl` exists so tests never download 200 MB; this is what runs in the
 * product. Redirects are handled by the caller (it must see the 30x), so this
 * deliberately does not follow them, and `options.headers` is how a resumed
 * download sends `Range`.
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
    const headers = { 'user-agent': 'dsh-android-forge/1.0 (toolchain)', ...(options.headers ?? {}) }
    const request = httpsGet(target, { headers }, response => {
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
    // Socket inactivity, not total transfer time: a slow but live download is
    // fine, a dead connection is not.
    request.setTimeout(Number.isFinite(options.timeoutMs) ? options.timeoutMs : SOCKET_IDLE_TIMEOUT_MS, () => {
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
// The factory
// ---------------------------------------------------------------------------

/**
 * Create the toolchain service.
 *
 * @param {{
 *   env: any,
 *   settings: ReturnType<import('./settings.js').createSettings>,
 *   tasks: ReturnType<import('./tasks.js').createTasks>,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   fetchImpl?: (url: string, options?: {
 *     signal?: AbortSignal,
 *     timeoutMs?: number,
 *     headers?: Record<string, string>,
 *   }) => Promise<{
 *     status: number,
 *     headers?: Record<string, unknown>,
 *     stream?: any,
 *     destroy?: () => void,
 *   }>,
 *   execImpl?: (command: string, args?: readonly string[], options?: Record<string, unknown>) => Promise<{
 *     ok?: boolean, code?: number | null, stdout?: string, stderr?: string, cancelled?: boolean,
 *   }>,
 * }} options
 */
export function createToolchain(options = {}) {
  const { env, settings, tasks } = options
  const logger = options.logger ?? {}
  /** Download seam: production uses `https`, tests inject bytes. */
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : realFetch
  /**
   * Version-probe seam. Extraction always goes through `runProcess`, so a test
   * can fake `java -version` without faking `tar.exe`.
   */
  const execImpl = typeof options.execImpl === 'function' ? options.execImpl : runProcess

  /** `java -version` answers by launcher path. */
  const javaVersionCache = new Map()
  /** `gradle --version` answers by launcher path. */
  const gradleVersionCache = new Map()
  /** Measured directory sizes by path. */
  const sizeCache = new Map()
  /** Registry JDK homes, and when they were read. */
  let registryCache = { at: 0, homes: /** @type {string[]} */ ([]) }
  /** Last `versions()` answer. */
  let catalogCache
  /** Last `state()` answer. */
  let stateCache
  /** Installs that are running right now: `{ taskId, kind, version }`. */
  const activeInstalls = []
  /** Resolved `tar` executable ('' when the machine has none). */
  let tarPathCache

  // -------------------------------------------------------------------------
  // Settings and directories
  // -------------------------------------------------------------------------

  /** Current settings snapshot, tolerating a stub in tests. */
  function readSettings() {
    try {
      const value = settings?.get?.()
      return value !== undefined && value !== null ? value : {}
    } catch (error) {
      logger.warn?.(`android-forge: 读取设置失败：${String(error)}`)
      return {}
    }
  }

  /** The `paths` section of the settings snapshot. */
  function readPaths() {
    const config = readSettings()
    const paths = config?.paths
    return paths !== undefined && paths !== null ? paths : {}
  }

  /** `{ root, jdks, gradles, downloads }`, created lazily by installs. */
  async function dirs() {
    const config = readSettings()
    const configured = typeof config?.toolchains?.dir === 'string' ? config.toolchains.dir.trim() : ''
    const root = path.resolve(configured !== '' ? configured : defaultToolchainsDir())
    return {
      root,
      jdks: path.join(root, 'jdks'),
      gradles: path.join(root, 'gradles'),
      downloads: path.join(root, 'downloads'),
    }
  }

  /** Create the toolchains tree (jdks/, gradles/, downloads/). */
  async function ensureDirs(info) {
    await Promise.all([
      mkdir(info.jdks, { recursive: true }),
      mkdir(info.gradles, { recursive: true }),
      mkdir(info.downloads, { recursive: true }),
    ])
  }

  /** Settings snapshot limited to the two toolchain paths. */
  function toolchainPaths() {
    const paths = readPaths()
    return {
      javaHome: typeof paths.javaHome === 'string' ? paths.javaHome : '',
      gradle: typeof paths.gradle === 'string' ? paths.gradle : '',
    }
  }

  /** The `paths.gradle` value for a distribution root or a launcher path. */
  function gradlePathFor(target) {
    if (isFile(target)) return target
    return gradleLauncherIn(target) || target
  }

  /**
   * Point settings at an installed or chosen tool.
   *
   * `update()` replaces the `paths` object wholesale, so the whole section is
   * merged here — otherwise picking a JDK would erase the SDK path.
   */
  async function applySettings(kind, target) {
    const config = readSettings()
    const paths = { ...(config?.paths ?? {}) }
    if (kind === 'jdk') paths.javaHome = target
    else if (kind === 'gradle') paths.gradle = gradlePathFor(target)
    await settings.update({ paths })
    env?.invalidate?.()
    stateCache = undefined
    return toolchainPaths()
  }

  /** Clear one toolchain path in settings. */
  async function clearSetting(kind) {
    const config = readSettings()
    const paths = { ...(config?.paths ?? {}) }
    if (kind === 'jdk') paths.javaHome = ''
    else paths.gradle = ''
    await settings.update({ paths })
    env?.invalidate?.()
    stateCache = undefined
    return toolchainPaths()
  }

  // -------------------------------------------------------------------------
  // Bounded command helpers
  // -------------------------------------------------------------------------

  /** Run a probe command through the injectable seam, never throwing. */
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
    const candidates = process.platform === 'win32'
      ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')]
      : []
    tarPathCache = resolveExecutable(candidates, ['tar'])
    return tarPathCache
  }

  /** Environment for a `java -version` probe: English and UTF-8 (see process.js). */
  function javaProbeEnv() {
    return { ...JAVA_ENV }
  }

  /** Environment for a `gradle --version` probe: the JDK a build would use. */
  function gradleProbeEnv() {
    const home = toolchainPaths().javaHome
      || (typeof process.env.JAVA_HOME === 'string' ? process.env.JAVA_HOME : '')
    return home === '' ? { ...JAVA_ENV } : { ...JAVA_ENV, JAVA_HOME: home }
  }

  // -------------------------------------------------------------------------
  // Version probing with caches
  // -------------------------------------------------------------------------

  /** Read `JAVA_VERSION` out of a JDK's `release` file. */
  async function readReleaseFile(home) {
    try {
      const text = await readFile(path.join(home, 'release'), 'utf8')
      const match = /^JAVA_VERSION="?([^"\r\n]+)"?/m.exec(text)
      return { version: match?.[1]?.trim() ?? '', text }
    } catch {
      return { version: '', text: '' }
    }
  }

  /**
   * Version of the JDK a launcher belongs to.
   * @returns {Promise<{ version: string, text: string }>}
   */
  async function javaVersionOf(launcher, refresh) {
    const key = pathKey(launcher)
    const cached = javaVersionCache.get(key)
    if (!refresh && cached !== undefined && Date.now() - cached.at < JAVA_VERSION_TTL_MS) return cached.value
    const result = await runCommand(launcher, ['-version'], { timeoutMs: VERSION_TIMEOUT_MS, env: javaProbeEnv() })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    let version = parseJavaVersionText(text).version
    if (version === '') {
      // Every modern JDK ships a `release` file; use it when the launcher
      // cannot run (a broken JAVA_TOOL_OPTIONS, or a test's placeholder).
      const release = await readReleaseFile(homeOfBinary(launcher))
      if (release.version !== '') version = release.version
    }
    const value = { version, text }
    javaVersionCache.set(key, { at: Date.now(), value })
    return value
  }

  /**
   * Version of a Gradle distribution, falling back to the path name.
   * @returns {Promise<{ version: string, text: string }>}
   */
  async function gradleVersionOf(launcher, refresh) {
    const key = pathKey(launcher)
    const cached = gradleVersionCache.get(key)
    if (!refresh && cached !== undefined && Date.now() - cached.at < GRADLE_VERSION_TTL_MS) return cached.value
    const result = await runCommand(launcher, ['--version'], { timeoutMs: GRADLE_VERSION_TIMEOUT_MS, env: gradleProbeEnv() })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    const version = parseGradleVersionText(text) || versionFromPath(launcher)
    const value = { version, text }
    gradleVersionCache.set(key, { at: Date.now(), value })
    return value
  }

  // -------------------------------------------------------------------------
  // Candidate discovery
  // -------------------------------------------------------------------------

  /**
   * JDK homes recorded in the registry.
   *
   * The keys are best effort: an installer that only shipped `javapath` shims
   * (this machine's Oracle JDK 27) leaves no `JavaHome` value anywhere, and the
   * query failing must never break a scan.
   */
  async function registryJavaHomes(refresh) {
    if (process.platform !== 'win32') return []
    if (!refresh && registryCache.at !== 0 && Date.now() - registryCache.at < 300_000) return registryCache.homes
    const regExe = resolveExecutable(
      [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')],
      ['reg'],
    )
    if (regExe === '') {
      registryCache = { at: Date.now(), homes: [] }
      return []
    }
    const homes = []
    const seen = new Set()
    for (const key of REGISTRY_KEYS) {
      const result = await runCommand(regExe, ['query', key, '/s', '/f', 'JavaHome', '/d'], { timeoutMs: REGISTRY_TIMEOUT_MS })
      for (const line of `${result.stdout}\n${result.stderr}`.split(/\r?\n/)) {
        const match = /JavaHome\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line.trim())
        if (match === null) continue
        const home = match[1].trim().replace(/^"(.*)"$/, '$1')
        if (home === '' || seen.has(pathKey(home))) continue
        seen.add(pathKey(home))
        homes.push(home)
      }
    }
    registryCache = { at: Date.now(), homes }
    return homes
  }

  /**
   * JDK homes under one directory, following one or two wrapper levels.
   *
   * `Program Files\Java\latest\jdk-27` and
   * `%LOCALAPPDATA%\Programs\Eclipse Adoptium\jdk-21…` both need the extra
   * level, while `Program Files\Microsoft\jdk-17…` needs none.
   *
   * @param {string} root
   * @param {number} depth
   */
  async function jdkHomesUnder(root, depth) {
    const out = []
    for (const entry of await listDir(root, 40)) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(root, entry.name)
      const hasBinaries = isFile(path.join(candidate, 'bin', JDK_BINARIES.javac))
        || isFile(path.join(candidate, 'bin', JDK_BINARIES.java))
      if (hasBinaries) {
        out.push(candidate)
        continue
      }
      if (depth > 0) out.push(...await jdkHomesUnder(candidate, depth - 1))
    }
    return out
  }

  /** Every JDK home worth listing, with where it came from. */
  async function collectJdkCandidates(config, refresh) {
    /** @type {Array<{ home: string, source: string }>} */
    const out = []
    const seen = new Set()
    const push = (home, source) => {
      const raw = typeof home === 'string' ? home.trim().replace(/^"(.*)"$/, '$1') : ''
      if (raw === '') return
      let resolved
      try {
        resolved = path.resolve(raw)
      } catch {
        return
      }
      const key = pathKey(resolved)
      if (key === '' || seen.has(key) || !isDir(resolved)) return
      seen.add(key)
      out.push({ home: resolved, source })
    }

    push(config?.paths?.javaHome, 'settings')
    push(process.env.JAVA_HOME, 'JAVA_HOME')
    for (const home of await registryJavaHomes(refresh)) push(home, 'registry')
    for (const root of COMMON_JDK_ROOTS) {
      for (const home of await jdkHomesUnder(root, 1)) push(home, 'common-dir')
    }
    for (const home of await jdkHomesUnder(MICROSOFT_JDK_ROOT, 1)) push(home, 'common-dir')
    const localAppData = typeof process.env.LOCALAPPDATA === 'string' ? process.env.LOCALAPPDATA.trim() : ''
    if (localAppData !== '') {
      for (const home of await jdkHomesUnder(path.join(localAppData, 'Programs'), 2)) push(home, 'common-dir')
    }
    for (const jbr of ANDROID_STUDIO_JBR) {
      if (isFile(path.join(jbr, 'bin', JDK_BINARIES.javac))) push(jbr, 'android-studio')
    }
    const info = await dirs()
    for (const home of await jdkHomesUnder(info.jdks, 0)) push(home, 'toolchains')
    return out
  }

  /** One launcher per Gradle distribution inside the wrapper cache. */
  async function wrapperGradleLaunchers() {
    const configured = typeof process.env.GRADLE_USER_HOME === 'string' ? process.env.GRADLE_USER_HOME.trim() : ''
    const userHome = configured !== '' ? configured : path.join(homedir(), '.gradle')
    const distsDir = path.join(userHome, 'wrapper', 'dists')
    const out = []
    for (const dist of await listDir(distsDir, 60)) {
      if (!dist.isDirectory()) continue
      const distPath = path.join(distsDir, dist.name)
      let bestLauncher = ''
      let bestVersion = ''
      for (const hash of await listDir(distPath, 12)) {
        if (!hash.isDirectory()) continue
        const hashPath = path.join(distPath, hash.name)
        for (const unpacked of await listDir(hashPath, 12)) {
          if (!unpacked.isDirectory()) continue
          const launcher = gradleLauncherIn(path.join(hashPath, unpacked.name))
          if (launcher === '') continue
          const version = versionFromPath(unpacked.name)
          if (bestLauncher === '' || compareVersionsDesc(version, bestVersion) < 0) {
            bestLauncher = launcher
            bestVersion = version
          }
        }
      }
      if (bestLauncher !== '') out.push(bestLauncher)
    }
    return out
  }

  /** Every Gradle launcher worth listing, with where it came from. */
  async function collectGradleCandidates(config, info) {
    /** @type {Array<{ path: string, kind: string }>} */
    const out = []
    const seen = new Set()
    const push = (launcher, kind) => {
      const raw = typeof launcher === 'string' ? launcher.trim().replace(/^"(.*)"$/, '$1') : ''
      if (raw === '') return
      let resolved
      try {
        resolved = path.resolve(raw)
      } catch {
        return
      }
      const key = pathKey(resolved)
      if (key === '' || seen.has(key) || !isFile(resolved)) return
      seen.add(key)
      out.push({ path: resolved, kind })
    }

    push(config?.paths?.gradle, 'settings')
    push(resolveExecutable([], ['gradle']), 'path')
    for (const launcher of await wrapperGradleLaunchers()) push(launcher, 'wrapper-cache')
    for (const entry of await listDir(info.gradles, 40)) {
      if (!entry.isDirectory()) continue
      push(gradleLauncherIn(path.join(info.gradles, entry.name)), 'toolchains')
    }
    return out
  }

  // -------------------------------------------------------------------------
  // Installed-directory measurement
  // -------------------------------------------------------------------------

  /** Bounded recursive size of one directory (cached for the page). */
  async function directorySize(dir) {
    const cached = sizeCache.get(pathKey(dir))
    if (cached !== undefined && Date.now() - cached.at < SIZE_TTL_MS) return cached.bytes
    const startedAt = Date.now()
    let total = 0
    let entries = 0
    const stack = [dir]
    while (stack.length > 0 && entries < SIZE_ENTRY_LIMIT && Date.now() - startedAt < SIZE_BUDGET_MS) {
      const current = stack.pop()
      let listing
      try {
        listing = await readdir(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of listing) {
        entries += 1
        if (entries > SIZE_ENTRY_LIMIT || Date.now() - startedAt > SIZE_BUDGET_MS) break
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
          continue
        }
        if (!entry.isFile()) continue
        try {
          total += (await stat(full)).size
        } catch {
          /* a file that vanished mid-walk */
        }
      }
    }
    sizeCache.set(pathKey(dir), { at: Date.now(), bytes: total })
    return total
  }

  /** Directories under `<toolchains>/jdks|gradles`, i.e. what this plugin installed. */
  async function listInstalls(info) {
    const out = []
    for (const entry of await listDir(info.jdks, 40)) {
      if (!entry.isDirectory()) continue
      const target = path.join(info.jdks, entry.name)
      const release = await readReleaseFile(target)
      out.push({
        kind: 'jdk',
        version: release.version || entry.name.replace(/^jdk-/, ''),
        path: target,
        bytes: await directorySize(target),
      })
    }
    for (const entry of await listDir(info.gradles, 40)) {
      if (!entry.isDirectory()) continue
      const target = path.join(info.gradles, entry.name)
      out.push({
        kind: 'gradle',
        version: versionFromPath(entry.name) || entry.name.replace(/^gradle-/, ''),
        path: target,
        bytes: await directorySize(target),
      })
    }
    return out.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'jdk' ? -1 : 1
      return compareVersionsDesc(left.version, right.version)
    })
  }

  /** Installs currently running, for the progress list on the page. */
  function runningInstalls() {
    const out = []
    for (let index = activeInstalls.length - 1; index >= 0; index -= 1) {
      const record = activeInstalls[index]
      if (record.taskId === '') continue
      let view
      try {
        view = typeof tasks?.get === 'function' ? tasks.get(record.taskId, { logLimit: 0 }) : undefined
      } catch {
        view = undefined
      }
      if (view === undefined || view?.status !== 'running') {
        activeInstalls.splice(index, 1)
        continue
      }
      out.push({
        taskId: record.taskId,
        kind: record.kind,
        version: record.version,
        percent: Number.isFinite(view.percent) ? view.percent : 0,
        message: typeof view.message === 'string' ? view.message : '',
      })
    }
    return out
  }

  // -------------------------------------------------------------------------
  // state()
  // -------------------------------------------------------------------------

  /**
   * Scan this machine's JDKs and Gradle distributions.
   *
   * @param {{ refresh?: boolean }} [scanOptions]
   */
  async function state(scanOptions = {}) {
    const refresh = scanOptions.refresh === true
    if (!refresh && stateCache !== undefined && Date.now() - stateCache.at < STATE_TTL_MS) {
      return cleanJson({ ...stateCache.value, running: runningInstalls() })
    }
    try {
      const info = await dirs()
      const config = readSettings()
      const report = typeof env?.get === 'function' ? env.get() : undefined

      const [jdkCandidates, gradleCandidates] = await Promise.all([
        collectJdkCandidates(config, refresh),
        collectGradleCandidates(config, info),
      ])

      // JDK probes are cheap and independent; run them together.
      const jdkProbes = await Promise.all(
        jdkCandidates.slice(0, MAX_JDK_CANDIDATES).map(async candidate => {
          const { home, source } = candidate
          const javacPath = path.join(home, 'bin', JDK_BINARIES.javac)
          const javaPath = path.join(home, 'bin', JDK_BINARIES.java)
          const hasJavac = isFile(javacPath)
          const hasJava = isFile(javaPath)
          if (!hasJavac && !hasJava) return undefined
          const probed = hasJava
            ? await javaVersionOf(javaPath, refresh)
            : { version: '', text: '' }
          return {
            id: home,
            home,
            version: probed.version,
            major: majorOf(probed.version),
            vendor: vendorOf(home, probed.text),
            source,
            inUse: false,
            javac: hasJavac,
            gradleCompatible: null,
            compat: 'unknown',
            note: '',
          }
        }),
      )

      // Gradle probes spawn a JVM each, so they run one after another.
      const gradles = []
      for (const candidate of gradleCandidates.slice(0, MAX_GRADLE_CANDIDATES)) {
        const probed = await gradleVersionOf(candidate.path, refresh)
        gradles.push({
          id: candidate.path,
          path: candidate.path,
          version: probed.version,
          kind: candidate.kind,
          inUse: false,
          note: '',
        })
      }

      const jdks = jdkProbes.filter(entry => entry !== undefined)
      jdks.sort((left, right) => right.major - left.major || compareVersionsDesc(left.version, right.version))
      gradles.sort((left, right) => compareVersionsDesc(left.version, right.version))

      // Which tool is actually in use: settings first, then the environment.
      const configuredJava = toolchainPaths().javaHome
      const javacOnPath = resolveExecutable([], ['javac'])
      const detectedJava = typeof report?.java?.home === 'string' ? report.java.home : ''
      const effectiveJava = configuredJava
        || (typeof process.env.JAVA_HOME === 'string' ? process.env.JAVA_HOME : '')
        || detectedJava
        || (javacOnPath === '' ? '' : homeOfBinary(javacOnPath))
      const effectiveJavaKey = pathKey(effectiveJava)
      for (const entry of jdks) entry.inUse = effectiveJavaKey !== '' && pathKey(entry.home) === effectiveJavaKey
      const inUseJdk = jdks.find(entry => entry.inUse)

      const configuredGradle = toolchainPaths().gradle
      const gradleOnPath = resolveExecutable([], ['gradle'])
      const detectedGradle = typeof report?.gradle?.path === 'string' ? report.gradle.path : ''
      const wrapperNewest = gradles
        .filter(entry => entry.kind === 'wrapper-cache')
        .sort((left, right) => compareVersionsDesc(left.version, right.version))[0]
      const effectiveGradle = configuredGradle || gradleOnPath || detectedGradle || wrapperNewest?.path || ''
      const effectiveGradleKey = pathKey(effectiveGradle)
      for (const entry of gradles) entry.inUse = effectiveGradleKey !== '' && pathKey(entry.path) === effectiveGradleKey
      const inUseGradle = gradles.find(entry => entry.inUse)

      const gradleVersion = inUseGradle?.version || ''
      for (const entry of jdks) {
        if (!entry.javac) {
          entry.gradleCompatible = null
          entry.compat = 'unknown'
          entry.note = '这个目录里没有 javac，不是完整 JDK，Gradle 构建用不了。'
          continue
        }
        const compatibility = compatibilityNote(entry.major, gradleVersion)
        entry.gradleCompatible = compatibility.compatible
        entry.compat = compatibility.compat
        entry.note = compatibility.note
      }

      const javaMajorInUse = inUseJdk?.major ?? 0
      for (const entry of gradles) {
        const gradleMajor = majorOf(entry.version)
        if (javaMajorInUse > GRADLE_JDK_MAX && gradleMajor > 0 && gradleMajor <= 9) {
          entry.note = `当前 JDK ${javaMajorInUse} 对这个 Gradle 太新，构建会报 class file major version。`
        } else if (entry.kind === 'wrapper-cache') {
          entry.note = '项目 wrapper 下载的本地副本。'
        }
      }

      const inUse = {
        javaHome: effectiveJava === '' ? '' : path.resolve(effectiveJava),
        gradle: effectiveGradle === '' ? '' : path.resolve(effectiveGradle),
        javaVersion: inUseJdk?.version ?? '',
        gradleVersion,
      }

      const value = {
        ok: true,
        dirs: info,
        inUse,
        jdks,
        gradles,
        installs: await listInstalls(info),
        running: runningInstalls(),
      }
      stateCache = { at: Date.now(), value }
      return cleanJson(value)
    } catch (error) {
      logger.warn?.(`android-forge: 工具链扫描失败：${String(error)}`)
      const info = await dirs()
      return cleanJson({
        ok: false,
        dirs: info,
        inUse: { javaHome: '', gradle: '', javaVersion: '', gradleVersion: '' },
        jdks: [],
        gradles: [],
        installs: [],
        running: runningInstalls(),
        message: `扫描工具链失败：${oneLine(error)}`,
      })
    }
  }

  // -------------------------------------------------------------------------
  // versions()
  // -------------------------------------------------------------------------

  /** Stable entries of the Gradle version index, in the order it publishes them. */
  function pickGradleCatalog(list) {
    if (!Array.isArray(list)) return []
    const out = []
    for (const entry of list) {
      if (out.length >= GRADLE_CATALOG_LIMIT) break
      if (entry === null || typeof entry !== 'object') continue
      if (entry.snapshot === true || entry.nightly === true) continue
      if (String(entry.rcFor ?? '') !== '') continue
      const version = String(entry.version ?? '').trim()
      if (!/^\d+\.\d+(?:\.\d+)?$/.test(version)) continue
      if (out.some(item => item.version === version)) continue
      out.push({ version, url: gradleDownloadUrl(version), bytes: 0 })
    }
    return out
  }

  /** The built-in Gradle list, newest first. */
  function fallbackGradleCatalog() {
    return GRADLE_FALLBACK_VERSIONS
      .slice()
      .sort(compareVersionsDesc)
      .map(version => ({ version, url: gradleDownloadUrl(version), bytes: 0 }))
  }

  /** Read a small remote text document (the version index). */
  async function fetchText(url, fetchOptions = {}) {
    const timeoutMs = Number.isFinite(fetchOptions.timeoutMs) ? fetchOptions.timeoutMs : CATALOG_TIMEOUT_MS
    let currentUrl = url
    for (let hop = 0; hop <= 2; hop += 1) {
      const response = await fetchImpl(currentUrl, { timeoutMs })
      const status = Number(response?.status ?? 0)
      if (status >= 300 && status < 400) {
        const location = headerOf(response, 'location')
        destroyResponse(response)
        if (location === '') throw new Error(`HTTP ${status}，没有跳转目标。`)
        currentUrl = new URL(location, currentUrl).href
        continue
      }
      if (status !== 200) {
        destroyResponse(response)
        throw new Error(`HTTP ${status}`)
      }
      const chunks = []
      let size = 0
      try {
        for await (const chunk of responseStream(response)) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += buffer.length
          if (size > 4_000_000) {
            destroyResponse(response)
            throw new Error('响应太大，已放弃。')
          }
          chunks.push(buffer)
        }
      } finally {
        destroyResponse(response)
      }
      return Buffer.concat(chunks).toString('utf8')
    }
    throw new Error('跳转次数太多。')
  }

  /**
   * Downloadable JDK and Gradle versions.
   *
   * @param {{ refresh?: boolean }} [catalogOptions]
   */
  async function versions(catalogOptions = {}) {
    const refresh = catalogOptions.refresh === true
    if (!refresh && catalogCache !== undefined && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
      return cleanJson(catalogCache.value)
    }
    let gradles = []
    let source = 'fallback'
    try {
      const text = await fetchText(GRADLE_VERSIONS_URL)
      const parsed = JSON.parse(text)
      gradles = pickGradleCatalog(parsed)
      if (gradles.length === 0) throw new Error('版本索引里没有稳定版本')
      source = 'live'
    } catch (error) {
      // Offline is a normal state for this page: fall back to the shipped list.
      logger.warn?.(`android-forge: 读取 Gradle 版本索引失败（${oneLine(error)}），改用内置列表。`)
      gradles = fallbackGradleCatalog()
      source = 'fallback'
    }
    const value = {
      ok: true,
      source,
      jdks: JDK_CATALOG.map(entry => ({
        version: entry.version,
        label: entry.label,
        vendor: entry.vendor,
        url: entry.url,
        bytes: entry.bytes,
      })),
      gradles,
    }
    catalogCache = { at: Date.now(), value }
    return cleanJson(value)
  }

  /** Resolve a requested version to the fixed catalog entry, or undefined. */
  async function resolveCatalogEntry(kind, version) {
    if (kind === 'jdk') {
      const hit = JDK_CATALOG.find(entry => entry.version === version)
      return hit === undefined
        ? undefined
        : { version: hit.version, label: hit.label, url: hit.url, bytes: hit.bytes }
    }
    const label = `Gradle ${version}`
    // Known distributions are accepted even when the live "latest eight" has
    // moved on; the URL is still built from the version, never from a caller.
    if (GRADLE_FALLBACK_VERSIONS.includes(version)) {
      return { version, label, url: gradleDownloadUrl(version), bytes: 0 }
    }
    const catalog = await versions()
    const hit = catalog.gradles.find(entry => entry.version === version)
    return hit === undefined ? undefined : { version, label, url: hit.url, bytes: hit.bytes }
  }

  // -------------------------------------------------------------------------
  // Download and unpack
  // -------------------------------------------------------------------------

  /**
   * One download attempt: follow redirects and stream into `<file>.part`.
   *
   * When `offset` is set the request asks for the rest of the file
   * (`Range: bytes=<offset>-`) and appends to the part file; a server that
   * ignores the range answers 200 with the whole body, in which case the part
   * file is truncated and the transfer starts over.
   */
  async function downloadAttempt(url, partPath, attemptOptions) {
    const { controller, signal, control } = attemptOptions
    let offset = Number.isFinite(attemptOptions.offset) && attemptOptions.offset > 0 ? attemptOptions.offset : 0
    let response
    let source
    /** @type {import('node:fs/promises').FileHandle | undefined} */
    let handle
    let received = offset
    let contentLength = 0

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
        const headers = offset > 0 ? { range: `bytes=${offset}-` } : undefined
        response = await fetchImpl(currentUrl, {
          signal: controller.signal,
          timeoutMs: SOCKET_IDLE_TIMEOUT_MS,
          headers,
        })
        const status = Number(response?.status ?? 0)
        if (status >= 300 && status < 400) {
          const location = headerOf(response, 'location')
          destroyResponse(response)
          if (hop >= MAX_REDIRECTS) throw fatalDownloadError(`下载地址跳转了 ${hop + 1} 次仍未结束，已放弃。`)
          if (location === '') throw fatalDownloadError(`下载地址返回 ${status}，但没有给出跳转目标。`)
          try {
            currentUrl = new URL(location, currentUrl).href
          } catch {
            throw fatalDownloadError(`下载跳转地址不合法：${location}`)
          }
          continue
        }
        if (status === 416) {
          // The part file no longer lines up with the remote resource.
          destroyResponse(response)
          try {
            await rm(partPath, { force: true })
          } catch {
            /* ignore */
          }
          throw new Error('服务器拒绝续传，已作废临时文件。')
        }
        if (status === 206 && offset > 0) {
          contentLength = totalFromContentRange(headerOf(response, 'content-range'))
            || (Number(headerOf(response, 'content-length')) || 0) + offset
          control?.log?.(`从 ${formatBytes(offset)} 处续传。`)
        } else if (status === 206) {
          contentLength = totalFromContentRange(headerOf(response, 'content-range'))
            || (Number(headerOf(response, 'content-length')) || 0)
        } else if (status === 200) {
          // Either a first attempt, or a server that ignored our `Range` with
          // the full body: start the part file over.
          if (offset > 0) {
            offset = 0
            received = 0
            control?.log?.('服务器不支持续传，从头开始下载。')
          }
          contentLength = Number(headerOf(response, 'content-length') ?? 0) || 0
        } else {
          destroyResponse(response)
          throw fatalDownloadError(`下载失败：服务器返回 HTTP ${status}。`)
        }
        break
      }

      source = responseStream(response)
      // Opening the file before reading means the `.part` exists for the whole
      // transfer, so a failure or a cancel can always delete it. A write stream
      // created lazily (the obvious approach) opens the file inside the
      // pipeline, and aborting at the wrong moment recreates it after cleanup.
      handle = await open(partPath, offset > 0 ? 'a' : 'w')
      let lastPercent = -1
      for await (const chunk of source) {
        if (controller.signal.aborted) throw cancellationError()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        await handle.write(buffer)
        received += buffer.length
        const percent = contentLength > 0
          ? Math.min(90, Math.round((received / contentLength) * 90))
          : Math.min(90, Math.round(received / (5 * 1024 * 1024)))
        if (percent > lastPercent) {
          lastPercent = percent
          control?.progress?.(percent, `下载中 ${formatBytes(received)}${contentLength > 0 ? ` / ${formatBytes(contentLength)}` : ''}`)
        }
      }
      if (contentLength > 0 && received !== contentLength) {
        // A truncated body is the common failure here, and it is worth resuming
        // rather than restarting: leave the part file in place on purpose.
        throw new Error(`下载不完整：收到 ${received} 字节，应为 ${contentLength} 字节。`)
      }
      return { bytes: received, contentLength, finalUrl: currentUrl }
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
    }
  }

  /**
   * Download one archive into `<file>.part`, resuming a dropped connection.
   *
   * A 137–205 MB transfer over this network dies mid-flight routinely, so a
   * retry continues from the bytes already on disk when the server supports
   * `Range` (Microsoft's CDN and GitHub's assets both do); a server that
   * ignores the range falls back to a clean restart. Cancellation and an
   * explicit HTTP failure never retry.
   */
  async function downloadArchive(url, partPath, downloadOptions = {}) {
    const { signal, control } = downloadOptions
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
    try {
      let lastError
      for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt += 1) {
        if (signal?.aborted === true) throw cancellationError()
        const offset = attempt === 1 ? 0 : await fileSizeOf(partPath)
        try {
          return await downloadAttempt(url, partPath, { controller, signal, control, offset })
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))
          if (signal?.aborted === true) throw cancellationError()
          if (timedOut === true) throw new Error(`下载超时（超过 ${Math.round(DOWNLOAD_TIMEOUT_MS / 60_000)} 分钟），已中止。`)
          if (/** @type {any} */ (lastError).retryable === false) throw lastError
          if (attempt >= MAX_DOWNLOAD_ATTEMPTS) throw lastError
          const resumeFrom = await fileSizeOf(partPath)
          const backoff = RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]
          logger.warn?.(`android-forge: 下载中断，${Math.round(backoff / 1000)}s 后重试（${oneLine(lastError)}）`)
          control?.log?.(resumeFrom > 0
            ? `下载中断（${oneLine(lastError)}），${Math.round(backoff / 1000)} 秒后从 ${formatBytes(resumeFrom)} 续传…`
            : `下载中断（${oneLine(lastError)}），${Math.round(backoff / 1000)} 秒后重试…`)
          const slept = await sleep(backoff, signal)
          if (slept !== true) throw cancellationError()
        }
      }
      throw lastError ?? new Error('下载失败。')
    } finally {
      clearTimeout(deadline)
      signal?.removeEventListener?.('abort', abort)
    }
  }

  /**
   * Reject one archive entry that could be written outside the temp directory.
   *
   * `tar.exe` refuses `..` on its own, but it stops halfway and leaves a
   * partially extracted tree behind; checking the listing first means nothing is
   * ever written for a hostile archive.
   */
  function assertSafeArchiveEntry(name, destDir) {
    const raw = String(name ?? '').trim()
    if (raw === '') throw new Error('压缩包里有一个空条目名，已拒绝解压。')
    if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
      throw new Error(`压缩包里有绝对路径条目（${raw}），已拒绝解压。`)
    }
    if (raw.split(/[\\/]/).some(segment => segment === '..')) {
      throw new Error(`压缩包里有不安全的路径（${raw}），已拒绝解压。`)
    }
    const root = path.resolve(destDir)
    const resolved = path.resolve(root, raw)
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`压缩包条目会写到临时目录之外（${raw}），已拒绝解压。`)
    }
  }

  /** List, validate, then extract an archive into `destDir`. */
  async function extractArchive(zipPath, destDir, extractOptions = {}) {
    const { signal, control } = extractOptions
    const tar = tarExecutable()
    if (tar === '') {
      throw new Error('找不到 tar.exe，无法解压。Windows 10 及以上系统自带该工具。')
    }
    const listing = await runProcess(tar, ['-tf', zipPath], {
      timeoutMs: EXTRACT_TIMEOUT_MS,
      mustSucceed: false,
      signal,
      maxOutputChars: 8_000_000,
    })
    if (signal?.aborted === true || listing.cancelled === true) throw cancellationError()
    if (!listing.ok) throw new Error(`读取压缩包目录失败：${oneLine(listing.stderr || listing.stdout)}`)
    const names = listing.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
    if (names.length === 0) throw new Error('压缩包是空的，已放弃安装。')
    for (const name of names) assertSafeArchiveEntry(name, destDir)
    control?.log?.(`压缩包条目 ${names.length} 个，路径已校验。`)

    const result = await runProcess(tar, ['-xf', zipPath, '-C', destDir], {
      timeoutMs: EXTRACT_TIMEOUT_MS,
      mustSucceed: false,
      signal,
      maxOutputChars: 400_000,
    })
    if (signal?.aborted === true || result.cancelled === true) throw cancellationError()
    if (!result.ok) throw new Error(`解压失败：${oneLine(result.stderr || result.stdout)}`)
  }

  /** Refuse any link inside `dir` whose target escapes `root`. */
  async function assertNoEscapingLinks(dir, root, budget = 4_000) {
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
            throw new Error(`压缩包里有指向目录外的链接（${full}），已拒绝安装。`)
          }
          continue
        }
        if (entry.isDirectory()) stack.push(full)
      }
    }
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
      throw new Error(`压缩包解压后应该只有一个顶层目录，实际有 ${entries.length} 个，已放弃安装。`)
    }
    const only = entries[0]
    if (!only.isDirectory()) {
      throw new Error(`压缩包的顶层不是目录（${only.name}），已放弃安装。`)
    }
    await assertNoEscapingLinks(path.join(extractDir, only.name), extractDir)
    return path.join(extractDir, only.name)
  }

  /** Move the unpacked directory into place, copying when rename spans volumes. */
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
  // install()
  // -------------------------------------------------------------------------

  /** True when a directory already holds a complete, runnable installation. */
  function isCompleteInstall(kind, target) {
    if (!isDir(target)) return false
    if (kind === 'jdk') {
      return isFile(path.join(target, 'bin', JDK_BINARIES.java))
        && isFile(path.join(target, 'bin', JDK_BINARIES.javac))
    }
    return gradleLauncherIn(target) !== ''
  }

  /** Confirm the freshly unpacked tool actually runs, and read its version. */
  async function verifyInstall(kind, target, verifyOptions = {}) {
    const { signal, control } = verifyOptions
    if (signal?.aborted === true) throw cancellationError()
    if (kind === 'jdk') {
      const javaPath = path.join(target, 'bin', JDK_BINARIES.java)
      const javacPath = path.join(target, 'bin', JDK_BINARIES.javac)
      if (!isFile(javaPath) || !isFile(javacPath)) {
        throw new Error(`JDK 解压后没有 bin\\${JDK_BINARIES.java} 或 bin\\${JDK_BINARIES.javac}，压缩包可能不完整。`)
      }
      const probe = await runCommand(javaPath, ['-version'], { timeoutMs: VERSION_TIMEOUT_MS, env: javaProbeEnv() })
      if (signal?.aborted === true) throw cancellationError()
      const text = `${probe.stdout}\n${probe.stderr}`.trim()
      let version = parseJavaVersionText(text).version
      if (version === '') {
        const release = await readReleaseFile(target)
        version = release.version
      }
      if (version === '') {
        throw new Error(`安装完成，但 ${javaPath} -version 跑不起来：${oneLine(text) || '没有任何输出'}`)
      }
      control?.log?.(`JDK 版本：${version}`)
      return { javaVersion: version, gradleVersion: '' }
    }

    const launcher = gradleLauncherIn(target)
    if (launcher === '') {
      throw new Error(`Gradle 解压后没有 bin\\${GRADLE_LAUNCHERS[0]}，压缩包可能不完整。`)
    }
    const probe = await runCommand(launcher, ['--version'], { timeoutMs: GRADLE_VERIFY_TIMEOUT_MS, env: gradleProbeEnv() })
    if (signal?.aborted === true) throw cancellationError()
    const text = `${probe.stdout}\n${probe.stderr}`.trim()
    const version = parseGradleVersionText(text) || versionFromPath(target)
    if (version === '') {
      throw new Error(`安装完成，但 ${launcher} --version 跑不起来：${oneLine(text) || '没有任何输出'}`)
    }
    control?.log?.(`Gradle 版本：${version}`)
    return { javaVersion: '', gradleVersion: version }
  }

  /** The long half of an install, running inside a task. */
  async function runInstall(context) {
    const { control, kind, version, entry, target, info, runId } = context
    const signal = control.signal
    const archiveName = kind === 'jdk'
      ? `jdk-${version}-${process.platform}-${process.arch}.zip`
      : `gradle-${version}-bin.zip`
    const partPath = path.join(info.downloads, `${archiveName}.part`)
    const extractDir = path.join(info.downloads, `extract-${runId}`)
    let placed = false
    try {
      await ensureDirs(info)
      control.log(`${entry.label}：${entry.url}`)
      control.progress(1, '准备下载…')
      const download = await downloadArchive(entry.url, partPath, { signal, control })
      if (download.contentLength > 0 && download.bytes !== download.contentLength) {
        throw new Error(`下载不完整：收到 ${download.bytes} 字节，应为 ${download.contentLength} 字节，请重试。`)
      }
      control.log(`下载完成：${formatBytes(download.bytes)}（${download.finalUrl}）`)
      control.progress(91, '校验磁盘空间与文件…')

      await mkdir(extractDir, { recursive: true })
      control.progress(92, '解压…')
      control.log(`解压到临时目录：${extractDir}`)
      await extractArchive(partPath, extractDir, { signal, control })

      control.progress(95, '安装到工具链目录…')
      const top = await singleTopLevelDirectory(extractDir)
      await placeDirectory(top, target)
      placed = true
      control.log(`安装目录：${target}`)

      control.progress(96, '校验安装…')
      const verified = await verifyInstall(kind, target, { signal, control })

      control.progress(98, '写入设置…')
      const applied = await applySettings(kind, target)
      control.log(kind === 'jdk'
        ? `已把 Java Home 指到 ${applied.javaHome}`
        : `已把 Gradle 指到 ${applied.gradle}`)

      await rm(partPath, { force: true })
      control.progress(100, '完成')
      return cleanJson({
        kind,
        version,
        path: target,
        executable: kind === 'gradle' ? applied.gradle : path.join(target, 'bin', JDK_BINARIES.javac),
        javaVersion: verified.javaVersion,
        gradleVersion: verified.gradleVersion,
        bytes: download.bytes,
        settings: applied,
        message: `${entry.label} 已安装到 ${target}`,
      })
    } catch (error) {
      // A half-installed tool is worse than none: drop both artefacts.
      try {
        await rm(partPath, { force: true })
      } catch {
        /* ignore */
      }
      if (placed) {
        try {
          await rm(target, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      throw error
    } finally {
      javaVersionCache.clear()
      gradleVersionCache.clear()
      sizeCache.clear()
      stateCache = undefined
      try {
        await rm(extractDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      try {
        await rm(partPath, { force: true })
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Download and install one JDK or Gradle version from the fixed catalog.
   *
   * @param {{ kind?: string, version?: string, wait?: boolean, timeoutMs?: number }} input
   */
  async function install(input = {}) {
    const kind = String(input.kind ?? '')
    if (kind !== 'jdk' && kind !== 'gradle') {
      return { ok: false, message: 'kind 只能是 jdk 或 gradle。' }
    }
    const version = String(input.version ?? '').trim()
    if (version === '' || !/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(version)) {
      return { ok: false, message: '版本号不合法，请从「可用版本」里选一个。' }
    }
    const entry = await resolveCatalogEntry(kind, version)
    if (entry === undefined) {
      return {
        ok: false,
        message: kind === 'jdk'
          ? `没有 JDK ${version} 的下载来源，请从「可用版本」里选一个。`
          : `没有 Gradle ${version} 的下载来源，请从「可用版本」里选一个。`,
      }
    }
    if (typeof tasks?.start !== 'function') {
      return { ok: false, message: '任务注册表不可用，无法安装。' }
    }

    const info = await dirs()
    const target = kind === 'jdk'
      ? path.join(info.jdks, `jdk-${version}`)
      : path.join(info.gradles, `gradle-${version}`)

    if (isCompleteInstall(kind, target)) {
      const applied = await applySettings(kind, target)
      return cleanJson({
        ok: true,
        alreadyInstalled: true,
        taskId: '',
        kind,
        version,
        path: target,
        settings: applied,
        message: `${entry.label} 已经装好了：${target}`,
      })
    }
    if (isDir(target)) {
      // Left over from an interrupted attempt; it is ours, so replace it.
      await rm(target, { recursive: true, force: true })
    }

    const record = { taskId: '', kind, version }
    const runId = shortId('extract')
    const task = tasks.start({
      kind: 'toolchain-install',
      title: `安装 ${entry.label}`,
      run: async control => await runInstall({ control, kind, version, entry, target, info, runId }),
    })
    record.taskId = typeof task?.id === 'string' ? task.id : ''
    if (record.taskId !== '') activeInstalls.push(record)
    // Do not drop the cached scan here: the page polls right after this returns
    // and a cold scan takes seconds. `running` is merged into every answer, and
    // the finish path (`runInstall` → `applySettings`) invalidates the cache so
    // the next poll sees the new tool.

    const sizeHint = entry.bytes > 0 ? `（约 ${formatBytes(entry.bytes)}）` : ''
    if (input.wait === true && record.taskId !== '') {
      const done = await tasks.wait(record.taskId, {
        timeoutMs: Number.isFinite(input.timeoutMs) ? input.timeoutMs : DOWNLOAD_TIMEOUT_MS + 180_000,
      })
      if (done === undefined) return { ok: false, taskId: record.taskId, message: '任务不存在。' }
      if (done.timedOut === true) {
        return cleanJson({
          ok: true,
          pending: true,
          taskId: record.taskId,
          status: 'running',
          message: `${entry.label} 还在安装，用 android_task 继续等。`,
        })
      }
      return cleanJson({
        ok: done.status === 'succeeded',
        taskId: record.taskId,
        status: done.status,
        result: done.result ?? null,
        message: done.status === 'succeeded' ? `${entry.label} 已安装。` : String(done.error || '安装失败。'),
      })
    }
    return cleanJson({
      ok: true,
      pending: true,
      taskId: record.taskId,
      kind,
      version,
      path: target,
      label: entry.label,
      message: `正在下载安装 ${entry.label}${sizeHint}，完成后会自动把设置指过去。`,
    })
  }

  // -------------------------------------------------------------------------
  // remove() / use() / cancel()
  // -------------------------------------------------------------------------

  /**
   * Resolve a version to the directory this plugin installed.
   *
   * Two version spellings reach this module: the catalogue one (`21`, which a
   * download uses) and the real one (`21.0.13.1`, which `installs[]` reports
   * from the JDK's `release` file and which the settings page sends back when
   * the user removes it). The directory is always named after the catalogue
   * version, so both are matched here.
   *
   * @param {'jdk'|'gradle'} kind
   * @param {string} parent
   * @param {string} version
   */
  async function installedDirForVersion(kind, parent, version) {
    const prefix = kind === 'jdk' ? 'jdk-' : 'gradle-'
    const direct = path.join(parent, `${prefix}${version}`)
    if (isDir(direct)) return direct
    const majorOnly = kind === 'jdk' && /^\d+$/.test(version)
    const matches = []
    for (const entry of await listDir(parent, 40)) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(parent, entry.name)
      if (entry.name === `${prefix}${version}`) return candidate
      const recorded = kind === 'jdk'
        ? (await readReleaseFile(candidate)).version
        : versionFromPath(entry.name) || entry.name.replace(/^gradle-/, '')
      if (recorded === version || (majorOnly && recorded.startsWith(`${version}.`))) {
        matches.push(candidate)
      }
    }
    // Two builds can report the same version string (Temurin and Microsoft both
    // say `21.0.13.1`); prefer the canonical name so a removal is predictable.
    matches.sort((left, right) => left.length - right.length || left.localeCompare(right))
    return matches[0] ?? ''
  }

  /**
   * Delete a plugin-installed JDK or Gradle distribution.
   *
   * @param {{ kind?: string, version?: string, path?: string }} input
   */
  async function remove(input = {}) {
    const kind = String(input.kind ?? '')
    if (kind !== 'jdk' && kind !== 'gradle') {
      return { ok: false, message: 'kind 只能是 jdk 或 gradle。' }
    }
    const info = await dirs()
    const parent = kind === 'jdk' ? info.jdks : info.gradles
    const requested = String(input.path ?? '').trim()
    const version = String(input.version ?? '').trim()
    let target = ''
    if (requested !== '') {
      target = path.resolve(requested)
      // Accept the executable too: the page may list whichever it has.
      if (isFile(target)) target = kind === 'gradle' ? path.dirname(path.dirname(target)) : homeOfBinary(target)
    } else if (version !== '' && /^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(version)) {
      target = await installedDirForVersion(kind, parent, version)
        || path.join(parent, kind === 'jdk' ? `jdk-${version}` : `gradle-${version}`)
    } else {
      return { ok: false, message: '需要给出要删除的版本或路径。' }
    }
    const directChild = pathKey(path.dirname(target)) === pathKey(parent)
    if (!directChild || !isInside(parent, target)) {
      return { ok: false, message: '只能删除工具链目录里由插件安装的版本，已拒绝这个路径。' }
    }
    if (!isDir(target)) return { ok: false, message: `这个目录不存在：${target}` }

    const paths = toolchainPaths()
    let appliedSettings = null
    if (kind === 'jdk' && paths.javaHome !== '' && isInside(target, paths.javaHome)) {
      appliedSettings = await clearSetting('jdk')
    } else if (kind === 'gradle' && paths.gradle !== '' && isInside(target, paths.gradle)) {
      appliedSettings = await clearSetting('gradle')
    }

    try {
      await rm(target, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      return { ok: false, message: `删除失败（Gradle 或 Java 进程可能正在使用它）：${oneLine(error)}` }
    }
    javaVersionCache.clear()
    gradleVersionCache.clear()
    sizeCache.clear()
    stateCache = undefined
    env?.invalidate?.()
    return cleanJson({
      ok: true,
      kind,
      path: target,
      settings: appliedSettings ?? toolchainPaths(),
      message: `已删除 ${target}`,
    })
  }

  /** Turn a user-supplied JDK path into a JDK home, or ''. */
  function resolveJdkHome(input) {
    const raw = String(input ?? '').trim()
    if (raw === '') return ''
    if (isDir(raw)) {
      if (isFile(path.join(raw, 'bin', JDK_BINARIES.javac))) return raw
      return ''
    }
    if (!isFile(raw)) return ''
    if (!new RegExp(`^(?:${JDK_BINARIES.javac}|${JDK_BINARIES.java})$`, 'i').test(path.basename(raw))) return ''
    return homeOfBinary(raw)
  }

  /** Turn a user-supplied Gradle path (or distribution root) into a launcher. */
  function resolveGradleLauncher(input) {
    const raw = String(input ?? '').trim()
    if (raw === '') return ''
    if (isFile(raw)) return /^gradle(?:\.bat|\.exe)?$/i.test(path.basename(raw)) ? raw : ''
    if (!isDir(raw)) return ''
    return gradleLauncherIn(raw)
  }

  /**
   * Point the plugin at a JDK or Gradle the user picked by hand.
   *
   * @param {{ kind?: string, path?: string }} input
   */
  async function use(input = {}) {
    const kind = String(input.kind ?? '')
    if (kind !== 'jdk' && kind !== 'gradle') {
      return { ok: false, message: 'kind 只能是 jdk 或 gradle。' }
    }
    const raw = String(input.path ?? '').trim().replace(/^"(.*)"$/, '$1')
    if (raw === '') return { ok: false, message: '需要给出一个路径。' }
    const resolved = path.resolve(raw)
    if (kind === 'jdk') {
      const home = resolveJdkHome(resolved)
      if (home === '') {
        return {
          ok: false,
          message: isDir(resolved)
            ? `不是可用的 JDK：${resolved} 里找不到 bin\\${JDK_BINARIES.javac}，它可能只是 JRE。`
            : `路径不存在或不是 JDK：${resolved}`,
        }
      }
      const applied = await applySettings('jdk', home)
      return cleanJson({
        ok: true,
        kind,
        path: home,
        settings: applied,
        message: `已把 Java Home 指到 ${home}`,
      })
    }
    const launcher = resolveGradleLauncher(resolved)
    if (launcher === '') {
      return {
        ok: false,
        message: isDir(resolved)
          ? `不是可用的 Gradle：${resolved} 里找不到 bin\\${GRADLE_LAUNCHERS[0]}。`
          : `路径不存在或不是 Gradle：${resolved}`,
      }
    }
    const applied = await applySettings('gradle', launcher)
    return cleanJson({
      ok: true,
      kind,
      path: launcher,
      settings: applied,
      message: `已把 Gradle 指到 ${launcher}`,
    })
  }

  /**
   * Cancel a running install task.
   * @param {{ taskId?: string }} input
   */
  async function cancel(input = {}) {
    const taskId = String(input.taskId ?? '').trim()
    if (taskId === '') return { ok: false, message: '需要给出 taskId。' }
    let cancelled = false
    try {
      cancelled = typeof tasks?.cancel === 'function' ? tasks.cancel(taskId) === true : false
    } catch {
      cancelled = false
    }
    if (!cancelled) return { ok: false, taskId, message: '任务不存在或已经结束。' }
    return cleanJson({ ok: true, taskId, message: '已请求取消，下载会被中止并清理临时文件。' })
  }

  return { state, versions, install, remove, use, cancel, dirs }
}


