/**
 * WSL2 runtime manager for the Android workshop.
 *
 * The manager owns the Windows-side orchestration only: it talks to `wsl.exe`,
 * asks the Linux side where its SDK/emulator/AVDs are, starts an emulator, and
 * connects the host adb to the endpoint the user configured. It deliberately
 * does not install an Android SDK or import a distribution behind the user's
 * back; `exec` is the explicit tool the user or an agent can call.
 *
 * @module dsh-android-forge-wsl/wsl
 */

import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Defaults are conservative: no distro is guessed beyond the first WSL one. */
export const WSL_DEFAULTS = Object.freeze({
  distro: '',
  user: '',
  sdkPath: '$HOME/Android/Sdk',
  avd: '',
  adbHost: '127.0.0.1',
  adbPort: 5555,
  serial: '',
  autoConnect: true,
  bootTimeoutMs: 180_000,
  emulatorArgs: ['-no-snapshot-save', '-no-audio', '-gpu', 'swiftshader_indirect', '-no-boot-anim'],
  startWindowless: true,
  logPath: '$HOME/.dsh-android-forge/wsl-emulator.log',
})

/** Path of the per-user configuration document. */
export function defaultWslConfigPath(env = process.env) {
  const explicit = String(env.DSH_ANDROID_FORGE_WSL_CONFIG ?? '').trim()
  if (explicit !== '') return path.resolve(explicit)
  return path.join(homedir(), '.dsh', 'android-forge', 'wsl.json')
}

/** Normalize untrusted JSON/config into the documented shape. */
export function normalizeWslConfig(raw = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const text = (value, fallback) => typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  const integer = (value, fallback, min, max) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, Math.trunc(parsed)))
  }
  return {
    distro: text(source.distro, WSL_DEFAULTS.distro),
    user: text(source.user, WSL_DEFAULTS.user),
    sdkPath: text(source.sdkPath, WSL_DEFAULTS.sdkPath),
    avd: text(source.avd, WSL_DEFAULTS.avd),
    adbHost: text(source.adbHost, WSL_DEFAULTS.adbHost),
    adbPort: integer(source.adbPort, WSL_DEFAULTS.adbPort, 1, 65_535),
    serial: text(source.serial, WSL_DEFAULTS.serial),
    autoConnect: source.autoConnect === undefined ? WSL_DEFAULTS.autoConnect : source.autoConnect === true,
    bootTimeoutMs: integer(source.bootTimeoutMs, WSL_DEFAULTS.bootTimeoutMs, 10_000, 900_000),
    emulatorArgs: Array.isArray(source.emulatorArgs)
      ? source.emulatorArgs.filter(value => typeof value === 'string' && value !== '')
      : [...WSL_DEFAULTS.emulatorArgs],
    startWindowless: source.startWindowless === undefined ? WSL_DEFAULTS.startWindowless : source.startWindowless === true,
    logPath: text(source.logPath, WSL_DEFAULTS.logPath),
  }
}

/** Decode a WSL command output; Windows WSL often emits UTF-16LE. */
export function decodeWslOutput(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value ?? '', 'utf8')
  if (buffer.length === 0) return ''
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le')
  if (buffer.length >= 2 && buffer[1] === 0 && buffer[0] !== 0) return buffer.toString('utf16le')
  return buffer.toString('utf8')
}

/** Parse `wsl.exe -l -q` output into unique distribution names. */
export function parseDistroList(text) {
  return [...new Set(String(text ?? '')
    .split(/\r?\n/)
    .map(line => line.replace(/^\uFEFF/, '').trim())
    .filter(line => line !== '' && !/^windows subsystem for linux/i.test(line)))]
}

/** Parse the `key=value` probe emitted by the Linux side. */
export function parseWslProbe(stdout) {
  const values = {}
  const avds = []
  let inAvds = false
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF/, '').trim()
    if (line === 'avds=') { inAvds = true; continue }
    if (inAvds) {
      if (line === '') continue
      if (!line.includes('=')) avds.push(line)
      continue
    }
    const index = line.indexOf('=')
    if (index <= 0) continue
    values[line.slice(0, index)] = line.slice(index + 1).trim()
  }
  return {
    architecture: values.arch ?? '',
    kvm: values.kvm === 'yes' ? true : values.kvm === 'no' ? false : null,
    adb: values.adb ?? '',
    emulator: values.emulator ?? '',
    sdkPath: values.sdk ?? '',
    avds,
  }
}

/** Quote one value for a POSIX shell command. */
export function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
}

/**
 * Quote a path but allow the documented `$HOME/...` expansion.
 *
 * A plain single-quoted `$HOME/Android/Sdk` would be a literal directory named
 * `$HOME`, which is never what the user means. Keeping the variable outside the
 * quoted suffix expands it while the rest stays shell-safe.
 */
export function shellPath(value) {
  const text = String(value ?? '')
  const home = /^\$(HOME|USERPROFILE)(\/.*)?$/.exec(text)
  if (home !== null) return `"$${home[1]}"${shellQuote(home[2] ?? '')}`
  if (text.startsWith('~/')) return `"$HOME/"${shellQuote(text.slice(2))}`
  return shellQuote(text)
}

/** Build the shell command that starts the emulator in the background. */
export function buildEmulatorStartScript(config) {
  const settings = normalizeWslConfig(config)
  const sdk = settings.sdkPath
  const args = [
    'emulator',
    '-avd', shellQuote(settings.avd),
    ...(settings.startWindowless ? ['-no-window'] : []),
    ...settings.emulatorArgs.map(shellQuote),
  ].join(' ')
  return [
    'set -e',
    `mkdir -p "$(dirname ${shellPath(settings.logPath)})"`,
    `export ANDROID_SDK_ROOT=${shellPath(sdk)}`,
    `export ANDROID_HOME=${shellPath(sdk)}`,
    `export PATH=${shellPath(`${sdk}/emulator`)}:${shellPath(`${sdk}/platform-tools`)}:"$PATH"`,
    `nohup ${args} > ${shellPath(settings.logPath)} 2>&1 &`,
    'echo $!',
  ].join('; ')
}

/** Build the read-only probe script used by `status`. */
export function buildProbeScript(config = {}) {
  const settings = normalizeWslConfig(config)
  const sdk = settings.sdkPath
  return [
    'set -e',
    `export ANDROID_SDK_ROOT=${shellPath(sdk)}`,
    `export ANDROID_HOME=${shellPath(sdk)}`,
    `export PATH=${shellPath(`${sdk}/emulator`)}:${shellPath(`${sdk}/platform-tools`)}:"$PATH"`,
    'printf "arch=%s\\n" "$(uname -m)"',
    'printf "kvm=%s\\n" "$(test -e /dev/kvm && echo yes || echo no)"',
    'printf "adb=%s\\n" "$(command -v adb || true)"',
    'printf "emulator=%s\\n" "$(command -v emulator || true)"',
    `printf "sdk=%s\\n" ${shellPath(sdk)}`,
    'printf "avds=\\n"',
    'if command -v emulator >/dev/null 2>&1; then emulator -list-avds 2>/dev/null || true; fi',
  ].join('\n')
}

/** Run one WSL command and capture decoded output. */
function defaultExec(file, args, options = {}) {
  return new Promise(resolve => {
    const child = execFile(file, args, {
      windowsHide: true,
      encoding: 'buffer',
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      signal: options.signal,
    }, (error, stdout, stderr) => {
      const code = error === null || error === undefined ? 0 : (typeof error.code === 'number' ? error.code : 1)
      resolve({
        ok: error === null || error === undefined,
        code,
        stdout: decodeWslOutput(stdout),
        stderr: decodeWslOutput(stderr),
        timedOut: error?.killed === true,
      })
    })
    child?.on?.('error', () => { /* the callback still settles */ })
  })
}

/** Load the JSON config; a corrupt file is treated as defaults, not a crash. */
export async function loadWslConfig(filePath, logger) {
  try {
    const text = await readFile(filePath, 'utf8')
    return normalizeWslConfig(JSON.parse(text))
  } catch (error) {
    if (error?.code !== 'ENOENT') logger?.warn?.(`android-forge-wsl: cannot read ${filePath}: ${String(error?.message ?? error)}`)
    return normalizeWslConfig()
  }
}

/** Atomically write the JSON config. */
export async function saveWslConfig(filePath, config) {
  const directory = path.dirname(filePath)
  await mkdir(directory, { recursive: true })
  const temporary = `${filePath}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(normalizeWslConfig(config), null, 2)}\n`, 'utf8')
  await rename(temporary, filePath)
}

/**
 * The runtime service. `exec` is injectable so tests never touch WSL.
 *
 * @param {{ host?: any, logger?: any, configPath?: string, exec?: Function }} options
 */
export function createWslRuntime(options = {}) {
  const logger = options.logger ?? console
  const configPath = options.configPath ?? defaultWslConfigPath()
  const exec = typeof options.exec === 'function' ? options.exec : defaultExec
  let host = options.host
  let config = normalizeWslConfig()
  let loaded = false
  let disposed = false

  async function ensureConfig() {
    if (loaded) return config
    config = await loadWslConfig(configPath, logger)
    loaded = true
    return config
  }

  async function wsl(args, execOptions = {}) {
    const settings = await ensureConfig()
    const prefix = settings.distro === '' ? [] : ['-d', settings.distro]
    const user = settings.user === '' ? [] : ['-u', settings.user]
    return await exec('wsl.exe', [...prefix, ...user, ...args], execOptions)
  }

  async function bash(script, execOptions = {}) {
    return await wsl(['--', 'bash', '-lc', script], execOptions)
  }

  function adbAddress(settings) {
    return `${settings.adbHost}:${settings.adbPort}`
  }

  async function listDistros() {
    const result = await exec('wsl.exe', ['-l', '-q'], { timeoutMs: 20_000 })
    if (!result.ok) return { ok: false, distros: [], message: 'wsl.exe 不可用或这台机器还没有安装 WSL2' }
    return { ok: true, distros: parseDistroList(result.stdout) }
  }

  async function probe() {
    const settings = await ensureConfig()
    const result = await bash(buildProbeScript(settings), { timeoutMs: 45_000 })
    if (!result.ok) {
      return {
        ok: false,
        message: result.stderr || result.stdout || 'WSL 命令执行失败',
        probe: undefined,
      }
    }
    return { ok: true, probe: parseWslProbe(result.stdout), raw: result.stdout }
  }

  async function status() {
    const settings = await ensureConfig()
    if (process.platform !== 'win32') {
      return { ok: false, supported: false, message: 'WSL2 运行时只在 Windows 上可用。', config: settings }
    }
    const distros = await listDistros()
    if (!distros.ok) {
      return {
        ok: false,
        supported: true,
        wslInstalled: false,
        config: settings,
        message: `${distros.message}。先在管理员 PowerShell 运行 wsl --install，重启后再配置发行版。`,
      }
    }
    let effective = settings
    if (effective.distro === '' && distros.distros.length > 0) {
      effective = normalizeWslConfig({ ...settings, distro: distros.distros[0] })
    }
    if (distros.distros.length === 0) {
      return { ok: false, supported: true, wslInstalled: true, distros: [], config: effective, message: '没有安装 WSL 发行版；运行 wsl --install -d Ubuntu-24.04。' }
    }
    const probed = await probe()
    if (!probed.ok) {
      return { ok: false, supported: true, wslInstalled: true, distros: distros.distros, config: effective, message: probed.message }
    }
    const probeData = probed.probe
    let devices = []
    try {
      const listed = await host?.adb?.devices?.()
      devices = Array.isArray(listed?.rows) ? listed.rows : []
    } catch { /* adb is optional for status */ }
    return {
      ok: probeData.emulator !== '' && probeData.kvm !== false,
      supported: true,
      wslInstalled: true,
      distros: distros.distros,
      config: effective,
      probe: probeData,
      connectedDevices: devices,
      adbAddress: adbAddress(effective),
      message: probeData.kvm === false
        ? 'WSL 里没有 /dev/kvm；模拟器会极慢或失败。确认 Windows 虚拟化与 WSL2 嵌套虚拟化已开启。'
        : probeData.emulator === ''
          ? 'WSL 里找不到 emulator；在 WSL 里安装 Android SDK emulator 并设置 sdkPath。'
          : 'WSL 运行时可用。',
    }
  }

  async function configure(patch = {}) {
    const current = await ensureConfig()
    const next = normalizeWslConfig({ ...current, ...patch })
    await saveWslConfig(configPath, next)
    config = next
    return { ok: true, config: next, configPath, message: 'WSL 配置已保存。' }
  }

  async function start(startOptions = {}) {
    const settings = normalizeWslConfig({ ...(await ensureConfig()), ...(startOptions.config ?? {}) })
    if (settings.avd === '') {
      const probed = await probe()
      const avds = probed.probe?.avds ?? []
      if (avds.length === 0) return { ok: false, message: '没有配置 AVD，WSL 里也没有找到 AVD。先用 android_wsl action=exec 在 WSL 里创建 AVD，或设置 config.avd。' }
      settings.avd = avds[0]
    }
    const started = await bash(buildEmulatorStartScript(settings), { timeoutMs: 45_000, signal: startOptions.signal })
    if (!started.ok) return { ok: false, message: started.stderr || started.stdout || '启动 WSL 模拟器失败。', config: settings }
    const pid = String(started.stdout ?? '').trim().split(/\s+/).pop() ?? ''
    if (startOptions.connect !== false && settings.autoConnect) {
      await new Promise(resolve => setTimeout(resolve, 1500))
      const connected = await connect({ serial: settings.serial, address: adbAddress(settings), timeoutMs: settings.bootTimeoutMs, signal: startOptions.signal })
      return { ok: connected.ok, pid, config: settings, connect: connected, message: connected.ok ? `已在 WSL 启动 ${settings.avd}，并连接 ${adbAddress(settings)}。` : `已在 WSL 启动 ${settings.avd}（pid ${pid}），但主机 adb 还没连上：${connected.message}` }
    }
    return { ok: true, pid, config: settings, message: `已在 WSL 启动 ${settings.avd}（pid ${pid}）。` }
  }

  async function connect(connectOptions = {}) {
    const settings = normalizeWslConfig({ ...(await ensureConfig()), ...(connectOptions.config ?? {}) })
    const address = String(connectOptions.address ?? adbAddress(settings))
    if (host?.adb === undefined) return { ok: false, address, message: '主机的 adb 服务不可用。' }
    const connected = await host.adb.connect(address, { signal: connectOptions.signal })
    const timeoutMs = Number.isFinite(connectOptions.timeoutMs) ? connectOptions.timeoutMs : 15_000
    const deadline = Date.now() + Math.min(60_000, Math.max(1_000, timeoutMs))
    let serial = String(connectOptions.serial ?? settings.serial)
    let last = ''
    while (Date.now() < deadline) {
      const listed = await host.adb.devices().catch(error => ({ ok: false, error: String(error?.message ?? error) }))
      const rows = Array.isArray(listed?.rows) ? listed.rows : []
      const found = rows.find(row => String(row.serial) === address || String(row.serial).startsWith(`${address.split(':')[0]}:`))
      if (found !== undefined && found.state === 'device') {
        serial = String(found.serial)
        return { ok: true, address, serial, connected: connected?.ok === true, message: `主机 adb 已连接 ${address}。` }
      }
      last = rows.map(row => `${row.serial}:${row.state}`).join(', ')
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    return { ok: false, address, serial, connected: connected?.ok === true, message: `adb connect 已发出，但设备没有进入 device 状态${last === '' ? '' : `（当前：${last}）`}。WSL2 默认 NAT 下需要 mirrored networking，或设置正确的 adbHost/adbPort。` }
  }

  async function stop(stopOptions = {}) {
    const settings = normalizeWslConfig({ ...(await ensureConfig()), ...(stopOptions.config ?? {}) })
    const serial = String(stopOptions.serial ?? settings.serial ?? '')
    if (serial !== '' && host?.adb !== undefined) {
      const killed = await host.adb.run(['-s', serial, 'emu', 'kill'], { timeoutMs: 15_000, mustSucceed: false }).catch(error => ({ ok: false, stderr: String(error?.message ?? error) }))
      if (killed.ok) return { ok: true, serial, message: `已停止 ${serial}。` }
    }
    const result = await bash("pkill -f 'emulator.*-avd' || true", { timeoutMs: 20_000 })
    return { ok: result.ok, message: result.ok ? '已请求停止 WSL 里的模拟器进程。' : (result.stderr || result.stdout || '停止失败。') }
  }

  async function execCommand(command, execOptions = {}) {
    if (typeof command !== 'string' || command.trim() === '') return { ok: false, message: '需要 command。' }
    const result = await bash(command, { timeoutMs: execOptions.timeoutMs ?? 120_000, signal: execOptions.signal })
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        stdout: '',
        stderr: '',
        message: `WSL 命令执行失败（exit ${result.code}）。先用 android_wsl action=status 检查 WSL 发行版和 Linux 环境。`,
      }
    }
    return { ok: true, code: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '', message: '' }
  }

  async function logs(logOptions = {}) {
    const settings = await ensureConfig()
    const lines = Number.isFinite(logOptions.lines) ? Math.min(2000, Math.max(1, Math.trunc(logOptions.lines))) : 100
    const result = await bash(`tail -n ${lines} ${shellPath(settings.logPath)} 2>/dev/null || true`, { timeoutMs: 20_000 })
    return { ok: true, path: settings.logPath, lines: String(result.stdout ?? '').split(/\r?\n/) }
  }

  function dispose() {
    disposed = true
    host = undefined
  }

  return {
    get disposed() { return disposed },
    get configPath() { return configPath },
    ensureConfig,
    status,
    configure,
    start,
    stop,
    connect,
    exec: execCommand,
    logs,
    probe,
    dispose,
  }
}


