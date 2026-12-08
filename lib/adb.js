/**
 * Everything that talks to `adb`.
 *
 * This module is deliberately the only place that knows adb's argv shapes and
 * output formats. The device manager, the app/input/screen tools, and the
 * browser routes all call these helpers so a device action has exactly one
 * implementation no matter which caller triggered it.
 *
 * adb is a Windows console program with three annoyances encoded here:
 * `exec-out` returns raw bytes (screenshots), `devices -l` prints a
 * fixed-width table that needs careful tokenising, and a server that just
 * restarted writes daemon banners to stderr that must not look like failures.
 *
 * @module dsh-android-forge/lib/adb
 */

import { isCompletePng, isPngBuffer, pngSize, sleep } from './util.js'
import { ProcessError, runProcess } from './process.js'

/** Device states adb reports in `devices`. */
export const ADB_STATES = new Set([
  'device', 'offline', 'unauthorized', 'authorizing', 'connecting', 'recovery', 'sideload', 'bootloader', 'no',
])

/** adb's default deadline for a plumbing call. */
const EXEC_TIMEOUT_MS = 30_000

/** Listing packages on a real device can take a while. */
const PACKAGE_TIMEOUT_MS = 90_000

/** Installing a large APK is the slowest ordinary adb call. */
const INSTALL_TIMEOUT_MS = 300_000

/** A screenshot must arrive reasonably fast or the device is wedged. */
const CAPTURE_TIMEOUT_MS = 60_000

/**
 * Parse the table printed by `adb devices -l`.
 * @param {string} text
 */
export function parseDeviceLines(text) {
  const rows = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || /^List of devices attached/i.test(line) || line.startsWith('*')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const [serial, state, ...rest] = parts
    if (!ADB_STATES.has(state)) continue
    /** @type {Record<string, string>} */
    const fields = {}
    for (const token of rest) {
      const index = token.indexOf(':')
      if (index <= 0) continue
      fields[token.slice(0, index)] = token.slice(index + 1)
    }
    rows.push({
      serial,
      state,
      product: fields.product ?? '',
      model: fields.model ?? '',
      device: fields.device ?? '',
      transportId: fields.transport_id ?? '',
      usb: fields.usb ?? '',
    })
  }
  return rows
}

/** Parse the `key: value` output of `getprop`. */
export function parseGetProp(text) {
  /** @type {Record<string, string>} */
  const props = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\[([^\]]+)\]:\s*\[(.*)\]\s*$/.exec(line.trim())
    if (match !== null) props[match[1]] = match[2]
  }
  return props
}

/**
 * Current display size from `dumpsys window displays`.
 *
 * `wm size` reports the display's *natural* size; when a device is rotated
 * (MuMu's landscape framebuffer is 2400x1080 while `wm size` says 1080x2400)
 * touch coordinates live in the rotated space, and so does `screencap`. The
 * `cur=` field is the only cheap source that agrees with both.
 *
 * @param {string} text
 * @returns {{ width: number, height: number, value: string } | undefined}
 */
export function parseWindowDisplaySize(text) {
  const source = String(text ?? '')
  // The first `cur=` belongs to mDisplayId=0 on every layout seen so far.
  const match = /cur=(\d{3,5})x(\d{3,5})/i.exec(source)
  if (match === null) return undefined
  return { width: Number(match[1]), height: Number(match[2]), value: `${match[1]}x${match[2]}` }
}

/**
 * Parse `wm size` / `wm density` output into the effective value.
 * @param {string} text
 * @param {'size' | 'density'} kind
 */
export function parseWmOutput(text, kind) {
  const source = String(text ?? '')
  const override = kind === 'size'
    ? /Override size:\s*(\d+)\s*x\s*(\d+)/i.exec(source)
    : /Override density:\s*(\d+)/i.exec(source)
  if (override !== null) {
    return kind === 'size'
      ? { value: `${override[1]}x${override[2]}`, width: Number(override[1]), height: Number(override[2]), overridden: true }
      : { value: Number(override[1]), overridden: true }
  }
  const physical = kind === 'size'
    ? /Physical size:\s*(\d+)\s*x\s*(\d+)/i.exec(source)
    : /Physical density:\s*(\d+)/i.exec(source)
  if (physical === null) return kind === 'size' ? { value: '', overridden: false } : { value: 0, overridden: false }
  return kind === 'size'
    ? { value: `${physical[1]}x${physical[2]}`, width: Number(physical[1]), height: Number(physical[2]), overridden: false }
    : { value: Number(physical[1]), overridden: false }
}

/** Extract the XML body of a uiautomator dump from surrounding chatter. */
export function extractDumpXml(text) {
  const source = String(text ?? '')
  const start = source.indexOf('<?xml')
  const alt = start === -1 ? source.indexOf('<hierarchy') : start
  if (alt === -1) return ''
  const endMarker = '</hierarchy>'
  const end = source.lastIndexOf(endMarker)
  if (end === -1) return source.slice(alt)
  return source.slice(alt, end + endMarker.length)
}

/**
 * Create the adb facade.
 *
 * @param {{
 *   adbPath: () => string,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} options
 */
export function createAdb(options) {
  const logger = options.logger ?? {}

  /** Current adb executable, or an empty string when the SDK is missing. */
  function executable() {
    try {
      return options.adbPath() ?? ''
    } catch {
      return ''
    }
  }

  /** True when adb can be found. */
  function available() {
    return executable() !== ''
  }

  /**
   * @param {readonly string[]} args
   * @param {{
   *   serial?: string,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   *   mustSucceed?: boolean,
   *   input?: string,
   *   errorMessage?: string,
   *   maxOutputChars?: number,
   *   onStdoutBuffer?: (chunk: Buffer) => void,
   *   raw?: boolean,
   * }} [runOptions]
   */
  async function run(args, runOptions = {}) {
    const exe = executable()
    if (exe === '') {
      throw new ProcessError('没有找到 adb：请先在「安卓工坊 → 设置」里指定 Android SDK 或 adb 路径。', {
        code: 'adb/missing',
      })
    }
    const argv = []
    // An explicit `-s`/`--serial` inside the argument list wins; prepending
    // another one would silently change which device the command talks to.
    const hasSerialInArgs = args.some(argument => argument === '-s' || argument === '--serial')
    if (!hasSerialInArgs && runOptions.serial !== undefined && runOptions.serial !== '') argv.push('-s', runOptions.serial)
    argv.push(...args)
    return await runProcess(exe, argv, {
      timeoutMs: runOptions.timeoutMs ?? EXEC_TIMEOUT_MS,
      signal: runOptions.signal,
      mustSucceed: runOptions.mustSucceed === true,
      input: runOptions.input,
      maxOutputChars: runOptions.maxOutputChars,
      errorMessage: runOptions.errorMessage,
      onStdoutBuffer: runOptions.onStdoutBuffer,
      raw: runOptions.raw,
    })
  }

  /** Run adb and require a zero exit code. */
  async function must(args, runOptions = {}) {
    return await run(args, { ...runOptions, mustSucceed: true })
  }

  /** `adb version`. */
  async function version() {
    if (!available()) return { available: false, path: '', version: '' }
    const result = await run(['version'], { timeoutMs: 15_000, mustSucceed: false })
    const match = /Android Debug Bridge version\s+([^\s]+)/i.exec(result.stdout)
    return { available: result.ok, path: executable(), version: match?.[1] ?? '' }
  }

  /** Make sure the adb server is up; kills a stale one once before giving up. */
  async function ensureServer() {
    const first = await run(['start-server'], { timeoutMs: 30_000, mustSucceed: false })
    if (first.ok) return { ok: true, restarted: false, output: first.stdout }
    await run(['kill-server'], { timeoutMs: 20_000, mustSucceed: false })
    const second = await run(['start-server'], { timeoutMs: 30_000, mustSucceed: false })
    return { ok: second.ok, restarted: true, output: `${first.stderr}\n${second.stderr}`.trim() }
  }

  /** Parsed `adb devices -l`. */
  async function devices(runOptions = {}) {
    const result = await run(['devices', '-l'], { timeoutMs: 20_000, mustSucceed: false, ...runOptions })
    return { ok: result.ok, rows: parseDeviceLines(result.stdout), error: result.ok ? '' : result.stderr || result.stdout }
  }

  /** `adb connect host:port`. */
  async function connect(address, runOptions = {}) {
    const target = String(address ?? '').trim()
    if (target === '') throw new ProcessError('需要给出 adb 地址，例如 127.0.0.1:16384。', { code: 'adb/target' })
    const result = await run(['connect', target], { timeoutMs: 20_000, mustSucceed: false, ...runOptions })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    const ok = /connected to|already connected/i.test(text) && !/failed|cannot|unable|refused/i.test(text)
    return { ok, address: target, message: text }
  }

  /** `adb disconnect host:port` (or every device when the address is empty). */
  async function disconnect(address, runOptions = {}) {
    const target = String(address ?? '').trim()
    const result = await run(target === '' ? ['disconnect'] : ['disconnect', target], {
      timeoutMs: 15_000,
      mustSucceed: false,
      ...runOptions,
    })
    return { ok: result.ok, address: target, message: `${result.stdout}\n${result.stderr}`.trim() }
  }

  /** Run a device shell command; `command` may be one string or an argv array. */
  async function shell(serial, command, runOptions = {}) {
    const argv = Array.isArray(command) ? command.map(String) : [String(command ?? '')]
    return await run(['shell', ...argv], { serial, timeoutMs: runOptions.timeoutMs ?? EXEC_TIMEOUT_MS, ...runOptions })
  }

  /** Read one prop, or a map of props when an array is given. */
  async function getProps(serial, keys, runOptions = {}) {
    const list = Array.isArray(keys) ? keys : [keys]
    const result = await shell(serial, ['getprop'], { timeoutMs: 20_000, ...runOptions })
    if (!result.ok) return {}
    const props = parseGetProp(result.stdout)
    /** @type {Record<string, string>} */
    const picked = {}
    for (const key of list) if (typeof key === 'string') picked[key] = props[key] ?? ''
    return picked
  }

  /** The useful subset of device properties, plus screen geometry. */
  async function deviceInfo(serial, runOptions = {}) {
    const keys = [
      'ro.product.model',
      'ro.product.manufacturer',
      'ro.product.brand',
      'ro.product.name',
      'ro.product.device',
      'ro.build.version.release',
      'ro.build.version.sdk',
      'ro.build.version.codename',
      'ro.product.cpu.abi',
      'ro.product.cpu.abilist',
      'ro.serialno',
      'ro.build.characteristics',
      'ro.kernel.qemu',
      'ro.build.type',
      'ro.build.version.incremental',
      'ro.build.flavor',
    ]
    const [props, sizeResult, densityResult, bootResult, displaysResult] = await Promise.all([
      getProps(serial, keys, runOptions).catch(() => ({})),
      shell(serial, ['wm', 'size'], { timeoutMs: 15_000, ...runOptions }).catch(() => undefined),
      shell(serial, ['wm', 'density'], { timeoutMs: 15_000, ...runOptions }).catch(() => undefined),
      shell(serial, ['getprop', 'sys.boot_completed'], { timeoutMs: 15_000, ...runOptions }).catch(() => undefined),
      shell(serial, ['dumpsys', 'window', 'displays'], { timeoutMs: 20_000, ...runOptions }).catch(() => undefined),
    ])
    const size = sizeResult !== undefined && sizeResult.ok ? parseWmOutput(sizeResult.stdout, 'size') : undefined
    const density = densityResult !== undefined && densityResult.ok ? parseWmOutput(densityResult.stdout, 'density') : undefined
    // Touch and capture agree with the rotated display, not with `wm size`.
    const current = displaysResult !== undefined && displaysResult.ok ? parseWindowDisplaySize(displaysResult.stdout) : undefined
    const characteristics = String(props['ro.build.characteristics'] ?? '')
    const isEmulator = props['ro.kernel.qemu'] === '1'
      || /emulator|goldfish|ranchu/i.test(String(props['ro.product.name'] ?? ''))
      || /sdk|emulator/i.test(String(props['ro.product.model'] ?? ''))
    return {
      model: props['ro.product.model'] ?? '',
      manufacturer: props['ro.product.manufacturer'] ?? '',
      brand: props['ro.product.brand'] ?? '',
      product: props['ro.product.name'] ?? '',
      device: props['ro.product.device'] ?? '',
      androidVersion: props['ro.build.version.release'] ?? '',
      sdkInt: Number(props['ro.build.version.sdk'] ?? 0) || 0,
      codename: props['ro.build.version.codename'] ?? '',
      abi: props['ro.product.cpu.abi'] ?? '',
      abiList: String(props['ro.product.cpu.abilist'] ?? '').split(',').filter(part => part !== ''),
      serialNo: props['ro.serialno'] ?? '',
      buildType: props['ro.build.type'] ?? '',
      buildFlavor: props['ro.build.flavor'] ?? '',
      incremental: props['ro.build.version.incremental'] ?? '',
      characteristics,
      isEmulator,
      isTablet: characteristics.includes('tablet'),
      bootCompleted: String(bootResult?.stdout ?? '').trim() === '1',
      // Rotated/current size first: it is what taps and screenshots use.
      resolution: current?.value ?? size?.value ?? '',
      width: current?.width ?? size?.width,
      height: current?.height ?? size?.height,
      naturalResolution: size?.value ?? '',
      density: typeof density?.value === 'number' ? density.value : 0,
    }
  }

  /** Poll until `sys.boot_completed` is 1. */
  async function waitForBoot(serial, waitOptions = {}) {
    const timeoutMs = Number.isFinite(waitOptions.timeoutMs) ? waitOptions.timeoutMs : 180_000
    const pollMs = Number.isFinite(waitOptions.pollMs) ? Math.max(250, waitOptions.pollMs) : 1_000
    const startedAt = Date.now()
    /** @type {string[]} */
    const trail = []
    while (Date.now() - startedAt < timeoutMs) {
      if (waitOptions.signal?.aborted === true) return { ok: false, cancelled: true, waitedMs: Date.now() - startedAt, trail }
      const result = await shell(serial, ['getprop', 'sys.boot_completed'], { timeoutMs: 10_000 }).catch(() => undefined)
      const value = String(result?.stdout ?? '').trim()
      if (value === '1') return { ok: true, waitedMs: Date.now() - startedAt, trail }
      if (value !== '' && trail[trail.length - 1] !== value) trail.push(value)
      waitOptions.onProgress?.(Date.now() - startedAt)
      if ((await sleep(pollMs, waitOptions.signal)) === false) {
        return { ok: false, cancelled: true, waitedMs: Date.now() - startedAt, trail }
      }
    }
    return { ok: false, timedOut: true, waitedMs: Date.now() - startedAt, trail }
  }

  /** Install an APK. */
  async function installApk(apk, installOptions = {}) {
    const argv = ['install']
    if (installOptions.reinstall !== false) argv.push('-r')
    if (installOptions.grant === true) argv.push('-g')
    if (installOptions.downgrade === true) argv.push('-d')
    if (installOptions.testOnly === true) argv.push('-t')
    if (typeof installOptions.extraArgs === 'string' && installOptions.extraArgs.trim() !== '') {
      argv.push(...installOptions.extraArgs.trim().split(/\s+/))
    }
    argv.push(apk)
    const result = await run(argv, {
      serial: installOptions.serial,
      timeoutMs: installOptions.timeoutMs ?? INSTALL_TIMEOUT_MS,
      signal: installOptions.signal,
      mustSucceed: false,
    })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    return {
      ok: result.ok && /Success/i.test(text) && !/Failure/i.test(text),
      message: text,
      apk,
    }
  }

  /** Uninstall a package. */
  async function uninstallApk(pkg, uninstallOptions = {}) {
    const argv = ['uninstall']
    if (uninstallOptions.keepData === true) argv.push('-k')
    argv.push(pkg)
    const result = await run(argv, {
      serial: uninstallOptions.serial,
      timeoutMs: 120_000,
      signal: uninstallOptions.signal,
      mustSucceed: false,
    })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    return { ok: /Success/i.test(text), message: text }
  }

  /** Whether a package is installed. */
  async function isInstalled(serial, pkg, runOptions = {}) {
    const result = await shell(serial, ['pm', 'path', pkg], { timeoutMs: 20_000, mustSucceed: false, ...runOptions })
    return result.ok && /package:/.test(result.stdout)
  }

  /** Third-party packages by default; `all` includes system apps. */
  async function listPackages(serial, listOptions = {}) {
    const argv = ['pm', 'list', 'packages']
    if (listOptions.thirdParty !== false) argv.push('-3')
    argv.push('-f')
    const result = await shell(serial, argv, { timeoutMs: PACKAGE_TIMEOUT_MS, mustSucceed: false })
    if (!result.ok) return { ok: false, packages: [], error: result.stderr || result.stdout }
    const packages = []
    for (const raw of result.stdout.split(/\r?\n/)) {
      const match = /^package:(\S+)=(\S+)$/.exec(raw.trim())
      if (match !== null) packages.push({ apkPath: match[1], package: match[2] })
    }
    return { ok: true, packages, error: '' }
  }

  /** Version and install metadata for one package. */
  async function packageInfo(serial, pkg, runOptions = {}) {
    const result = await shell(serial, ['dumpsys', 'package', pkg], {
      timeoutMs: 60_000,
      mustSucceed: false,
      maxOutputChars: 400_000,
      ...runOptions,
    })
    if (!result.ok) return { ok: false, error: result.stderr || result.stdout }
    const text = result.stdout
    const pick = pattern => pattern.exec(text)?.[1] ?? ''
    const info = {
      ok: true,
      package: pkg,
      versionName: pick(/versionName=(\S+)/),
      versionCode: Number(pick(/versionCode=(\d+)/)) || 0,
      minSdk: Number(pick(/minSdk=(\d+)/)) || 0,
      targetSdk: Number(pick(/targetSdk=(\d+)/)) || 0,
      firstInstallTime: pick(/firstInstallTime=(.+)/),
      lastUpdateTime: pick(/lastUpdateTime=(.+)/),
      installerPackageName: pick(/installerPackageName=(\S+)/),
      apkPath: pick(/codePath=(\S+)/),
      uid: pick(/userId=(\d+)/),
      grantedPermissions: [...text.matchAll(/^\s+(android\.permission\.[A-Z_0-9]+): granted=true/gm)].map(match => match[1]),
    }
    return info
  }

  /** Resolve the launcher activity of a package. */
  async function resolveLauncherActivity(serial, pkg, runOptions = {}) {
    const result = await shell(serial, ['cmd', 'package', 'resolve-activity', '--brief', '-c', 'android.intent.category.LAUNCHER', pkg], {
      timeoutMs: 30_000,
      mustSucceed: false,
      ...runOptions,
    })
    if (!result.ok) return ''
    for (const line of result.stdout.split(/\r?\n/)) {
      const candidate = line.trim()
      if (/^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/.test(candidate)) return candidate
    }
    return ''
  }

  /** Start an activity (or the launcher activity when `activity` is omitted). */
  async function startApp(serial, pkg, startOptions = {}) {
    let component = typeof startOptions.activity === 'string' ? startOptions.activity.trim() : ''
    if (component !== '' && !component.includes('/')) component = `${pkg}/${component}`
    let resolved = component !== '' ? component : await resolveLauncherActivity(serial, pkg, startOptions)
    if (resolved === '') {
      resolved = `${pkg}/${pkg}.MainActivity`
    }
    const argv = ['am', 'start', '-W']
    if (startOptions.stopFirst === true) argv.push('-S')
    if (startOptions.wait === true) argv.push('-W')
    argv.push('-n', resolved)
    const result = await shell(serial, argv, { timeoutMs: 90_000, mustSucceed: false, ...startOptions })
    const text = `${result.stdout}\n${result.stderr}`
    return {
      ok: result.ok && !/Error|Exception|Unable to find/i.test(text),
      component: resolved,
      message: text.trim(),
    }
  }

  /** Force-stop a package. */
  async function forceStop(serial, pkg, runOptions = {}) {
    const result = await shell(serial, ['am', 'force-stop', pkg], { timeoutMs: 30_000, mustSucceed: false, ...runOptions })
    return { ok: result.ok, message: `${result.stdout}\n${result.stderr}`.trim() }
  }

  /** Clear a package's data. */
  async function clearData(serial, pkg, runOptions = {}) {
    const result = await shell(serial, ['pm', 'clear', pkg], { timeoutMs: 60_000, mustSucceed: false, ...runOptions })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    return { ok: /Success/i.test(text), message: text }
  }

  /** Grant or revoke one runtime permission. */
  async function setPermission(serial, pkg, permission, granted, runOptions = {}) {
    const action = granted === true ? 'grant' : 'revoke'
    const result = await shell(serial, ['pm', action, pkg, permission], { timeoutMs: 30_000, mustSucceed: false, ...runOptions })
    return { ok: result.ok && !/Error|Exception|Unknown/i.test(result.stdout + result.stderr), message: `${result.stdout}\n${result.stderr}`.trim() }
  }

  /** The window that currently has focus, e.g. `com.app/.MainActivity`. */
  async function currentFocus(serial, runOptions = {}) {
    const result = await shell(serial, ['dumpsys', 'window'], {
      timeoutMs: 30_000,
      mustSucceed: false,
      maxOutputChars: 300_000,
      ...runOptions,
    })
    if (!result.ok) return ''
    const match = /mCurrentFocus=Window\{[^}]*\s(\S+)\}/.exec(result.stdout) ?? /mCurrentFocus=(\S+)/.exec(result.stdout)
    if (match !== null) return match[1]
    const focusedApp = /mFocusedApp=.*?\s(\S+\/\S+)\s/.exec(result.stdout)
    return focusedApp?.[1] ?? ''
  }

  /**
   * Capture the screen as a PNG buffer.
   *
   * `exec-out` streams the bytes directly; a few device images still garble it,
   * so a file-based fallback writes the frame on the device and pulls it.
   */
  async function screencap(serial, captureOptions = {}) {
    /** @type {Buffer[]} */
    const chunks = []
    const streaming = await run(['exec-out', 'screencap', '-p'], {
      serial,
      timeoutMs: captureOptions.timeoutMs ?? CAPTURE_TIMEOUT_MS,
      signal: captureOptions.signal,
      mustSucceed: false,
      maxOutputChars: 64,
      onStdoutBuffer: chunk => chunks.push(chunk),
    })
    const direct = Buffer.concat(chunks)
    if (streaming.ok && isPngBuffer(direct) && isCompletePng(direct)) {
      return { ok: true, buffer: direct, size: pngSize(direct), via: 'exec-out' }
    }
    if (captureOptions.signal?.aborted === true) {
      return { ok: false, cancelled: true, buffer: Buffer.alloc(0), size: undefined, via: 'exec-out', error: '操作已取消。' }
    }
    // The file/base64 fallback is two extra round-trips; check the caller's
    // signal between them so a cancel does not spend them for nothing.
    const remotePath = '/data/local/tmp/forge-shot.png'
    const shot = await shell(serial, ['screencap', '-p', remotePath], {
      timeoutMs: 45_000,
      mustSucceed: false,
      signal: captureOptions.signal,
    })
    if (!shot.ok) {
      return { ok: false, buffer: Buffer.alloc(0), size: undefined, via: 'exec-out', error: `${streaming.stderr}\n${shot.stderr}`.trim() }
    }
    if (captureOptions.signal?.aborted === true) {
      await shell(serial, ['rm', '-f', remotePath], { timeoutMs: 15_000, mustSucceed: false })
      return { ok: false, cancelled: true, buffer: Buffer.alloc(0), size: undefined, via: 'file', error: '操作已取消。' }
    }
    const base64 = await shell(serial, ['base64', remotePath], {
      timeoutMs: 60_000,
      mustSucceed: false,
      maxOutputChars: 12_000_000,
      raw: true,
      signal: captureOptions.signal,
    })
    await shell(serial, ['rm', '-f', remotePath], { timeoutMs: 15_000, mustSucceed: false })
    if (base64.ok) {
      const buffer = Buffer.from(base64.stdout.replace(/\s+/g, ''), 'base64')
      if (isPngBuffer(buffer)) return { ok: true, buffer, size: pngSize(buffer), via: 'base64' }
    }
    return { ok: false, buffer: Buffer.alloc(0), size: undefined, via: 'file', error: '无法从设备取回截图。' }
  }

  /**
   * Dump the current view hierarchy as XML.
   *
   * `uiautomator dump /dev/tty` avoids touching device storage but some builds
   * only write files; the fallback dumps to a temp path and reads it back.
   */
  async function uiDump(serial, dumpOptions = {}) {
    const direct = await run(['exec-out', 'uiautomator', 'dump', '/dev/tty'], {
      serial,
      timeoutMs: dumpOptions.timeoutMs ?? 60_000,
      signal: dumpOptions.signal,
      mustSucceed: false,
      maxOutputChars: 4_000_000,
    })
    if (direct.ok) {
      const xml = extractDumpXml(direct.stdout)
      if (xml !== '') return { ok: true, xml, via: 'tty' }
    }
    const remotePath = '/data/local/tmp/forge-ui.xml'
    const dump = await shell(serial, ['uiautomator', 'dump', remotePath], {
      timeoutMs: dumpOptions.timeoutMs ?? 60_000,
      signal: dumpOptions.signal,
      mustSucceed: false,
    })
    if (!dump.ok) return { ok: false, xml: '', via: 'file', error: `${direct.stderr}\n${dump.stderr}`.trim() }
    const cat = await shell(serial, ['cat', remotePath], {
      timeoutMs: 30_000,
      mustSucceed: false,
      maxOutputChars: 4_000_000,
      raw: true,
    })
    await shell(serial, ['rm', '-f', remotePath], { timeoutMs: 15_000, mustSucceed: false })
    const xml = extractDumpXml(cat.stdout)
    return xml === '' ? { ok: false, xml: '', via: 'file', error: 'uiautomator 没有输出界面结构。' } : { ok: true, xml, via: 'file' }
  }

  /** Read logcat (dump mode by default). */
  async function logcat(serial, logOptions = {}) {
    const argv = ['logcat', '-d']
    if (logOptions.clear === true) argv.splice(1, 0, '-c')
    if (typeof logOptions.buffer === 'string' && logOptions.buffer !== '') argv.push('-b', logOptions.buffer)
    if (Number.isFinite(logOptions.lines) && logOptions.lines > 0) argv.push('-t', String(Math.floor(logOptions.lines)))
    if (typeof logOptions.priority === 'string' && logOptions.priority !== '') argv.push(`*:${logOptions.priority}`)
    const result = await run(argv, {
      serial,
      timeoutMs: logOptions.timeoutMs ?? 45_000,
      signal: logOptions.signal,
      mustSucceed: false,
      maxOutputChars: logOptions.maxOutputChars ?? 1_200_000,
    })
    let text = result.stdout
    if (typeof logOptions.package === 'string' && logOptions.package !== '') {
      const pid = await shell(serial, ['pidof', logOptions.package], { timeoutMs: 15_000, mustSucceed: false })
      const pids = new Set(String(pid.stdout ?? '').trim().split(/\s+/).filter(part => /^\d+$/.test(part)))
      if (pids.size > 0) {
        text = text.split(/\r?\n/).filter(line => {
          const match = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+\d+\s+(\d+)\s+/.exec(line)
          return match === null || pids.has(match[1])
        }).join('\n')
      }
    }
    if (typeof logOptions.tag === 'string' && logOptions.tag !== '') {
      text = text.split(/\r?\n/).filter(line => line.includes(logOptions.tag)).join('\n')
    }
    return { ok: result.ok, text: text.trim(), error: result.ok ? '' : result.stderr }
  }

  /** `input tap`. */
  async function tap(serial, x, y, runOptions = {}) {
    return await shell(serial, ['input', 'tap', String(Math.round(x)), String(Math.round(y))], {
      timeoutMs: 20_000,
      mustSucceed: false,
      ...runOptions,
    })
  }

  /** `input swipe`; a long press is a swipe from and to the same point. */
  async function swipe(serial, x1, y1, x2, y2, durationMs = 300, runOptions = {}) {
    return await shell(serial, [
      'input', 'swipe',
      String(Math.round(x1)), String(Math.round(y1)),
      String(Math.round(x2)), String(Math.round(y2)),
      String(Math.max(1, Math.round(durationMs))),
    ], { timeoutMs: 30_000, mustSucceed: false, ...runOptions })
  }

  /** `input keyevent`. */
  async function keyEvent(serial, key, runOptions = {}) {
    return await shell(serial, ['input', 'keyevent', String(key)], { timeoutMs: 20_000, mustSucceed: false, ...runOptions })
  }

  /**
   * Type text. adb's `input text` only accepts ASCII and treats spaces
   * specially, so each space becomes `%s` and unsupported characters are
   * reported instead of silently dropped.
   */
  async function inputText(serial, text, runOptions = {}) {
    const raw = String(text ?? '')
    const ascii = raw.replace(/[^\x20-\x7E]/g, '')
    const dropped = raw.length - ascii.length
    const escaped = ascii.replace(/\s/g, '%s').replace(/[%&|<>^()"']/g, char => char === '%' ? '%s' : char)
    if (escaped === '') return { ok: false, dropped, message: '文本里没有可输入的 ASCII 字符（adb input 的限制）。' }
    const result = await shell(serial, ['input', 'text', escaped], { timeoutMs: 30_000, mustSucceed: false, ...runOptions })
    return { ok: result.ok, dropped, message: `${result.stdout}\n${result.stderr}`.trim() }
  }

  /** Kill the emulator behind a serial via the device console. */
  async function emuKill(serial, runOptions = {}) {
    return await run(['-s', serial, 'emu', 'kill'], { timeoutMs: 20_000, mustSucceed: false, ...runOptions })
  }

  /** Add or remove a port forward. */
  async function forward(serial, local, remote, runOptions = {}) {
    const argv = local === undefined ? ['forward', '--list'] : ['forward', `tcp:${local}`, `tcp:${remote}`]
    return await run(argv, { serial, timeoutMs: 20_000, mustSucceed: false, ...runOptions })
  }

  /** Generic polling helper used by callers waiting for a shell condition. */
  async function waitUntil(check, waitOptions = {}) {
    const timeoutMs = Number.isFinite(waitOptions.timeoutMs) ? waitOptions.timeoutMs : 30_000
    const intervalMs = Number.isFinite(waitOptions.intervalMs) ? waitOptions.intervalMs : 500
    const startedAt = Date.now()
    for (;;) {
      if (waitOptions.signal?.aborted === true) return { ok: false, cancelled: true, waitedMs: Date.now() - startedAt }
      const value = await check()
      if (value) return { ok: true, value, waitedMs: Date.now() - startedAt }
      if (Date.now() - startedAt + intervalMs > timeoutMs) return { ok: false, timedOut: true, waitedMs: Date.now() - startedAt }
      if ((await sleep(intervalMs, waitOptions.signal)) === false) {
        return { ok: false, cancelled: true, waitedMs: Date.now() - startedAt }
      }
    }
  }

  logger.debug?.(`adb: facade created (executable: ${executable() || 'not found'})`)

  return {
    executable,
    available,
    run,
    must,
    version,
    ensureServer,
    devices,
    connect,
    disconnect,
    shell,
    getProps,
    deviceInfo,
    waitForBoot,
    installApk,
    uninstallApk,
    isInstalled,
    listPackages,
    packageInfo,
    resolveLauncherActivity,
    startApp,
    forceStop,
    clearData,
    setPermission,
    currentFocus,
    screencap,
    uiDump,
    logcat,
    tap,
    swipe,
    keyEvent,
    inputText,
    emuKill,
    forward,
    waitUntil,
  }
}
