/**
 * The app lifecycle: install, launch, stop, clear, inspect.
 *
 * Every method is a thin, predictable wrapper over `lib/adb.js` plus the two
 * things adb does not tell you by itself:
 *
 * - **which package an APK installs as.** `adb install` only prints `Success`,
 *   so the name comes from `aapt2 dump badging`; when no aapt2 exists the
 *   package list is diffed around the install instead, and when that is
 *   ambiguous the answer is honestly "unknown" rather than a guess.
 * - **whether a launch actually happened.** `am start` exits 0 for a missing
 *   activity on some Android versions, so the return value is cross-checked
 *   against `mCurrentFocus` before the call claims success.
 *
 * Everything returns `{ ok, message, … }`; nothing throws. The message is a
 * Chinese sentence that says what to do next, because it is what the model
 * reads when a call fails.
 *
 * @module dsh-android-forge/lib/app
 */

import { copyFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveExecutable, runProcess } from './process.js'
import { clip, oneLine, shortId, sleep } from './util.js'

/** Installing a big APK is the slowest ordinary adb call; never allow less. */
const MIN_INSTALL_TIMEOUT_MS = 300_000

/** How many permissions one grant/revoke call accepts. */
const MAX_PERMISSIONS = 32

/** How many packages `list` returns before it truncates. */
const MAX_LISTED_PACKAGES = 500

/** How long a launch waits for the focused window to become the app. */
const FOCUS_POLL_ATTEMPTS = 12

/** Delay between focus polls; 12 × 350ms ≈ 4s, enough for a cold start. */
const FOCUS_POLL_MS = 350

/** How much tool output a failure message may quote. */
const MAX_QUOTED_OUTPUT = 600

/** Failure codes worth naming in the message, with the action that fixes them. */
const INSTALL_FAILURES = [
  { code: 'INSTALL_FAILED_ALREADY_EXISTS', hint: '同名包已存在且不允许覆盖：加上 reinstall=true，或先卸载。' },
  { code: 'INSTALL_FAILED_UPDATE_INCOMPATIBLE', hint: '签名与已安装版本不同：先卸载旧版本（uninstall）再装。' },
  { code: 'INSTALL_FAILED_VERSION_DOWNGRADE', hint: '版本号比设备上的旧：加上 downgrade=true，或提高 versionCode。' },
  { code: 'INSTALL_FAILED_OLDER_SDK', hint: 'APK 的 minSdk 高于设备系统版本：换个系统版本更高的设备，或重新构建。' },
  { code: 'INSTALL_FAILED_INSUFFICIENT_STORAGE', hint: '设备存储空间不足：清理后再装。' },
  { code: 'INSTALL_FAILED_USER_RESTRICTED', hint: '设备禁止安装（常见于厂商系统或 MuMu 的安装限制）：在设备上允许「安装未知来源应用」。' },
  { code: 'INSTALL_FAILED_VERIFICATION_FAILURE', hint: '设备校验安装包失败：确认 APK 完整，或关闭设备的安装校验。' },
  { code: 'INSTALL_FAILED_TEST_ONLY', hint: '这是 testOnly 包：加上 testOnly=true 再装。' },
  { code: 'INSTALL_FAILED_NO_MATCHING_ABIS', hint: 'APK 里没有设备能用的 ABI：构建 x86_64 版本给模拟器。' },
  { code: 'INSTALL_PARSE_FAILED', hint: 'APK 解析失败：多半是构建产物不完整，重新构建。' },
  { code: 'INSTALL_FAILED_INVALID_APK', hint: 'APK 结构不合法：多半是构建产物不完整，重新构建。' },
]

/* ------------------------------------------------------------------ parsing */

/** True when the string is a plausible Android package name. */
export function isValidPackageName(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(value.trim())
}

/**
 * Parse `aapt2 dump badging` (and the older `aapt dump badging`).
 *
 * Sample (aapt2 37.0.0, this machine):
 * ```
 * package: name='com.example.quickbuild' versionCode='1' versionName='1.0' …
 * minSdkVersion:'24'
 * targetSdkVersion:'35'
 * application-label:'QuickBuild Spike'
 * launchable-activity: name='com.example.quickbuild.MainActivity'  label='…'
 * ```
 * aapt1 spells the SDK bounds `sdkVersion`, so both are accepted. Badging also
 * prints a bare `main` line and feature groups; everything unrecognised is
 * ignored, which is what keeps this stable across build-tools versions.
 *
 * @param {string} text
 */
export function parseBadging(text) {
  const source = typeof text === 'string' ? text : ''
  const pick = pattern => pattern.exec(source)?.[1]?.trim() ?? ''
  const packageName = pick(/package:\s+name='([^']*)'/)
  const label = pick(/application-label(?:-[a-z]{2}(?:-r[A-Z]{2})?)?:\s*'([^']*)'/)
    || pick(/application:\s+label='([^']*)'/)
  return {
    ok: packageName !== '',
    package: packageName,
    versionName: pick(/versionName='([^']*)'/) || pick(/versionName:\s*'([^']*)'/),
    versionCode: pick(/versionCode='([^']*)'/) || pick(/versionCode:\s*'([^']*)'/),
    minSdk: Number(pick(/minSdkVersion:'([^']*)'/) || pick(/sdkVersion:'([^']*)'/)) || 0,
    targetSdk: Number(pick(/targetSdkVersion:'([^']*)'/)) || 0,
    label,
    launcherActivity: pick(/launchable-activity:\s+name='([^']*)'/),
    locales: pick(/locales:\s*'([^']*)'/),
  }
}

/**
 * Interpret the output of `adb install`.
 *
 * A zero exit code is not enough: adb prints `Failure [INSTALL_FAILED_…]` and
 * still exits 0 on some platforms, so both signals are required.
 * @param {string} text
 */
export function parseInstallOutput(text) {
  const source = typeof text === 'string' ? text : ''
  // The code is `[A-Z0-9_]+`: the trailing ':' of `Failure [CODE: detail]` is
  // punctuation, not part of the name.
  const failure = /Failure\s*\[?\s*([A-Z][A-Z0-9_]*)/i.exec(source)
  const successLine = /(^|\n)\s*Success\s*$/m.test(source) || /(^|\n)\s*Success\b/m.test(source)
  const ok = successLine && failure === null
  const code = failure?.[1] ?? ''
  const known = INSTALL_FAILURES.find(entry => code.toUpperCase().startsWith(entry.code))
  return {
    ok,
    code,
    hint: known?.hint ?? (failure === null ? '' : '看下面的 adb 输出，或用 logcat 查 PackageManager 的报错。'),
    message: oneLine(source, MAX_QUOTED_OUTPUT),
  }
}

/** First APK path from `pm path <pkg>` output. */
export function parsePmPath(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^package:(.+)$/.exec(line.trim())
    if (match !== null) return match[1].trim()
  }
  return ''
}

/**
 * Split a window component into its parts.
 *
 * Accepts `com.app/.MainActivity`, `com.app/com.app.MainActivity`,
 * `com.app/.ui.MainActivity` and a bare package name; returns empty strings
 * instead of throwing on anything else.
 * @param {string} value
 */
export function parseComponent(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const slash = text.indexOf('/')
  if (slash <= 0) {
    return { package: isValidPackageName(text) ? text : '', activity: '', component: text }
  }
  const packageName = text.slice(0, slash)
  const rawActivity = text.slice(slash + 1)
  const activity = rawActivity.startsWith('.') ? `${packageName}${rawActivity}` : rawActivity
  return { package: packageName, activity, component: `${packageName}/${rawActivity}` }
}

/**
 * Read what `am start -W` reported.
 *
 * Output on Android 15:
 * ```
 * Starting: Intent { cmp=com.example/.MainActivity }
 * Status: ok
 * LaunchState: COLD
 * TotalTime: 312
 * ```
 * A missing activity prints `Error type 3` / `Error: Activity class … does not
 * exist.` and still exits 0 on some builds, which is why this returns `ok`.
 * @param {string} text
 */
export function parseAmStartOutput(text) {
  const source = typeof text === 'string' ? text : ''
  const status = /Status:\s*(\w+)/.exec(source)?.[1] ?? ''
  const launchState = /LaunchState:\s*(\w+)/.exec(source)?.[1] ?? ''
  const totalTimeMs = Number(/TotalTime:\s*(\d+)/.exec(source)?.[1] ?? 0) || 0
  const component = /cmp=([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)/.exec(source)?.[1] ?? ''
  const error = /Error type \d+/.exec(source)?.[0]
    ?? /Error:\s*Activity class \{[^}]*\} does not exist/.exec(source)?.[0]
    ?? /Permission Denial[^\n]*/.exec(source)?.[0]
    ?? ''
  const ok = error === '' && (status === 'ok' || /Activity:\s*[A-Za-z0-9_.]+\//.test(source))
  return { ok, status, launchState, totalTimeMs, component, error: oneLine(error, 200) }
}

/**
 * Normalise a permission list.
 *
 * Full names pass through; a bare word is assumed to be a framework permission
 * (`camera` → `android.permission.CAMERA`), which is what an agent writes when
 * it is in a hurry. Results are deduped, validated and capped.
 * @param {unknown} input
 */
export function normalizePermissions(input) {
  const raw = Array.isArray(input) ? input : [input]
  const out = []
  const seen = new Set()
  for (const entry of raw) {
    for (const token of String(entry ?? '').split(/[\s,;]+/)) {
      const value = token.trim()
      if (value === '') continue
      const full = value.includes('.')
        ? value
        : `android.permission.${value.replace(/[^A-Za-z0-9_]/g, '').toUpperCase()}`
      if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(full)) continue
      if (seen.has(full)) continue
      seen.add(full)
      out.push(full)
      if (out.length >= MAX_PERMISSIONS) return out
    }
  }
  return out
}

/** The one difference between two package-name snapshots, or '' when ambiguous. */
export function diffPackageSets(before, after) {
  const added = []
  for (const name of after) {
    if (!before.has(name)) added.push(name)
    if (added.length > 1) return ''
  }
  return added.length === 1 ? added[0] : ''
}

/* --------------------------------------------------------------- validation */

/** Verify an APK path without touching the device. */
export function validateApkPath(apk) {
  const raw = typeof apk === 'string' ? apk.trim().replace(/^"(.*)"$/, '$1') : ''
  if (raw === '') return { ok: false, message: '没有给出 APK 路径。请传绝对路径，或相对当前工作目录的路径。' }
  const resolved = path.resolve(raw)
  if (!/\.apk$/i.test(resolved)) {
    return { ok: false, message: `不是 .apk 文件：${resolved}。请指向构建产物（例如 app/build/outputs/apk/debug/app-debug.apk）。` }
  }
  let info
  try {
    info = statSync(resolved)
  } catch {
    return { ok: false, message: `找不到 APK：${resolved}。路径要写完整；相对路径按当前工作目录解析（${process.cwd()}）。` }
  }
  if (!info.isFile()) return { ok: false, message: `这不是文件：${resolved}。` }
  if (info.size < 512) {
    return { ok: false, message: `APK 太小（${info.size} 字节），不像是完整的安装包：${resolved}。重新构建后再装。` }
  }
  return { ok: true, path: resolved, bytes: info.size }
}

/* ------------------------------------------------------------------- factory */

/**
 * Create the app facade.
 *
 * `env` is optional: when it is given, `aapt2` is taken from the probed
 * toolchain; when it is not, aapt2 is still found by deriving the SDK from
 * `adb`'s own location (platform-tools sits next to build-tools), so a caller
 * that only wires adb still gets accurate package names.
 *
 * @param {{
 *   adb: ReturnType<import('./adb.js').createAdb>,
 *   settings: { get: () => any },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   env?: { probe: (options?: { refresh?: boolean }) => Promise<any> },
 * }} options
 */
export function createApps(options = {}) {
  const { adb, settings } = options
  const logger = options.logger ?? {}
  const env = options.env

  /** Current settings snapshot; always complete. */
  function config() {
    try {
      return settings.get?.() ?? {}
    } catch {
      return {}
    }
  }

  /** Default adb timeout for one device command. */
  function commandTimeout(explicit) {
    const configured = Number(config()?.defaults?.adbTimeoutMs)
    const fallback = Number.isFinite(configured) && configured > 0 ? configured : 60_000
    if (Number.isFinite(explicit) && explicit > 0) return explicit
    return Math.max(fallback, 5_000)
  }

  /** Installing is never given less than five minutes. */
  function installTimeout(explicit) {
    if (Number.isFinite(explicit) && explicit > 0) return explicit
    return Math.max(commandTimeout(undefined), MIN_INSTALL_TIMEOUT_MS)
  }

  /** Resolve the serial a call should target, honouring the configured default. */
  function requireSerial(serial) {
    const explicit = typeof serial === 'string' ? serial.trim() : ''
    if (explicit !== '') return { ok: true, serial: explicit }
    const configured = String(config()?.defaults?.serial ?? '').trim()
    if (configured !== '') return { ok: true, serial: configured, fromDefaults: true }
    return {
      ok: false,
      message: '没有指定设备。请传入 serial（例如 emulator-5554），或在「安卓工坊 → 设置」里填一个默认设备。',
    }
  }

  /** Validate a package argument. */
  function requirePackage(pkg) {
    const value = typeof pkg === 'string' ? pkg.trim() : ''
    if (!isValidPackageName(value)) {
      return {
        ok: false,
        message: `包名不合法：${oneLine(String(pkg ?? ''), 80) || '(空)'}。应该像 com.example.app；用 android_app（action=list）可以列出设备上已有的包名。`,
      }
    }
    return { ok: true, package: value }
  }

  /** aapt2 executable, or an empty string when this machine has none. */
  let aapt2Cache
  async function resolveAapt2() {
    if (aapt2Cache !== undefined) return aapt2Cache
    aapt2Cache = ''
    try {
      if (env !== undefined) {
        const report = await env.probe()
        const fromEnv = report?.tools?.aapt2 ?? report?.sdk?.buildTools?.[0]?.aapt2 ?? ''
        if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(fromEnv)) {
          aapt2Cache = fromEnv
          return aapt2Cache
        }
      }
    } catch {
      /* fall through to derivation */
    }
    // Derive the SDK from adb: <sdk>/platform-tools/adb, <sdk>/build-tools/<ver>/aapt2.
    const adbPath = (() => {
      try {
        return adb?.executable?.() ?? ''
      } catch {
        return ''
      }
    })()
    if (adbPath !== '') {
      const sdkDir = path.dirname(path.dirname(adbPath))
      const buildTools = path.join(sdkDir, 'build-tools')
      const versions = []
      try {
        for (const entry of requireOrderedBuildTools(buildTools)) versions.push(entry)
      } catch {
        /* unreadable build-tools is the same as missing */
      }
      for (const version of versions) {
        const candidate = path.join(buildTools, version, process.platform === 'win32' ? 'aapt2.exe' : 'aapt2')
        if (existsSync(candidate)) {
          aapt2Cache = candidate
          return aapt2Cache
        }
      }
    }
    aapt2Cache = resolveExecutable([], ['aapt2'])
    logger.debug?.(`android-forge: aapt2 ${aapt2Cache === '' ? 'not found' : aapt2Cache}`)
    return aapt2Cache
  }

  /** Build-tools directory names, newest first (numeric-aware). */
  function requireOrderedBuildTools(dir) {
    // Local require of readdirSync keeps the module's import list honest about
    // what the hot paths use.
    const { readdirSync } = /** @type {typeof import('node:fs')} */ (require('node:fs'))
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
  }

  /** `aapt2 dump badging` for one APK, or a failed result with the reason. */
  async function apkInfo(apk, infoOptions = {}) {
    const checked = validateApkPath(apk)
    if (!checked.ok) return checked
    const aapt2 = await resolveAapt2()
    if (aapt2 === '') {
      return {
        ok: false,
        path: checked.path,
        reason: 'no-aapt2',
        message: '没有找到 aapt2，读不出 APK 的包名/版本信息。装 Android SDK build-tools 后就能读到。',
      }
    }
    const result = await runProcess(aapt2, ['dump', 'badging', checked.path], {
      timeoutMs: commandTimeout(infoOptions.timeoutMs ?? 60_000),
      mustSucceed: false,
      signal: infoOptions.signal,
    })
    if (!result.ok) {
      return {
        ok: false,
        path: checked.path,
        reason: 'badging-failed',
        message: `aapt2 读不出这个 APK：${oneLine(result.stderr || result.stdout || `退出码 ${result.code}`, 300)}。构建产物可能不完整。`,
      }
    }
    const badging = parseBadging(result.stdout)
    if (!badging.ok) {
      return { ok: false, path: checked.path, reason: 'no-package', message: 'aapt2 没有输出包名，这个 APK 多半不是合法的 Android 安装包。' }
    }
    return { ok: true, path: checked.path, bytes: checked.bytes, ...badging, message: `包名 ${badging.package}` }
  }

  /** Every package name on the device, for the install-diff fallback. */
  async function packageNames(serial, runOptions = {}) {
    const listed = await adb.listPackages(serial, { thirdParty: false, signal: runOptions.signal })
    if (listed.ok !== true) return undefined
    return new Set(listed.packages.map(entry => entry.package))
  }

  /**
   * A copy of an APK at an ASCII-only path.
   *
   * aapt2 and some adb builds mishandle non-ASCII arguments on Windows, so an
   * APK under a Chinese directory is installed from a temporary copy.
   * @returns {{ path: string, cleanup: () => void, copied: boolean }}
   */
  function prepareApkPath(apkPath) {
    if (!/[^\x20-\x7E]/.test(apkPath)) return { path: apkPath, cleanup() {}, copied: false }
    const target = path.join(tmpdir(), `android-forge-apk-${shortId()}.apk`)
    copyFileSync(apkPath, target)
    return {
      path: target,
      copied: true,
      cleanup() {
        try {
          rmSync(target, { force: true })
        } catch {
          /* best effort */
        }
      },
    }
  }

  /** Build the failure message for a rejected install. */
  function installFailureMessage(parsed, rawOutput, apkPath) {
    const quoted = clip(parsed.message === '' ? oneLine(rawOutput, MAX_QUOTED_OUTPUT) : parsed.message, MAX_QUOTED_OUTPUT)
    const hint = parsed.hint === '' ? '' : `原因：${parsed.hint}`
    return `安装失败：${oneLine(apkPath, 120)}${parsed.code === '' ? '' : `（${parsed.code}）`}。${hint}\n${quoted}`
  }

  /**
   * Install an APK.
   *
   * @param {string} serial
   * @param {string} apk
   * @param {{ reinstall?: boolean, grant?: boolean, downgrade?: boolean, testOnly?: boolean, timeoutMs?: number, signal?: AbortSignal }} [installOptions]
   */
  async function install(serial, apk, installOptions = {}) {
    if (installOptions.signal?.aborted === true) return { ok: false, cancelled: true, message: '操作已取消。' }
    const device = requireSerial(serial)
    if (!device.ok) return device
    const checked = validateApkPath(apk)
    if (!checked.ok) return checked

    /** @type {{ path: string, cleanup: () => void, copied: boolean } | undefined} */
    let prepared
    try {
      prepared = prepareApkPath(checked.path)
    } catch (error) {
      return { ok: false, message: `APK 路径含非 ASCII 字符，复制到临时目录失败：${oneLine(error?.message ?? error, 200)}。换一个纯英文路径再试。` }
    }
    try {
      const badging = await apkInfo(prepared.path, { signal: installOptions.signal }).catch(() => ({ ok: false, package: '' }))
      let packageName = badging.ok === true ? badging.package : ''
      let packageSource = packageName === '' ? '' : 'aapt2'
      // Only pay for a package-list snapshot when the name is still unknown.
      const before = packageName === '' ? await packageNames(device.serial, { signal: installOptions.signal }) : undefined

      const grant = installOptions.grant === undefined
        ? config()?.defaults?.grantPermissions === true
        : installOptions.grant === true
      const result = await adb.installApk(prepared.path, {
        serial: device.serial,
        reinstall: installOptions.reinstall !== false,
        grant,
        downgrade: installOptions.downgrade === true,
        testOnly: installOptions.testOnly === true,
        timeoutMs: installTimeout(installOptions.timeoutMs),
        signal: installOptions.signal,
      })
      const parsed = parseInstallOutput(result.message)
      if (result.ok !== true || parsed.ok !== true) {
        return {
          ok: false,
          package: packageName === '' ? undefined : packageName,
          path: checked.path,
          message: installFailureMessage(parsed, result.message, checked.path),
          output: clip(result.message, 4_000),
        }
      }

      if (packageName === '') {
        const after = await packageNames(device.serial, { signal: installOptions.signal })
        if (before !== undefined && after !== undefined) {
          packageName = diffPackageSets(before, after)
          if (packageName !== '') packageSource = 'pm-diff'
        }
      }

      // Positive evidence: the package must be visible to the package manager.
      if (packageName !== '') {
        const present = await adb.isInstalled(device.serial, packageName).catch(() => false)
        if (present !== true) {
          return {
            ok: false,
            package: packageName,
            path: checked.path,
            message: `adb 报告安装成功，但设备上查不到 ${packageName}。可能是 adb 的返回不完整：用 android_app（action=list）确认，或看 android_logcat 里 PackageManager 的记录。`,
          }
        }
      }

      const label = badging.ok === true && badging.label !== '' ? `「${badging.label}」` : ''
      const where = device.fromDefaults === true ? `（默认设备 ${device.serial}）` : `（${device.serial}）`
      const unknownHint = packageName === ''
        ? '没有 aapt2 也没有比对出包名：用 android_app（action=list）看一下新装的包。'
        : ''
      return {
        ok: true,
        package: packageName === '' ? undefined : packageName,
        packageSource: packageSource === '' ? 'unknown' : packageSource,
        path: checked.path,
        grant,
        note: unknownHint,
        message: `已安装${label}${packageName === '' ? '' : `：${packageName}`}${where}。`
          + `${grant ? '安装时带了 -g：应用声明过的运行时权限已直接授予。' : ''}${unknownHint}`,
      }
    } catch (error) {
      return { ok: false, message: `安装过程中出错：${oneLine(error?.message ?? error, 300)}。确认设备还在线（android_devices）后重试。` }
    } finally {
      prepared?.cleanup()
    }
  }

  /**
   * Uninstall a package.
   * @param {string} serial
   * @param {string} pkg
   * @param {{ keepData?: boolean, signal?: AbortSignal }} [uninstallOptions]
   */
  async function uninstall(serial, pkg, uninstallOptions = {}) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    const named = requirePackage(pkg)
    if (!named.ok) return named
    try {
      const result = await adb.uninstallApk(named.package, {
        serial: device.serial,
        keepData: uninstallOptions.keepData === true,
        signal: uninstallOptions.signal,
      })
      if (result.ok !== true) {
        return {
          ok: false,
          package: named.package,
          message: `卸载 ${named.package} 失败：${oneLine(result.message, MAX_QUOTED_OUTPUT)}。`
            + '如果是系统应用，普通 adb 卸不掉（可以试 pm uninstall --user 0）；如果包名不对，用 android_app（action=list）确认。',
          output: clip(result.message, 4_000),
        }
      }
      return {
        ok: true,
        package: named.package,
        keepData: uninstallOptions.keepData === true,
        message: `已卸载 ${named.package}（${device.serial}）${uninstallOptions.keepData === true ? '，保留了应用数据' : ''}。`,
      }
    } catch (error) {
      return { ok: false, message: `卸载过程中出错：${oneLine(error?.message ?? error, 300)}。确认设备还在线后重试。` }
    }
  }

  /** True when the focused window belongs to `pkg`. */
  function focusMatches(focus, pkg) {
    if (typeof focus !== 'string' || focus === '') return false
    const parsed = parseComponent(focus)
    return parsed.package === pkg
  }

  /**
   * Launch an app.
   *
   * @param {string} serial
   * @param {string} pkg
   * @param {{ activity?: string, wait?: boolean, stopFirst?: boolean, signal?: AbortSignal }} [launchOptions]
   */
  async function launch(serial, pkg, launchOptions = {}) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    const named = requirePackage(pkg)
    if (!named.ok) return named
    try {
      const started = await adb.startApp(device.serial, named.package, {
        activity: launchOptions.activity,
        stopFirst: launchOptions.stopFirst === true,
        wait: true,
        signal: launchOptions.signal,
      })
      const parsed = parseAmStartOutput(started.message)
      const component = started.component === '' ? parsed.component : started.component
      const startedOk = started.ok === true && parsed.ok === true

      // `am start` can exit 0 for a component that does not exist, so confirm
      // the app is actually in front unless the caller asked not to wait.
      let focus = ''
      let focused = false
      if (startedOk && launchOptions.wait !== false) {
        for (let attempt = 0; attempt < FOCUS_POLL_ATTEMPTS; attempt += 1) {
          focus = await adb.currentFocus(device.serial, { signal: launchOptions.signal }).catch(() => '')
          if (focusMatches(focus, named.package)) {
            focused = true
            break
          }
          if (attempt < FOCUS_POLL_ATTEMPTS - 1 && (await sleep(FOCUS_POLL_MS, launchOptions.signal)) === false) break
        }
      }

      if (!startedOk) {
        return {
          ok: false,
          package: named.package,
          component,
          message: `启动 ${named.package} 失败：${parsed.error !== '' ? parsed.error : oneLine(started.message, MAX_QUOTED_OUTPUT)}。`
            + '如果包里有多个 Activity，用 activity 参数指定；没有启动图标的应用需要用 activity 指明入口。',
          output: clip(started.message, 4_000),
        }
      }

      const timing = parsed.totalTimeMs > 0 ? `，${parsed.launchState === 'COLD' ? '冷启动' : parsed.launchState === 'HOT' ? '热启动' : '启动'} ${parsed.totalTimeMs}ms` : ''
      const notes = []
      if (launchOptions.wait !== false && !focused) {
        notes.push(`前台窗口现在${focus === '' ? '读不到' : `是 ${focus}`}，不是 ${named.package}；可能弹出了权限/系统对话框，或应用刚启动还没到前台。`)
      }
      return {
        ok: true,
        package: named.package,
        component,
        activity: parseComponent(component).activity,
        launchState: parsed.launchState,
        totalTimeMs: parsed.totalTimeMs,
        focused: launchOptions.wait === false ? undefined : focused,
        focus,
        note: notes.join(' '),
        message: `已启动 ${named.package}（${component}）${timing}${focused ? '，已在前台' : ''}。${notes.join(' ')}`,
      }
    } catch (error) {
      return { ok: false, message: `启动过程中出错：${oneLine(error?.message ?? error, 300)}。确认设备还在线后重试。` }
    }
  }

  /**
   * Force-stop an app.
   * @param {string} serial
   * @param {string} pkg
   */
  async function stop(serial, pkg) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    const named = requirePackage(pkg)
    if (!named.ok) return named
    try {
      const result = await adb.forceStop(device.serial, named.package)
      if (result.ok !== true) {
        return {
          ok: false,
          package: named.package,
          message: `强制停止 ${named.package} 失败：${oneLine(result.message, MAX_QUOTED_OUTPUT)}。确认设备还在线（android_devices）后重试。`,
        }
      }
      return { ok: true, package: named.package, message: `已强制停止 ${named.package}（${device.serial}）。` }
    } catch (error) {
      return { ok: false, message: `强制停止时出错：${oneLine(error?.message ?? error, 300)}。` }
    }
  }

  /**
   * Clear an app's data.
   * @param {string} serial
   * @param {string} pkg
   */
  async function clear(serial, pkg) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    const named = requirePackage(pkg)
    if (!named.ok) return named
    try {
      const result = await adb.clearData(device.serial, named.package)
      if (result.ok !== true) {
        return {
          ok: false,
          package: named.package,
          message: `清空 ${named.package} 的数据失败：${oneLine(result.message, MAX_QUOTED_OUTPUT)}。应用正在运行时先 stop 再试；系统应用清不了数据。`,
        }
      }
      return { ok: true, package: named.package, message: `已清空 ${named.package} 的数据（${device.serial}），下次启动是首次启动状态。` }
    } catch (error) {
      return { ok: false, message: `清空数据时出错：${oneLine(error?.message ?? error, 300)}。` }
    }
  }

  /**
   * Version and install metadata for one package.
   * @param {string} serial
   * @param {string} pkg
   */
  async function info(serial, pkg) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    const named = requirePackage(pkg)
    if (!named.ok) return named
    try {
      const installed = await adb.isInstalled(device.serial, named.package).catch(() => false)
      if (installed !== true) {
        return {
          ok: false,
          package: named.package,
          installed: false,
          message: `设备 ${device.serial} 上没有安装 ${named.package}。先用 android_install 装 APK，或用 android_app（action=list）确认包名。`,
        }
      }
      const detail = await adb.packageInfo(device.serial, named.package)
      if (detail.ok !== true) {
        return {
          ok: false,
          package: named.package,
          installed: true,
          message: `读取 ${named.package} 的信息失败：${oneLine(detail.error ?? 'dumpsys 没有返回内容', 240)}。稍后重试，或看 android_logcat。`,
        }
      }
      const running = await adb.currentFocus(device.serial).catch(() => '')
      // `dumpsys package` reports the split directory; `pm path` names the APK
      // that was actually installed, which is what an agent wants to copy or
      // diff against a local build.
      const pmPathResult = await adb.shell(device.serial, ['pm', 'path', named.package], {
        timeoutMs: 20_000,
        mustSucceed: false,
      }).catch(() => undefined)
      const apkFile = pmPathResult !== undefined && pmPathResult.ok === true ? parsePmPath(pmPathResult.stdout) : ''
      return {
        ok: true,
        package: named.package,
        installed: true,
        versionName: detail.versionName,
        versionCode: detail.versionCode,
        minSdk: detail.minSdk,
        targetSdk: detail.targetSdk,
        apkPath: detail.apkPath,
        apkFile,
        uid: detail.uid,
        firstInstallTime: detail.firstInstallTime,
        lastUpdateTime: detail.lastUpdateTime,
        installer: detail.installerPackageName,
        grantedPermissions: detail.grantedPermissions?.slice(0, 80) ?? [],
        foreground: focusMatches(running, named.package),
        message: `${named.package} ${detail.versionName}（versionCode ${detail.versionCode}）`
          + `${detail.minSdk > 0 ? `，minSdk ${detail.minSdk}` : ''}${detail.targetSdk > 0 ? `，targetSdk ${detail.targetSdk}` : ''}`
          + `${focusMatches(running, named.package) ? '，正在前台' : ''}。`,
      }
    } catch (error) {
      return { ok: false, message: `读取应用信息时出错：${oneLine(error?.message ?? error, 300)}。` }
    }
  }

  /**
   * List installed packages.
   * @param {string} serial
   * @param {{ thirdParty?: boolean, signal?: AbortSignal }} [listOptions]
   */
  async function list(serial, listOptions = {}) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    const thirdParty = listOptions.thirdParty !== false
    try {
      const result = await adb.listPackages(device.serial, { thirdParty, signal: listOptions.signal })
      if (result.ok !== true) {
        return {
          ok: false,
          message: `读取已安装应用列表失败：${oneLine(result.error ?? 'pm list packages 没有返回内容', 240)}。确认设备已解锁并在线（android_devices）。`,
        }
      }
      const rows = [...result.packages].sort((left, right) => left.package.localeCompare(right.package))
      const shown = rows.slice(0, MAX_LISTED_PACKAGES)
      return {
        ok: true,
        package: undefined,
        thirdParty,
        count: rows.length,
        truncated: rows.length > shown.length,
        packages: shown,
        message: `共 ${rows.length} 个${thirdParty ? '第三方' : ''}应用${rows.length > shown.length ? `，只列了前 ${shown.length} 个` : ''}（${device.serial}）。`,
      }
    } catch (error) {
      return { ok: false, message: `读取应用列表时出错：${oneLine(error?.message ?? error, 300)}。` }
    }
  }

  /**
   * The window that currently has focus.
   * @param {string} serial
   */
  async function current(serial) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    try {
      const focus = await adb.currentFocus(device.serial)
      const parsed = parseComponent(focus)
      if (focus === '' || parsed.package === '') {
        return {
          ok: true,
          component: '',
          package: undefined,
          activity: '',
          message: `读不到 ${device.serial} 的前台窗口。可能锁屏、正在重启，或当前没有任何应用窗口；解锁后再试。`,
        }
      }
      return {
        ok: true,
        component: parsed.component,
        package: parsed.package,
        activity: parsed.activity,
        message: `前台应用：${parsed.package}${parsed.activity === '' ? '' : `（${parsed.activity}）`}（${device.serial}）。`,
      }
    } catch (error) {
      return { ok: false, message: `读取前台应用时出错：${oneLine(error?.message ?? error, 300)}。` }
    }
  }

  /** Shared implementation of grant/revoke. */
  async function setPermissions(serial, pkg, permissions, granted, permissionOptions = {}) {
    const device = requireSerial(serial)
    if (!device.ok) return device
    const named = requirePackage(pkg)
    if (!named.ok) return named
    const list = normalizePermissions(permissions)
    if (list.length === 0) {
      return {
        ok: false,
        package: named.package,
        message: `${granted ? 'grant' : 'revoke'} 需要至少一个权限名，例如 CAMERA、android.permission.RECORD_AUDIO。`,
      }
    }
    const results = []
    for (const permission of list) {
      if (permissionOptions.signal?.aborted === true) {
        results.push({ permission, ok: false, message: '被取消' })
        break
      }
      const outcome = await adb.setPermission(device.serial, named.package, permission, granted)
        .catch(error => ({ ok: false, message: String(error?.message ?? error) }))
      results.push({ permission, ok: outcome.ok === true, message: oneLine(outcome.message, 200) })
    }
    const failed = results.filter(row => row.ok !== true)
    const action = granted ? '授予' : '撤销'
    const names = results.map(row => row.permission.replace(/^android\.permission\./, '')).join('、')
    if (failed.length > 0) {
      return {
        ok: false,
        package: named.package,
        results,
        message: `${action} ${named.package} 的权限只成功 ${results.length - failed.length}/${results.length}：${names}。`
          + `失败的：${failed.map(row => `${row.permission.replace(/^android\.permission\./, '')}（${row.message}）`).join('；')}。`
          + '运行时权限要在 manifest 里声明过才能授予；撤销 targetSdk 低的旧权限可能报错但不影响运行。',
      }
    }
    return {
      ok: true,
      package: named.package,
      results,
      message: `已${action} ${named.package} 的权限：${names}（${device.serial}）。`,
    }
  }

  /** Grant runtime permissions. */
  async function grant(serial, pkg, permissions, permissionOptions = {}) {
    return await setPermissions(serial, pkg, permissions, true, permissionOptions)
  }

  /** Revoke runtime permissions. */
  async function revoke(serial, pkg, permissions, permissionOptions = {}) {
    return await setPermissions(serial, pkg, permissions, false, permissionOptions)
  }

  return {
    install,
    uninstall,
    launch,
    stop,
    clear,
    info,
    list,
    current,
    grant,
    revoke,
    /** Read-only APK metadata; used by the build layer and by `install` itself. */
    apkInfo,
    /** Exposed so callers can tell whether package names will be accurate. */
    aapt2: resolveAapt2,
  }
}
