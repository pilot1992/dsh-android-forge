/**
 * Running a real Gradle build of a real Android project.
 *
 * This module deliberately does *not* try to make Gradle succeed — it reports
 * exactly what Gradle did. Gradle failures are mostly not about the user's
 * Java code (a dependency could not be resolved, the AGP version does not match
 * the Gradle version, the SDK path is missing from `local.properties`), so the
 * useful output is "which task failed, why, and here is the tail of the log",
 * not a stack trace of the plugin's own frames.
 *
 * Three things on this machine make the difference between a call that works
 * and one that hangs or fails cryptically:
 *
 * 1. **Which Gradle.** A project wrapper is the project's own contract with its
 *    Gradle version, so it wins; the configured path comes second; the cached
 *    distribution `env.js` found comes last. Using the wrong one produces
 *    "Unsupported class file major version" instead of a build.
 * 2. **JAVA_HOME and English.** Gradle and AGP ask the JVM for its version and
 *    for diagnostics; a Chinese Windows JVM answers in Chinese and mangles
 *    UTF-8 in the log. `JAVA_ENV` from `process.js` fixes both.
 * 3. **Timeouts.** `gradle` waits on a daemon, a lock, or a download forever.
 *    Every run is bounded and killed as a tree, so a stuck build does not wedge
 *    the tool call.
 *
 * @module dsh-android-forge/lib/build/gradle
 */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { JAVA_ENV, runProcess } from 'dsh-android-forge/lib/process.js'
import { clampInt, clip, formatDuration } from 'dsh-android-forge/lib/util.js'
import { isDirectory, isFile, walkFiles } from './quick.js'

/** Default deadline for one Gradle invocation. */
export const GRADLE_TIMEOUT_MS = 900_000

/** Tail of the build log reported on failure (contract: ≤ 6000 chars). */
export const FAILURE_TAIL_LIMIT = 6_000

/** Tail of the build log reported on success. */
export const SUCCESS_TAIL_LIMIT = 2_000

/** Files that make a directory an Android project worth inspecting. */
const PROJECT_FILES = [
  'settings.gradle',
  'settings.gradle.kts',
  'build.gradle',
  'build.gradle.kts',
  'gradle.properties',
  'gradle/wrapper/gradle-wrapper.properties',
  'app/build.gradle',
  'app/build.gradle.kts',
]

/** Gradle task that produces a debug APK. */
const DEBUG_TASKS = ['assembleDebug']

/** Gradle task that produces a release APK. */
const RELEASE_TASKS = ['assembleRelease']

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Locate the launcher script inside a project directory.
 *
 * Windows uses `gradlew.bat`; POSIX uses `gradlew`. Both are checked because a
 * project generated on another OS is common.
 *
 * @param {string} projectDir
 * @returns {Promise<string>} Absolute path, or an empty string.
 */
export async function findProjectWrapper(projectDir) {
  const bat = path.join(projectDir, 'gradlew.bat')
  if (await isFile(bat)) return bat
  const sh = path.join(projectDir, 'gradlew')
  if (await isFile(sh)) return sh
  return ''
}

/**
 * Choose the Gradle entry point.
 *
 * Order matters and is part of the contract: the project's own wrapper, then
 * the configured path, then whatever `env.js` detected.
 *
 * @param {{ wrapper?: string, configured?: string, detected?: string }} input
 * @returns {{ path: string, kind: 'wrapper'|'setting'|'detected'|'none' }}
 */
export function pickGradleEntry(input) {
  const wrapper = String(input?.wrapper ?? '')
  if (wrapper !== '') return { path: wrapper, kind: 'wrapper' }
  const configured = String(input?.configured ?? '')
  if (configured !== '') return { path: configured, kind: 'setting' }
  const detected = String(input?.detected ?? '')
  if (detected !== '') return { path: detected, kind: 'detected' }
  return { path: '', kind: 'none' }
}

/**
 * Read the Gradle version out of `gradle/wrapper/gradle-wrapper.properties`.
 * @param {unknown} text
 */
export function parseWrapperVersion(text) {
  const match = /distributionUrl=[^\n]*gradle-([0-9][0-9.]*(?:-[a-z0-9]+)?)-(?:bin|all)\.zip/i.exec(String(text ?? ''))
  return match === null ? '' : match[1]
}

/**
 * Read the version from `gradle --version` output.
 * @param {unknown} text
 */
export function parseGradleVersion(text) {
  const match = /Gradle\s+([0-9][0-9.]*(?:-[a-z0-9]+)?)/i.exec(String(text ?? ''))
  return match === null ? '' : match[1]
}

/** Major version of a dotted version string, or 0. */
function majorOf(version) {
  const match = /^(\d+)/.exec(String(version ?? ''))
  return match === null ? 0 : Number(match[1])
}

/**
 * Flags to pass to Gradle.
 *
 * `--console=plain` exists since Gradle 3 and keeps the log free of cursor
 * rewrites; `--no-daemon` exists since 1.x and guarantees the JVM exits when
 * the build does (a lingering daemon would hold the file lock on `build/`).
 * A project pinned to an ancient Gradle is left alone rather than fed a flag it
 * would reject.
 *
 * @param {string} gradleVersion Version the entry point will run ('' = unknown).
 */
export function gradleFlags(gradleVersion) {
  const major = majorOf(gradleVersion)
  /** @type {string[]} */
  const flags = []
  if (major === 0 || major >= 3) flags.push('--console=plain')
  if (major === 0 || major >= 2) flags.push('--no-daemon')
  return flags
}

/**
 * Map a build mode to Gradle tasks.
 *
 * Explicit tasks win, then an explicitly requested mode, then the configured
 * default task list. `mode: 'release'` maps to `assembleRelease` per contract.
 *
 * @param {'debug'|'release'|undefined} mode
 * @param {string} configured Space separated task list from settings.
 * @param {ReadonlyArray<string>} [explicit]
 */
export function gradleTasksForMode(mode, configured, explicit) {
  const override = (Array.isArray(explicit) ? explicit : []).map(task => String(task ?? '').trim()).filter(task => task !== '')
  if (override.length > 0) return override
  if (mode === 'release') return [...RELEASE_TASKS]
  if (mode === 'debug') return [...DEBUG_TASKS]
  const configuredList = String(configured ?? '').trim()
  if (configuredList !== '') return configuredList.split(/\s+/).filter(task => task !== '')
  return [...DEBUG_TASKS]
}

/**
 * True when a path looks like a Gradle APK output.
 *
 * `<module>/build/outputs/apk/<variant>/<name>.apk` is the layout AGP has used
 * for years; matching on the tail instead of an exact prefix keeps it working
 * for nested modules and for `androidTest` variants.
 *
 * @param {string} relativePath Path relative to the project root, `/` or `\`.
 */
export function isApkOutput(relativePath) {
  const normalized = String(relativePath ?? '').replace(/\\/g, '/')
  if (!normalized.toLowerCase().endsWith('.apk')) return false
  return /(?:^|\/)build\/outputs\/apk\/(?:.+\/)?[^/]+\.apk$/i.test(normalized)
}

/**
 * Order APKs newest first.
 * @param {ReadonlyArray<{ path: string, mtimeMs?: number }>} entries
 */
export function sortApksNewestFirst(entries) {
  return [...(Array.isArray(entries) ? entries : [])].sort((left, right) => {
    const delta = (Number(right?.mtimeMs) || 0) - (Number(left?.mtimeMs) || 0)
    if (delta !== 0) return delta
    return String(left?.path ?? '').localeCompare(String(right?.path ?? ''))
  })
}

/**
 * Find the Gradle task that failed.
 *
 * Both shapes matter: a `> Task :x FAILED` line is the common case, while a
 * configuration-time failure has no task line at all and only names the task in
 * the "Execution failed for task" paragraph.
 *
 * @param {unknown} output
 */
export function parseFailingTask(output) {
  const text = String(output ?? '')
  const taskLine = /^> Task (:\S+) FAILED\s*$/m.exec(text)
  if (taskLine !== null) return taskLine[1]
  const execution = /Execution failed for task '([^']+)'/.exec(text)
  if (execution !== null) return execution[1]
  const taskInQuote = /Could not determine the dependencies of task '([^']+)'/.exec(text)
  if (taskInQuote !== null) return taskInQuote[1]
  return ''
}

/**
 * Turn Gradle's failure output into a Chinese sentence plus a category.
 *
 * The categories exist because the fix is completely different for each:
 * a repository problem is not fixed by editing Java, and a JDK mismatch is not
 * fixed by changing `compileSdk`.
 *
 * @param {unknown} output
 * @param {number} [tailLimit]
 */
export function classifyGradleFailure(output, tailLimit = FAILURE_TAIL_LIMIT) {
  const text = String(output ?? '')
  const failingTask = parseFailingTask(text)
  /** @type {{ category: string, summary: string, hint: string }} */
  let diagnosis = {
    category: 'build',
    summary: 'Gradle 构建失败。',
    hint: '看下面的日志定位具体任务与原因。',
  }
  if (/Could not resolve|Could not GET|Could not download|Read timed out|Connection reset/i.test(text)) {
    diagnosis = {
      category: 'dependency',
      summary: '依赖下载失败：仓库不可达或本地没有缓存。',
      hint: '检查网络/代理，或给工程补上离线的依赖缓存后再构建。',
    }
  } else if (/Failed to load native library|Could not initialize native services/i.test(text)) {
    diagnosis = {
      category: 'gradle-native',
      summary: 'Gradle 启动失败：加载不了自己的 native 库（~/.gradle/native）。',
      hint: '常见原因是另一个 Gradle 进程占着 native 库的锁；等它结束，或给这次构建换一个 GRADLE_USER_HOME。',
    }
  } else if (/Unsupported class file major version|Unsupported Java|requires Java \d+|No matching toolchains/i.test(text)) {
    diagnosis = {
      category: 'jdk',
      summary: 'JDK 与这个 Gradle/AGP 版本不匹配。',
      hint: '换用 Gradle 支持的 JDK（Gradle 8.x 一般用 JDK 17/21），或在设置里指定 Java Home。',
    }
  } else if (/SDK location not found|sdk\.dir|ANDROID_HOME/i.test(text)) {
    diagnosis = {
      category: 'sdk',
      summary: 'Gradle 不知道 Android SDK 在哪。',
      hint: '在工程根目录建 local.properties 写 sdk.dir=<SDK 路径>，或设置 ANDROID_HOME。',
    }
  } else if (/compileSdk|Android Gradle plugin requires|Minimum supported Gradle version|plugin version .* is too old/i.test(text)) {
    diagnosis = {
      category: 'plugin',
      summary: 'AGP 与 Gradle（或 compileSdk）版本不兼容。',
      hint: '按日志要求升级 Gradle 或 build.gradle 里的 AGP/compileSdk。',
    }
  } else if (/Execution failed for task|^> Task .* FAILED/m.test(text)) {
    diagnosis = {
      category: 'task',
      summary: 'Gradle 任务执行失败。',
      hint: '看下面日志里该任务的报错；Java 编译错误会在文件:行号处直接列出。',
    }
  }
  const taskPart = failingTask === '' ? '' : `失败任务：${failingTask}。`
  return {
    ...diagnosis,
    failingTask,
    message: `${diagnosis.summary}${taskPart}${diagnosis.hint}`,
    tail: clip(text, tailLimit, { fromEnd: true }),
  }
}

/**
 * Detect the Android Gradle Plugin and its version from build files.
 *
 * Handles the three ways projects declare it: the plugins DSL with a version,
 * a `com.android.tools.build:gradle` classpath, and a version catalog alias
 * (`libs.plugins.android.application`) which cannot be resolved without reading
 * `gradle/libs.versions.toml` — so that last one is reported as `catalog`.
 *
 * @param {Record<string, string>} files File name → text.
 */
export function detectAndroidPlugin(files) {
  const entries = Object.entries(files ?? {})
  /** @type {Array<{ plugin: string, version: string, file: string, style: string }>} */
  const found = []
  for (const [file, raw] of entries) {
    const text = String(raw ?? '')
    for (const match of text.matchAll(/id\s*\(?\s*["'](com\.android\.[a-z.]+)["']\s*\)?\s*version\s*["']([^"']+)["']/g)) {
      found.push({ plugin: match[1], version: match[2], file, style: 'plugins-dsl' })
    }
    for (const match of text.matchAll(/classpath\s*\(?\s*["']com\.android\.tools\.build:gradle:([^"']+)["']/g)) {
      found.push({ plugin: 'com.android.application', version: match[1], file, style: 'classpath' })
    }
    for (const match of text.matchAll(/alias\s*\(?\s*(?:libs\.plugins\.[A-Za-z0-9_.]+)["']?\s*\)?/g)) {
      if (/com\.android\.application/.test(text) || /android/i.test(match[0])) {
        found.push({ plugin: 'com.android.application', version: '', file, style: 'version-catalog' })
      }
    }
    if (/id\s*\(?\s*["']com\.android\.application["']\s*\)?/.test(text) && !found.some(entry => entry.file === file)) {
      found.push({ plugin: 'com.android.application', version: '', file, style: 'plugins-dsl' })
    }
  }
  return found
}

// ---------------------------------------------------------------------------
// APK discovery
// ---------------------------------------------------------------------------

/**
 * Collect APKs produced by a Gradle build, newest first.
 *
 * Bounded on purpose: `build/` of a large project holds tens of thousands of
 * files, so the walk stops at `maxEntries` and never descends into `.gradle`.
 *
 * @param {string} projectDir
 * @returns {Promise<Array<{ path: string, bytes: number, mtimeMs: number, relative: string }>>}
 */
export async function discoverApks(projectDir) {
  const files = await walkFiles(projectDir, { maxDepth: 10, maxEntries: 20_000, skip: ['.git', '.gradle', '.idea', 'node_modules'] })
  const entries = []
  for (const file of files) {
    const relative = path.relative(projectDir, file).replace(/\\/g, '/')
    if (!isApkOutput(relative)) continue
    try {
      const info = await stat(file)
      entries.push({ path: file, bytes: info.size, mtimeMs: info.mtimeMs, relative })
    } catch {
      /* the file vanished between listing and stat */
    }
  }
  return sortApksNewestFirst(entries)
}

/**
 * Accumulate stdout into lines for the task log.
 * @param {(line: string) => void} onLine
 */
function createLineBuffer(onLine) {
  let pending = ''
  return {
    push(chunk) {
      pending += String(chunk ?? '')
      if (pending.length > 65_536) {
        // A single enormous line (a download progress row) must not grow forever.
        onLine(pending)
        pending = ''
        return
      }
      const parts = pending.split(/\r?\n/)
      pending = parts.pop() ?? ''
      for (const line of parts) onLine(line)
    },
    flush() {
      if (pending.trim() !== '') onLine(pending)
      pending = ''
    },
  }
}

// ---------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------

/**
 * Create the Gradle builder.
 *
 * @param {{
 *   env: { probe: (options?: { refresh?: boolean }) => Promise<any> },
 *   settings: { get: () => any },
 *   tasks: { start: Function, wait: Function },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} options
 */
export function createGradleBuilder(options) {
  const { env, settings, tasks } = options
  const logger = options.logger ?? {}

  /**
   * Describe a project directory without running anything.
   *
   * @param {string} projectDir
   * @returns {Promise<{
   *   ok: boolean, dir: string, wrapper: string, gradle: string, gradleKind: string,
   *   gradleVersion: string, androidPlugin: Array<{ plugin: string, version: string, file: string, style: string }>,
   *   buildFiles: string[], message?: string,
   * }>}
   */
  async function inspectProject(projectDir) {
    const dir = path.resolve(String(projectDir ?? '.'))
    if (!(await isDirectory(dir))) {
      return {
        ok: false,
        dir,
        wrapper: '',
        gradle: '',
        gradleKind: 'none',
        gradleVersion: '',
        androidPlugin: [],
        buildFiles: [],
        message: `工程目录不存在：${dir}`,
      }
    }
    const config = settings.get()
    const report = await env.probe()
    const wrapper = await findProjectWrapper(dir)
    const entry = pickGradleEntry({
      wrapper,
      configured: config?.paths?.gradle ?? '',
      detected: report?.gradle?.path ?? '',
    })

    /** @type {Record<string, string>} */
    const texts = {}
    /** @type {string[]} */
    const buildFiles = []
    for (const relative of PROJECT_FILES) {
      const file = path.join(dir, ...relative.split('/'))
      if (!(await isFile(file))) continue
      buildFiles.push(relative)
      try {
        texts[relative] = await readFile(file, 'utf8')
      } catch {
        texts[relative] = ''
      }
    }

    const wrapperProperties = texts['gradle/wrapper/gradle-wrapper.properties'] ?? ''
    const wrapperVersion = parseWrapperVersion(wrapperProperties)
    const gradleVersion = entry.kind === 'wrapper'
      ? wrapperVersion
      : String(report?.gradle?.version ?? '') || wrapperVersion

    return {
      ok: true,
      dir,
      wrapper,
      gradle: entry.path,
      gradleKind: entry.kind,
      gradleVersion,
      androidPlugin: detectAndroidPlugin(texts),
      buildFiles,
    }
  }

  /**
   * Run a Gradle build.
   *
   * `env` is merged over the default JVM environment. It exists because a second
   * Gradle process on the same machine can hold the lock on
   * `~/.gradle/native/platform/*.dll`, which makes every other Gradle start fail
   * with "Failed to load native library"; pointing `GRADLE_USER_HOME` somewhere
   * private is the supported escape hatch, and the only one that leaves the
   * user's real Gradle home untouched.
   *
   * @param {{
   *   projectDir: string, tasks?: string[], mode?: 'debug'|'release',
   *   extraArgs?: string[], wait?: boolean, background?: boolean,
   *   timeoutMs?: number, signal?: AbortSignal, onLine?: (line: string) => void,
   *   env?: Record<string, string>,
   * }} [input]
   * @returns {Promise<{
   *   ok: boolean, apkPaths: string[], durationMs: number, taskId?: string,
   *   output: string, message: string, tasks?: string[], failingTask?: string,
   *   category?: string, apks?: Array<{ path: string, bytes: number, mtimeMs: number }>,
   *   gradle?: string, gradleKind?: string, gradleVersion?: string,
   * }>}
   */
  async function build(input = {}) {
    const projectDir = path.resolve(String(input?.projectDir ?? '.'))
    const config = settings.get()
    const timeoutMs = clampInt(input?.timeoutMs, 10_000, 3_600_000, clampInt(config?.build?.timeoutMs, 10_000, 3_600_000, GRADLE_TIMEOUT_MS))
    const title = `Gradle 构建：${path.basename(projectDir)}`

    /** @type {any} */
    let captured
    const task = tasks.start({
      kind: 'build-gradle',
      title,
      run: async control => {
        captured = await execute(projectDir, input, control)
        if (captured.ok !== true) {
          // The task must end red when the build failed; `captured` keeps the
          // structured result (APK list, failing task, tail) for `build()`.
          throw new Error(captured.message)
        }
        return captured
      },
    })

    if (input?.background === true) {
      return {
        ok: true,
        apkPaths: [],
        durationMs: 0,
        taskId: task.id,
        output: '',
        message: 'Gradle 构建已在后台开始，用 android_task（action=get）查看进度与日志。',
      }
    }
    if (input?.wait === false) {
      return { ok: true, apkPaths: [], durationMs: 0, taskId: task.id, output: '', message: 'Gradle 构建已开始（未等待结果）。' }
    }

    const view = await tasks.wait(task.id, { timeoutMs: timeoutMs + 5_000, signal: input?.signal })
    if (view === undefined) {
      return { ok: false, apkPaths: [], durationMs: 0, taskId: task.id, output: '', message: '构建任务丢失（可能已被清理），请重试。' }
    }
    if (view.timedOut === true) {
      tasks.cancel?.(task.id)
      return {
        ok: false,
        apkPaths: [],
        durationMs: timeoutMs,
        taskId: task.id,
        output: captured?.output ?? '',
        message: `Gradle 构建超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已取消。看任务日志判断是卡在下载还是编译。`,
      }
    }
    if (captured !== undefined) return { ...captured, taskId: task.id }
    return {
      ok: false,
      apkPaths: [],
      durationMs: view.durationMs ?? 0,
      taskId: task.id,
      output: '',
      message: view.error === '' ? 'Gradle 构建失败。' : `Gradle 构建失败：${view.error}`,
    }
  }

  /**
   * The real implementation, kept out of `build()` so that method stays a thin
   * wrapper around the task registry.
   *
   * @param {string} projectDir
   * @param {any} input
   * @param {any} control Task controller.
   * @returns {Promise<any>}
   */
  async function execute(projectDir, input, control) {
    const startedAt = Date.now()
    const config = settings.get()
    const report = await env.probe()
    const timeoutMs = clampInt(
      input?.timeoutMs,
      10_000,
      3_600_000,
      clampInt(config?.build?.timeoutMs, 10_000, 3_600_000, GRADLE_TIMEOUT_MS),
    )
    const inspection = await inspectProject(projectDir)

    if (!inspection.ok) {
      return { ok: false, apkPaths: [], durationMs: Date.now() - startedAt, output: '', message: inspection.message ?? '工程目录不存在。' }
    }
    if (inspection.gradle === '') {
      return {
        ok: false,
        apkPaths: [],
        durationMs: Date.now() - startedAt,
        output: '',
        message: '找不到 Gradle：工程里没有 gradlew.bat/gradlew，系统里也没有 gradle。给工程加 wrapper（gradle wrapper），或在设置里指定 gradle 路径。',
      }
    }

    const tasksToRun = gradleTasksForMode(input?.mode, config?.build?.gradleTasks, input?.tasks)
    const flags = gradleFlags(inspection.gradleVersion)
    // Gradle rejects a repeated single-value option ("Multiple arguments were
    // provided for command-line option '--console'"), and `--console=plain` is
    // exactly what a caller might pass on its own. Keep the caller's value and
    // drop the duplicate: the last occurrence would win anyway.
    const extraArgs = (Array.isArray(input?.extraArgs) ? input.extraArgs : [])
      .map(value => String(value ?? ''))
      .filter(value => value !== '')
    const mergedFlags = flags.filter(flag => !extraArgs.some(argument => argument.split('=')[0] === flag.split('=')[0]))
    // AGP reads CI signing material from `android.injected.signing.*`; passing
    // it as -P keeps keystores and passwords out of the project files.
    const signingArgs = []
    const signing = input?.signing
    if (signing !== undefined && typeof signing.keystore === 'string' && signing.keystore !== '') {
      signingArgs.push(
        `-Pandroid.injected.signing.store.file=${signing.keystore}`,
        `-Pandroid.injected.signing.store.password=${signing.storePassword ?? ''}`,
        `-Pandroid.injected.signing.key.alias=${signing.alias ?? ''}`,
        `-Pandroid.injected.signing.key.password=${signing.keyPassword ?? signing.storePassword ?? ''}`,
      )
    }
    const args = [...tasksToRun, ...mergedFlags, ...signingArgs, ...extraArgs]

    const javaHome = report?.java?.home ?? ''
    /** @type {Record<string, string>} */
    const childEnv = { ...JAVA_ENV }
    if (javaHome !== '') childEnv.JAVA_HOME = javaHome
    // Caller-provided environment wins: it is how a caller points Gradle at a
    // specific JDK or at a private GRADLE_USER_HOME.
    for (const [key, value] of Object.entries(input?.env ?? {})) {
      if (typeof value === 'string' && value !== '') childEnv[key] = value
    }

    control?.progress?.(5, `运行 ${tasksToRun.join(' ')}`)
    control?.log?.(`[gradle] ${inspection.gradle} ${args.join(' ')}`)
    control?.log?.(`[gradle] cwd=${projectDir}`)

    const buffer = createLineBuffer(line => {
      control?.log?.(line)
      try {
        input?.onLine?.(line)
      } catch (error) {
        logger.warn?.(`android-forge: gradle onLine callback failed: ${String(error)}`)
      }
    })

    const result = await runProcess(inspection.gradle, args, {
      cwd: projectDir,
      env: childEnv,
      timeoutMs,
      signal: control?.signal,
      maxOutputChars: 400_000,
      mustSucceed: false,
      raw: true,
      onStdout: chunk => buffer.push(chunk),
      onStderr: chunk => buffer.push(chunk),
    })
    buffer.flush()
    if (result.pid !== undefined) control?.setPid?.(result.pid)

    const output = [result.stdout, result.stderr].filter(part => String(part ?? '').trim() !== '').join('\n')
    const durationMs = Date.now() - startedAt

    if (!result.ok) {
      const failure = classifyGradleFailure(
        result.timedOut
          ? `${output}\n\n（进程在 ${timeoutMs}ms 后被强制结束）`
          : output,
      )
      control?.progress?.(100, '构建失败')
      return {
        ok: false,
        apkPaths: [],
        durationMs,
        output: failure.tail,
        message: result.timedOut
          ? `Gradle 构建超时（${Math.round(timeoutMs / 1000)} 秒），已终止。${failure.message}`
          : failure.message,
        tasks: tasksToRun,
        failingTask: failure.failingTask,
        category: failure.category,
        gradle: inspection.gradle,
        gradleKind: inspection.gradleKind,
        gradleVersion: inspection.gradleVersion,
      }
    }

    const apks = await discoverApks(projectDir)
    const apkPaths = apks.map(entry => entry.path)
    control?.progress?.(100, '构建完成')
    control?.log?.(`[gradle] 产物 ${apkPaths.length} 个`)
    const summary = apkPaths.length === 0
      ? `Gradle 报告成功，但 ${projectDir} 下没有找到 APK；确认任务里包含 assembleDebug/assembleRelease。`
      : `构建成功：${apkPaths.length} 个 APK，用时 ${formatDuration(durationMs)}。`
    return {
      ok: true,
      apkPaths,
      apks,
      durationMs,
      output: clip(output, SUCCESS_TAIL_LIMIT, { fromEnd: true }),
      message: apkPaths.length === 0 ? summary : `${summary}最新产物：${apkPaths[0]}`,
      tasks: tasksToRun,
      gradle: inspection.gradle,
      gradleKind: inspection.gradleKind,
      gradleVersion: inspection.gradleVersion,
    }
  }

  return {
    inspectProject,
    build,
    discoverApks,
    /** Version query used by the settings page's "重新检测" button. */
    async version() {
      const report = await env.probe({ refresh: true })
      return {
        ok: report?.gradle?.available === true,
        path: report?.gradle?.path ?? '',
        kind: report?.gradle?.kind ?? 'none',
        version: report?.gradle?.version ?? '',
      }
    },
  }
}


