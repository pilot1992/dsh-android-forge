/**
 * Starting and stopping Google's emulator, and remembering what is running.
 *
 * The emulator is a long-lived detached process, which makes it the only part
 * of this plugin whose lifetime is not bounded by a tool call. Two things
 * follow from that and shape this module:
 *
 * - **The process must be found again.** The browser page, a second tool call,
 *   and even a plugin reload have to agree on what is running. A JSON file
 *   (`<DSH_HOME>/android-forge/emulators.json`) is the durable answer; every
 *   read reconciles it with the live pids and with `adb devices`, so a killed
 *   emulator never shows up as running.
 * - **It must not be confused with someone else's emulator.** MuMu on this
 *   machine occupies the adb serial `emulator-5554` while serving it from
 *   local port 16384, so a serial is not a safe identity. Only an entry this
 *   module wrote may be stopped, and only at a port this module allocated.
 *
 * Boot detection is deliberately two-stage: `adb devices` first (so a missing
 * serial is not mistaken for a dead device), then `sys.boot_completed`, because
 * a serial shows up as `offline` for a long time while Android starts and a
 * shell call against it fails with a misleading error.
 *
 * @module dsh-android-forge/lib/emulator
 */

import { existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { isProcessAlive, killTree, startDetached } from 'dsh-android-forge/lib/process.js'
import { clampInt, formatBytes, formatDuration, oneLine, sleep, stripAnsi } from 'dsh-android-forge/lib/util.js'

/** First console port the emulator uses on a standard install. */
export const MIN_CONSOLE_PORT = 5554

/** Last console port the plugin will use (settings.js caps the start here too). */
export const MAX_CONSOLE_PORT = 5680

/** A boot that has produced no adb serial in this long is not "still starting". */
const BOOT_GRACE_MS = 120_000

/** How often a boot wait re-checks adb. */
const DEFAULT_POLL_MS = 2_000

/** Waiting for `emu kill` to actually take the process down. */
const STOP_WAIT_MS = 20_000

/** Waiting for an untracked emulator's serial to leave adb after `emu kill`. */
const UNTRACKED_STOP_WAIT_MS = 15_000

/** Hard cap on what one log tail reads, so a runaway log cannot fill memory. */
const LOG_TAIL_BYTES = 256 * 1024

/** Refuse to parse an absurd state file. */
const STATE_FILE_LIMIT = 512 * 1024

/** Default boot deadline when settings are unavailable. */
const DEFAULT_BOOT_TIMEOUT_MS = 300_000

/** A TCP connect to a local port with a short deadline. */
const PORT_PROBE_TIMEOUT_MS = 500

/**
 * The adb serial the emulator uses for a console port.
 * @param {number} port
 */
export function serialForPort(port) {
  const value = Number(port)
  return Number.isFinite(value) && value > 0 ? `emulator-${Math.trunc(value)}` : ''
}

/**
 * The console port inside an `emulator-<port>` serial, or 0.
 * @param {string} serial
 */
export function portFromSerial(serial) {
  const match = /^emulator-(\d{4,5})$/.exec(String(serial ?? '').trim())
  return match === null ? 0 : Number(match[1])
}

/**
 * Clamp a configured starting port and make it even.
 *
 * The emulator takes an even console port and uses the next one for adb, so an
 * odd starting value (5555) would collide with its own adb port at 5556.
 * @param {unknown} value
 */
export function normalizePortStart(value) {
  const parsed = Number(value)
  const base = Number.isFinite(parsed) ? Math.trunc(parsed) : MIN_CONSOLE_PORT
  const clamped = Math.min(MAX_CONSOLE_PORT, Math.max(MIN_CONSOLE_PORT, base))
  return clamped % 2 === 0 ? clamped : clamped + 1
}

/**
 * Choose the first console port that is not obviously taken.
 *
 * Pure on purpose: the async part (probing the socket) lives in the caller, so
 * the collision rules can be unit-tested without touching the network.
 *
 * @param {{
 *   portStart?: number,
 *   maxPort?: number,
 *   takenSerials?: readonly string[],
 *   takenPorts?: readonly number[],
 * }} [options]
 * @returns {number} A console port, or 0 when the range is exhausted.
 */
export function pickConsolePort(options = {}) {
  const start = normalizePortStart(options.portStart)
  const maxPort = Number.isFinite(options.maxPort) ? Math.max(start, Math.trunc(options.maxPort)) : MAX_CONSOLE_PORT
  const serials = new Set((options.takenSerials ?? []).map(value => String(value)))
  const ports = new Set((options.takenPorts ?? []).map(value => Number(value)))
  for (let port = start; port <= maxPort; port += 2) {
    // 5554/5555 is MuMu here: its serial is `emulator-5554` even though it
    // does not listen on 5554, so the serial check is the one that saves us.
    if (serials.has(serialForPort(port))) continue
    if (ports.has(port) || ports.has(port + 1)) continue
    return port
  }
  return 0
}

/** Split the free-form `extraArgs` setting into argv, honouring quotes. */
export function splitExtraArgs(text, limit = 32) {
  const source = String(text ?? '').trim()
  if (source === '') return []
  /** @type {string[]} */
  const out = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    if (out.length >= limit) break
    const value = match[1] ?? match[2] ?? match[3] ?? ''
    if (value !== '' && value.length <= 512) out.push(value)
  }
  return out
}

/**
 * Build the emulator command line.
 *
 * `-no-window` needs a GPU backend that works without a surface; when the user
 * left the mode on `auto` the software renderer is the only reliable choice on
 * a headless Windows host. An explicit mode is always respected.
 *
 * `snapshot` becomes `-snapshot <name>` so a boot starts from a saved state
 * (measured: an AVD restored this way reached `sys.boot_completed=1` in ~9 s
 * instead of a ~40 s cold boot). It is skipped when `coldBoot` is set: a cold
 * boot deliberately throws the quickboot state away, and `start()` rejects that
 * combination before it gets here.
 *
 * @param {{
 *   avd: string,
 *   port: number,
 *   headless?: boolean,
 *   gpu?: string,
 *   coldBoot?: boolean,
 *   wipeData?: boolean,
 *   snapshot?: string,
 *   extraArgs?: string,
 * }} input
 * @returns {string[]}
 */
export function buildStartArgs(input) {
  const avd = String(input.avd ?? '').trim()
  const port = Math.trunc(Number(input.port) || 0)
  const headless = input.headless === true
  const args = ['-avd', avd, '-port', String(port), '-no-boot-anim', '-no-audio']
  if (headless) args.push('-no-window')
  const gpu = String(input.gpu ?? '').trim()
  if (gpu !== '' && gpu !== 'auto') args.push('-gpu', gpu)
  else if (headless) args.push('-gpu', 'swiftshader_indirect')
  if (input.coldBoot === true) args.push('-no-snapshot')
  if (input.wipeData === true) args.push('-wipe-data')
  const snapshot = typeof input.snapshot === 'string' ? input.snapshot.trim() : ''
  if (snapshot !== '' && input.coldBoot !== true) args.push('-snapshot', snapshot)
  args.push(...splitExtraArgs(input.extraArgs))
  return args
}

/**
 * Keep the last `limit` lines of a text, trimming trailing blanks first.
 * @param {string} text
 * @param {number} [limit]
 */
export function tailLines(text, limit = 20) {
  const count = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 20
  const lines = String(text ?? '').split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  return lines.slice(Math.max(0, lines.length - count)).join('\n')
}

/**
 * Recognise the failures that are worth explaining instead of just reporting.
 *
 * The emulator's log is the only description of why it died; these patterns
 * were taken from real runs, and the hint tells the user which knob to turn.
 *
 * @param {string} text
 * @returns {{ code: string, hint: string }}
 */
export function explainEmulatorLog(text) {
  const source = String(text ?? '')
  if (source === '') return { code: '', hint: '' }
  if (/requires hardware acceleration|HAXM|AEHD|WHPX[^\n]*(?:not|unavailable)|acceleration[^\n]*not[^\n]*(?:available|installed)|x86_64 emulation currently requires/i.test(source)) {
    return {
      code: 'emulator/no-acceleration',
      hint: '这台机器没有可用的硬件加速：请在 BIOS 打开虚拟化并启用 Windows Hypervisor Platform（或安装 AEHD 驱动）。',
    }
  }
  if (/PANIC|qemu: could not|Failed to allocate|out of memory|Cannot allocate memory/i.test(source)) {
    return { code: 'emulator/crash', hint: '模拟器进程崩溃或内存不足：关掉其它模拟器、降低内存后重试。' }
  }
  if (/already running|cannot start[^\n]*running|is already in use/i.test(source)) {
    return { code: 'emulator/busy', hint: '这个 AVD 可能已经在另一个 emulator 进程里运行（比如 Android Studio 启动的）。' }
  }
  if (/could not bind|Address already in use|port[^\n]*in use/i.test(source)) {
    return { code: 'emulator/port', hint: '控制台/adb 端口被占用了：换一个起始端口再试。' }
  }
  if (/image[^\n]*(?:not found|missing)|No system image|Missing system image/i.test(source)) {
    return { code: 'emulator/image', hint: 'AVD 的系统镜像文件不完整：用 android_sdk 重新安装对应的 system-images 包。' }
  }
  if (/Vulkan|gfxstream|OpenGL|RenderThread|GPU/i.test(source)) {
    return { code: 'emulator/graphics', hint: '图形后端初始化失败：把「模拟器 GPU」改成 swiftshader_indirect（软件渲染）再试。' }
  }
  return { code: '', hint: '' }
}

/**
 * Parse the reply of `adb -s <serial> emu avd name`.
 *
 * A real console answers with the AVD name followed by a bare `OK` line; a
 * third-party emulator that merely borrows an `emulator-*` serial cannot be
 * reached on the console port and answers with nothing (adb reports the
 * connection error separately), so the parser must never invent a name out of
 * an error line.
 *
 * @param {string} text
 * @returns {string} The AVD name, or an empty string when this is not a console.
 */
export function parseEmuAvdName(text) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    if (/^ok$/i.test(line)) continue
    if (/^ko:/i.test(line) || /^error\b/i.test(line) || /^adb:/i.test(line)) continue
    if (/could not connect|unknown command|cannot connect/i.test(line)) continue
    return line.slice(0, 200)
  }
  return ''
}

/**
 * Parse the durable state file, keeping only records that can be acted on.
 *
 * Anything malformed is dropped instead of throwing: the file lives outside
 * the plugin, and a half-written entry must not break the device page.
 *
 * @param {string} text
 * @returns {Array<{ avd: string, serial: string, port: number, pid: number, startedAt: number, logPath: string, headless: boolean }>}
 */
export function parseEmulatorState(text) {
  let parsed
  try {
    parsed = JSON.parse(String(text ?? ''))
  } catch {
    return []
  }
  const rawList = Array.isArray(parsed)
    ? parsed
    : (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.emulators) ? parsed.emulators : [])
  /** @type {Array<{ avd: string, serial: string, port: number, pid: number, startedAt: number, logPath: string, headless: boolean }>} */
  const records = []
  const seen = new Set()
  for (const raw of rawList) {
    if (raw === null || typeof raw !== 'object') continue
    const avd = typeof raw.avd === 'string' ? raw.avd.trim() : ''
    const port = Number(raw.port)
    if (avd === '' || !Number.isInteger(port) || port < MIN_CONSOLE_PORT - 1 || port > MAX_CONSOLE_PORT + 10) continue
    const pid = Number(raw.pid)
    if (!Number.isFinite(pid) || pid <= 0) continue
    const serial = typeof raw.serial === 'string' && raw.serial.trim() !== '' ? raw.serial.trim() : serialForPort(port)
    if (serial === '' || seen.has(serial)) continue
    seen.add(serial)
    records.push({
      avd,
      serial,
      port,
      pid: Math.trunc(pid),
      startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : 0,
      logPath: typeof raw.logPath === 'string' ? raw.logPath : '',
      headless: raw.headless === true,
    })
  }
  return records
}

/**
 * Snapshot names the emulator console and the filesystem both accept.
 *
 * Validation has to happen on this side: emulator 37.3.10 silently rewrites an
 * invalid name when saving (`bad name/../x` was stored as `bad_name_.._x`), so
 * without a check the user would save under a name that does not exist
 * afterwards and see a stale list.
 */
export const SNAPSHOT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/** Folder inside an AVD directory where the emulator keeps one folder per snapshot. */
export const SNAPSHOT_DIR = 'snapshots'

/** Quickboot's own snapshot; deleting it throws the fast-boot state away. */
const DEFAULT_SNAPSHOT_NAMES = new Set(['default_boot', 'default-boot', 'defaultboot'])

/** A snapshot folder is flat; this only guards against a pathological tree. */
const SNAPSHOT_FILE_LIMIT = 400

/** A console command answers fast; a wedged emulator must not hang a tool call. */
const SNAPSHOT_TIMEOUT_MS = 60_000

/** Bounded wait for a console save/delete to show up in the folder listing. */
const SNAPSHOT_SETTLE_MS = 15_000

/**
 * Validate a snapshot name before it reaches the console or the filesystem.
 *
 * @param {unknown} input
 * @returns {{ ok: boolean, name: string, message: string }}
 */
export function validateSnapshotName(input) {
  const name = typeof input === 'string' ? input.trim() : ''
  if (name === '') {
    return { ok: false, name: '', message: '需要给快照起一个名字，例如 before_upgrade（字母、数字、点、下划线、连字符）。' }
  }
  if (name === '.' || name === '..' || !SNAPSHOT_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      name,
      message: `快照名称「${oneLine(name, 80)}」不合法：只能用字母、数字、点、下划线、连字符，长度 1–64。`,
    }
  }
  return { ok: true, name, message: '' }
}

/**
 * Sum the files of one snapshot folder and find its newest modification time.
 *
 * Emulator 37 writes `ram.bin` + `snapshot.pb` + `textures.bin` (+ a
 * `screenshot.png`), but older versions used a single `ram.img`, so the walk
 * has to stay generic. A file that disappears mid-walk is skipped: a list must
 * not throw because the emulator is writing at the same time.
 *
 * @param {string} dir
 * @returns {Promise<{ bytes: number, mtimeMs: number, files: number }>}
 */
async function measureSnapshotFolder(dir) {
  let bytes = 0
  let mtimeMs = 0
  let files = 0
  const walk = async current => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files >= SNAPSHOT_FILE_LIMIT) return
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(target)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(target)
        bytes += info.size
        if (info.mtimeMs > mtimeMs) mtimeMs = info.mtimeMs
        files += 1
      } catch {
        /* being written or already gone; count the rest */
      }
    }
  }
  await walk(dir)
  if (mtimeMs === 0) {
    try {
      mtimeMs = (await stat(dir)).mtimeMs
    } catch {
      /* the folder vanished between readdir and stat */
    }
  }
  return { bytes, mtimeMs, files }
}

/**
 * List an AVD's snapshots from disk, newest first.
 *
 * The filesystem is the source of truth (it works while the emulator is
 * stopped, and the console's own list is not reliable: on emulator 37.3.10 it
 * still showed a snapshot whose folder had been deleted). `current` is left
 * false here — only a running emulator knows which snapshot it has loaded, so
 * {@link createEmulator}'s `snapshots()` fills that in from the console.
 *
 * @param {{ name?: string, path?: string }} avdRecord
 * @returns {Promise<{ ok: boolean, name: string, path: string, items: Array<{ name: string, bytes: number, mtimeMs: number, current: boolean }>, totalBytes: number, message: string }>}
 */
export async function listSnapshots(avdRecord) {
  const name = typeof avdRecord?.name === 'string' ? avdRecord.name : ''
  const dir = typeof avdRecord?.path === 'string' && avdRecord.path !== ''
    ? path.join(avdRecord.path, SNAPSHOT_DIR)
    : ''
  if (dir === '') {
    return { ok: false, name, path: '', items: [], totalBytes: 0, message: '这个 AVD 没有目录，读不到快照。' }
  }
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (String(/** @type {any} */ (error)?.code ?? '') === 'ENOENT') {
      return { ok: true, name, path: dir, items: [], totalBytes: 0, message: '这个 AVD 还没有快照。' }
    }
    return {
      ok: false,
      name,
      path: dir,
      items: [],
      totalBytes: 0,
      message: `读取快照目录失败：${oneLine(/** @type {any} */ (error)?.message ?? error, 200)}`,
    }
  }
  const items = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!SNAPSHOT_NAME_PATTERN.test(entry.name)) continue
    const measured = await measureSnapshotFolder(path.join(dir, entry.name))
    items.push({ name: entry.name, bytes: measured.bytes, mtimeMs: measured.mtimeMs, current: false })
  }
  items.sort((left, right) => (right.mtimeMs - left.mtimeMs) || left.name.localeCompare(right.name))
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0)
  return {
    ok: true,
    name,
    path: dir,
    items,
    totalBytes,
    message: items.length === 0 ? '这个 AVD 还没有快照。' : `共 ${items.length} 个快照，合计 ${formatBytes(totalBytes)}。`,
  }
}

/**
 * Interpret an emulator console reply.
 *
 * The console returns exit code 0 even when it refuses a command — verified on
 * emulator 37.3.10, where `avd snapshot load <missing>` exits 0 and prints two
 * `KO:` lines — so only the text can tell success from failure.
 *
 * @param {{ ok?: boolean, code?: number, stdout?: string, stderr?: string }} result
 * @returns {{ ok: boolean, text: string, message: string }}
 */
function consoleReply(result) {
  const text = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`.replace(/\r/g, '').trim()
  if (/^KO:/im.test(text)) {
    const refusals = text.split(/\r?\n/).map(line => line.trim()).filter(line => /^KO:/i.test(line))
    return { ok: false, text, message: oneLine(refusals.join(' / '), 400) }
  }
  if (result?.ok !== true) {
    return {
      ok: false,
      text,
      message: text === '' ? `模拟器控制台没有回答（adb 退出码 ${result?.code ?? '未知'}）。` : oneLine(text, 400),
    }
  }
  if (text === '') return { ok: false, text, message: '模拟器控制台没有回答。' }
  return { ok: true, text, message: '' }
}

/** First line of a console reply that looks like a filesystem path. */
function consolePathLine(text) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || /^OK$/i.test(line)) continue
    if (/^[A-Za-z]:[\\/]/.test(line) || line.startsWith('/')) return line
  }
  return ''
}

/** A local TCP port accepts (or at least holds) a connection. */
function portBusy(port) {
  return new Promise(resolve => {
    let settled = false
    const socket = net.connect({ port, host: '127.0.0.1' })
    const finish = value => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    // A silent socket is assumed taken: never gamble a port the emulator needs.
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(true))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('close', () => finish(false))
  })
}

/** A filename that cannot escape the log folder or confuse a shell. */
function safeFileName(name) {
  const cleaned = String(name ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 64)
  return cleaned === '' ? 'avd' : cleaned
}

/**
 * Create the emulator controller.
 *
 * `stateFile` and `logDir` are injectable so tests can run against a temporary
 * directory; production passes neither and gets `<DSH_HOME>/android-forge/`.
 *
 * @param {{
 *   env: ReturnType<import('./env.js').createEnvironment>,
 *   adb: ReturnType<import('./adb.js').createAdb>,
 *   settings: ReturnType<import('./settings.js').createSettings>,
 *   tasks?: ReturnType<import('./tasks.js').createTasks>,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   stateFile?: string,
 *   logDir?: string,
 * }} options
 */
export function createEmulator(options) {
  const { env, adb, settings } = options
  const logger = options.logger ?? {}
  const tasks = options.tasks
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : path.join(homedir(), '.dsh')
  const stateFile = typeof options.stateFile === 'string' && options.stateFile !== ''
    ? options.stateFile
    : path.join(home, 'android-forge', 'emulators.json')
  const logDir = typeof options.logDir === 'string' && options.logDir !== ''
    ? options.logDir
    : path.join(home, 'android-forge', 'emulators')

  /** Serializes start so two callers cannot pick the same port. */
  let startChain = Promise.resolve()
  /** Serializes state-file writes so a rename cannot lose an entry. */
  let writeChain = Promise.resolve()

  /** Settings snapshot after the document has had a chance to load. */
  async function config() {
    try {
      await settings.ready?.()
    } catch {
      /* defaults are fine; env.probe reports the rest */
    }
    return settings.get()
  }

  function enqueueWrite(task) {
    const next = writeChain.then(task, task)
    writeChain = next.then(() => undefined, () => undefined)
    return next
  }

  /** Read and validate the durable state file. */
  async function readStateFile() {
    try {
      const info = await stat(stateFile)
      if (!info.isFile()) return []
      if (info.size > STATE_FILE_LIMIT) {
        logger.warn?.(`android-forge: emulator state file is unusually large (${info.size} bytes); reading it anyway`)
      }
      return parseEmulatorState(await readFile(stateFile, 'utf8'))
    } catch (error) {
      if (String(/** @type {any} */ (error)?.code ?? '') !== 'ENOENT') {
        logger.warn?.(`android-forge: cannot read ${stateFile}: ${String(error)}`)
      }
      return []
    }
  }

  /** Replace the state file atomically. */
  async function writeStateFile(records) {
    try {
      await mkdir(path.dirname(stateFile), { recursive: true })
      const temporary = `${stateFile}.tmp-${process.pid}-${Date.now()}`
      const body = `${JSON.stringify({ version: 1, emulators: records }, null, 2)}\n`
      await writeFile(temporary, body, 'utf8')
      try {
        await rename(temporary, stateFile)
      } catch (error) {
        try {
          await unlink(temporary)
        } catch {
          /* ignore */
        }
        throw error
      }
    } catch (error) {
      logger.warn?.(`android-forge: cannot write ${stateFile}: ${String(error)}`)
    }
  }

  /** Register one running emulator, replacing any older record for the AVD. */
  async function addEntry(entry) {
    await enqueueWrite(async () => {
      const current = await readStateFile()
      const next = current.filter(item => item.serial !== entry.serial && item.avd.toLowerCase() !== entry.avd.toLowerCase())
      next.push(entry)
      await writeStateFile(next)
    })
  }

  /** Drop entries matching a predicate. */
  async function removeEntries(predicate) {
    await enqueueWrite(async () => {
      const current = await readStateFile()
      const next = current.filter(entry => !predicate(entry))
      if (next.length !== current.length) await writeStateFile(next)
    })
  }

  /** `adb devices` that never throws (a missing adb is a normal state here). */
  async function safeDevices() {
    try {
      const result = await adb.devices()
      return {
        ok: result?.ok === true,
        rows: Array.isArray(result?.rows) ? result.rows : [],
        error: typeof result?.error === 'string' ? result.error : '',
      }
    } catch (error) {
      return { ok: false, rows: [], error: String(/** @type {any} */ (error)?.message ?? error) }
    }
  }

  /** True when adb itself can be reached; a serial check means nothing without it. */
  function adbReady() {
    try {
      return typeof adb.available !== 'function' || adb.available() !== false
    } catch {
      return false
    }
  }

  /**
   * State entries that are actually alive right now.
   *
   * A record is kept when its pid exists and either adb lists the serial or the
   * emulator is young enough that adb simply has not seen it yet. Dead pids and
   * long-serial-less records are pruned from the file so a reload stays clean.
   */
  async function liveEntries() {
    const records = await readStateFile()
    if (records.length === 0) return []
    const deviceResult = await safeDevices()
    const serials = new Set(deviceResult.rows.map(row => String(row.serial)))
    const adbUsable = deviceResult.ok && adbReady()
    const now = Date.now()
    /** @type {typeof records} */
    const live = []
    /** @type {typeof records} */
    const dropped = []
    for (const record of records) {
      if (!isProcessAlive(record.pid)) {
        dropped.push(record)
        continue
      }
      if (serials.has(record.serial)) {
        live.push(record)
        continue
      }
      const young = record.startedAt > 0 && now - record.startedAt < BOOT_GRACE_MS
      if (!adbUsable || young) {
        live.push(record)
        continue
      }
      dropped.push(record)
    }
    if (dropped.length > 0) {
      logger.debug?.(`android-forge: dropping ${dropped.length} stale emulator record(s)`)
      await removeEntries(entry => dropped.some(victim => victim.serial === entry.serial && victim.pid === entry.pid))
    }
    return live
  }

  /** Plain view of a state record. */
  function toView(entry) {
    return {
      avd: entry.avd,
      serial: entry.serial,
      port: entry.port,
      pid: entry.pid,
      startedAt: entry.startedAt,
      logPath: entry.logPath,
      headless: entry.headless,
    }
  }

  /** Read the last lines of a log file without loading a multi-megabyte file. */
  async function readLogTail(file, lines) {
    if (typeof file !== 'string' || file === '' || !existsSync(file)) return ''
    let handle
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size === 0) return ''
      const length = Math.min(info.size, LOG_TAIL_BYTES)
      const start = info.size - length
      const buffer = Buffer.alloc(length)
      handle = await open(file, 'r')
      await handle.read(buffer, 0, length, start)
      return tailLines(buffer.toString('utf8'), lines)
    } catch {
      return ''
    } finally {
      try {
        await handle?.close()
      } catch {
        /* ignore */
      }
    }
  }

  /** `getprop sys.boot_completed` for one serial, or an empty string. */
  async function readBootProp(serial) {
    try {
      const result = await adb.shell(serial, ['getprop', 'sys.boot_completed'], { timeoutMs: 10_000, mustSucceed: false })
      return String(result?.stdout ?? '').trim()
    } catch {
      return ''
    }
  }

  /**
   * Ask an emulator's console which AVD it runs.
   *
   * This is the only safe way to identify an emulator this plugin did not
   * start: the serial alone is not proof (MuMu uses `emulator-5554`), and the
   * console command fails for anything that is not a real emulator console.
   */
  async function consoleAvdName(serial) {
    try {
      const result = await adb.run(['emu', 'avd', 'name'], { serial, timeoutMs: 10_000, mustSucceed: false })
      const name = parseEmuAvdName(result?.stdout ?? '')
      return { ok: result?.ok === true && name !== '', name }
    } catch (error) {
      logger.debug?.(`android-forge: console probe failed for ${serial}: ${String(error)}`)
      return { ok: false, name: '' }
    }
  }

  /** Poll `adb devices` until a serial is gone (or the deadline passes). */
  async function waitForSerialGone(serial, timeoutMs) {
    const startedAt = Date.now()
    for (;;) {
      const deviceResult = await safeDevices()
      if (!deviceResult.rows.some(row => String(row.serial) === serial)) return true
      if (Date.now() - startedAt >= timeoutMs) return false
      await sleep(500)
    }
  }

  /**
   * Stop an emulator that was verified through its own console.
   *
   * Only `adb emu kill` is used: the pid is unknown, and killing an arbitrary
   * pid is exactly the mistake this path exists to avoid.
   */
  async function stopByConsole(serial, avd, killMode) {
    if (killMode === 'shutdown') {
      try {
        await adb.shell(serial, ['reboot', '-p'], { timeoutMs: 15_000, mustSucceed: false })
      } catch {
        /* fall through to emu kill */
      }
    }
    let result
    try {
      result = await adb.emuKill(serial)
    } catch (error) {
      result = { ok: false, message: String(/** @type {any} */ (error)?.message ?? error) }
    }
    if (result?.ok !== true) {
      return { ok: false, message: `向 ${serial} 发送停止命令失败：${oneLine(result?.message ?? 'adb 没有返回成功', 200)}` }
    }
    const gone = await waitForSerialGone(serial, UNTRACKED_STOP_WAIT_MS)
    return {
      ok: true,
      message: gone
        ? `已停止「${avd}」（${serial}）。`
        : `已向「${avd}」（${serial}）发送停止命令，但 ${Math.round(UNTRACKED_STOP_WAIT_MS / 1000)} 秒内设备仍在 adb 里；稍后刷新再看。`,
      stopped: gone,
    }
  }

  /** Wait for boot; returns a plain outcome object instead of throwing. */
  async function waitForBoot(input) {
    const { entry, timeoutMs, pollMs, signal, onProgress } = input
    const startedAt = Date.now()
    for (;;) {
      if (signal?.aborted === true) {
        return { ok: false, cancelled: true, waitedMs: Date.now() - startedAt, message: '已取消等待启动（模拟器进程仍在运行）。' }
      }
      if (!isProcessAlive(entry.pid)) {
        const tail = await readLogTail(entry.logPath, 20)
        const why = explainEmulatorLog(tail)
        return {
          ok: false,
          exited: true,
          waitedMs: Date.now() - startedAt,
          tail,
          message: `模拟器进程提前退出了，「${entry.avd}」没有启动完成。${why.hint === '' ? '' : ` ${why.hint}`}${tail === '' ? '' : `\n最近日志：\n${tail}`}`,
        }
      }
      const deviceResult = await safeDevices()
      const row = deviceResult.rows.find(item => String(item.serial) === entry.serial)
      let note = '等待设备出现在 adb 里…'
      if (row !== undefined && row.state === 'device') {
        if ((await readBootProp(entry.serial)) === '1') {
          return { ok: true, waitedMs: Date.now() - startedAt, serial: entry.serial }
        }
        note = '系统启动中…'
      } else if (row !== undefined) {
        note = `设备已连接（${row.state}），等待系统启动…`
      }
      const elapsed = Date.now() - startedAt
      const percent = 12 + Math.min(83, Math.round((elapsed / Math.max(1, timeoutMs)) * 83))
      onProgress?.(percent, note)
      if (elapsed >= timeoutMs) {
        const tail = await readLogTail(entry.logPath, 12)
        const why = explainEmulatorLog(tail)
        return {
          ok: false,
          timedOut: true,
          waitedMs: elapsed,
          tail,
          message: `启动超时：等了 ${formatDuration(timeoutMs)} 还没等到「${entry.avd}」的 boot_completed=1。${why.hint === '' ? '' : ` ${why.hint}`}${tail === '' ? '' : `\n最近日志：\n${tail}`}`,
        }
      }
      if ((await sleep(pollMs, signal)) === false) {
        return { ok: false, cancelled: true, waitedMs: Date.now() - startedAt, message: '已取消等待启动（模拟器进程仍在运行）。' }
      }
    }
  }

  /** Serialize the whole port-allocation + spawn step. */
  async function withStartLock(run) {
    const next = startChain.then(run, run)
    startChain = next.then(() => undefined, () => undefined)
    return await next
  }

  /** Try ports until one is not used by adb, our state, or a local listener. */
  async function allocatePort(takenSerials, takenPorts, settingsSnapshot) {
    const ports = new Set(takenPorts)
    const portStart = settingsSnapshot?.emulator?.portStart
    for (let attempt = 0; attempt < 70; attempt += 1) {
      const candidate = pickConsolePort({
        portStart,
        maxPort: MAX_CONSOLE_PORT,
        takenSerials,
        takenPorts: [...ports],
      })
      if (candidate === 0) return 0
      if (await portBusy(candidate)) {
        ports.add(candidate)
        continue
      }
      if (await portBusy(candidate + 1)) {
        ports.add(candidate)
        continue
      }
      return candidate
    }
    return 0
  }

  /** Chinese failure object in the documented start shape. */
  function startFailure(message) {
    return { ok: false, serial: '', port: 0, pid: 0, logPath: '', booted: false, waitedMs: 0, message }
  }

  /** Newest log file that belongs to an AVD, used when no state entry exists. */
  async function newestLogFor(avdName) {
    const prefix = `${safeFileName(avdName)}-`
    let best = ''
    let bestTime = -1
    try {
      for (const entry of await readdir(logDir)) {
        if (!entry.startsWith(prefix) || !entry.toLowerCase().endsWith('.log')) continue
        const target = path.join(logDir, entry)
        try {
          const info = await stat(target)
          if (info.isFile() && info.mtimeMs > bestTime) {
            best = target
            bestTime = info.mtimeMs
          }
        } catch {
          /* keep looking */
        }
      }
    } catch {
      return ''
    }
    return best
  }

  /** Wait for a pid to disappear; true when it did. */
  async function waitForProcessExit(pid, timeoutMs) {
    const startedAt = Date.now()
    for (;;) {
      if (!isProcessAlive(pid)) return true
      if (Date.now() - startedAt >= timeoutMs) return false
      await sleep(500)
    }
  }

  /** The AVD record an environment report holds for a name, or undefined. */
  function avdRecordFromReport(report, name) {
    const needle = String(name ?? '').toLowerCase()
    const avds = Array.isArray(report?.avds) ? report.avds : []
    return avds.find(item => String(item.name).toLowerCase() === needle)
  }

  /**
   * Ask an emulator console which directory its AVD lives in.
   *
   * Used when the environment report has no record (a moved AVD, a stale
   * 15 s probe cache, or an emulator started outside this plugin): the
   * filesystem list still needs a directory to scan.
   */
  async function consoleAvdPath(serial) {
    try {
      const result = await adb.run(['emu', 'avd', 'path'], { serial, timeoutMs: SNAPSHOT_TIMEOUT_MS, mustSucceed: false })
      const reply = consoleReply(result)
      return reply.ok === true ? consolePathLine(reply.text) : ''
    } catch (error) {
      logger.debug?.(`android-forge: console path probe failed for ${serial}: ${String(error)}`)
      return ''
    }
  }

  /** The snapshot the running emulator has loaded right now ('' when none). */
  async function consoleCurrentSnapshot(serial) {
    try {
      const result = await adb.run(['emu', 'avd', 'snapshot', 'get'], {
        serial,
        timeoutMs: SNAPSHOT_TIMEOUT_MS,
        mustSucceed: false,
      })
      const reply = consoleReply(result)
      if (reply.ok !== true) return ''
      for (const raw of reply.text.split(/\r?\n/)) {
        const line = raw.trim()
        if (line === '' || /^OK$/i.test(line)) continue
        if (/^\(null\)$/i.test(line) || /^none$/i.test(line)) return ''
        return line.slice(0, 128)
      }
      return ''
    } catch (error) {
      logger.debug?.(`android-forge: console snapshot get failed for ${serial}: ${String(error)}`)
      return ''
    }
  }

  /**
   * Work out which AVD (and which running serial) a snapshot call is about.
   *
   * `avd` alone is enough: the folder scan works while the emulator is stopped.
   * A `serial` alone is resolved through the durable state first and through
   * the console's own `avd name` otherwise, so an emulator started by Android
   * Studio (or a plugin reload that lost the state file) still works.
   *
   * @param {{ avd?: string, serial?: string }} input
   * @returns {Promise<{ ok: boolean, name: string, record: any, serial: string, message: string }>}
   */
  async function resolveSnapshotTarget(input) {
    const wantedAvd = typeof input?.avd === 'string' ? input.avd.trim() : ''
    const wantedSerial = typeof input?.serial === 'string' ? input.serial.trim() : ''
    if (wantedAvd === '' && wantedSerial === '') {
      return { ok: false, name: '', record: undefined, serial: '', message: '需要给出 AVD 名称（avd）或运行中的模拟器序列号（serial）。' }
    }
    const live = await liveEntries()
    const entry = (wantedSerial === '' ? undefined : live.find(item => item.serial === wantedSerial))
      ?? (wantedAvd === '' ? undefined : live.find(item => item.avd.toLowerCase() === wantedAvd.toLowerCase()))
    let name = wantedAvd !== '' ? wantedAvd : (entry?.avd ?? '')
    if (name === '' && wantedSerial !== '') {
      const probe = await consoleAvdName(wantedSerial)
      if (probe.ok) name = probe.name
    }
    if (name === '') {
      return {
        ok: false,
        name: '',
        record: undefined,
        serial: wantedSerial,
        message: `无法确认 ${wantedSerial} 是哪个 AVD 的模拟器控制台（可能是 MuMu、LDPlayer 等第三方模拟器）。`,
      }
    }
    const report = await env.probe()
    let record = avdRecordFromReport(report, name)
    const serial = wantedSerial !== ''
      ? wantedSerial
      : (entry?.serial ?? live.find(item => item.avd.toLowerCase() === name.toLowerCase())?.serial ?? '')
    if (record === undefined && serial !== '') {
      const avdPath = await consoleAvdPath(serial)
      if (avdPath !== '') record = { name, path: avdPath, iniPath: '' }
    }
    if (record === undefined) {
      return {
        ok: false,
        name,
        record: undefined,
        serial,
        message: `没有找到 AVD「${name}」的目录：环境探测里没有它，模拟器也没在运行。用 android_avd action=list 看看现在有哪些 AVD。`,
      }
    }
    return { ok: true, name: record.name ?? name, record, serial, message: '' }
  }

  /** Bounded wait for a snapshot folder to appear (`present`) or vanish. */
  async function waitForSnapshotFolder(record, name, present, timeoutMs) {
    const folder = path.join(record.path, SNAPSHOT_DIR, name)
    const deadline = Date.now() + Math.max(0, timeoutMs)
    for (;;) {
      if (existsSync(folder) === present) return true
      if (Date.now() >= deadline) return false
      await sleep(Math.min(500, Math.max(50, deadline - Date.now())))
    }
  }

  /** Wait (bounded) until the guest reports boot_completed=1 again after a load. */
  async function waitForSnapshotBoot(serial, timeoutMs) {
    const startedAt = Date.now()
    if (timeoutMs <= 0) return (await readBootProp(serial)) === '1'
    for (;;) {
      if ((await readBootProp(serial)) === '1') return true
      if (Date.now() - startedAt >= timeoutMs) return false
      await sleep(1_000)
    }
  }

  /**
   * Run one `adb -s <serial> emu avd snapshot <verb> [name]` command.
   *
   * @param {string} serial
   * @param {string[]} args
   */
  async function consoleSnapshotCommand(serial, args) {
    try {
      const result = await adb.run(['emu', 'avd', 'snapshot', ...args], {
        serial,
        timeoutMs: SNAPSHOT_TIMEOUT_MS,
        mustSucceed: false,
      })
      return consoleReply(result)
    } catch (error) {
      return { ok: false, text: '', message: oneLine(/** @type {any} */ (error)?.message ?? error, 300) }
    }
  }

  return {
    /**
     * Durable view of what this plugin started, reconciled with the live
     * processes and with adb. Never contains a stale "running" entry.
     * @returns {Promise<{ at: number, emulators: Array<ReturnType<typeof toView>> }>}
     */
    async state() {
      const live = await liveEntries()
      return { at: Date.now(), emulators: live.map(toView) }
    },

    /** Same records, live ones only (kept for the documented interface). */
    async running() {
      const live = await liveEntries()
      return { at: Date.now(), emulators: live.map(toView) }
    },

    /** @returns {Promise<Array<ReturnType<typeof toView>>>} */
    async listRunning() {
      return (await liveEntries()).map(toView)
    },

    /**
     * Start an AVD and (by default) wait until `sys.boot_completed=1`.
     *
     * @param {{
     *   avd: string,
     *   headless?: boolean,
     *   gpu?: string,
     *   port?: number,
     *   coldBoot?: boolean,
     *   wipeData?: boolean,
     *   snapshot?: string,
     *   timeoutMs?: number,
     *   wait?: boolean,
     *   extraArgs?: string,
     *   background?: boolean,
     *   pollMs?: number,
     * }} input
     * @returns {Promise<{
     *   ok: boolean, serial: string, port: number, pid: number, logPath: string,
     *   booted: boolean, waitedMs: number, taskId?: string, alreadyRunning?: boolean, message: string,
     * }>}
     */
    async start(input = {}) {
      const settingsSnapshot = await config()
      const envReport = await env.probe()
      const emulatorPath = envReport?.tools?.emulator ?? ''
      const avdName = typeof input.avd === 'string' ? input.avd.trim() : ''
      if (emulatorPath === '') {
        return startFailure('没有安装 Google 的模拟器组件（emulator）：先运行 android_sdk（action=install，packages=["emulator"]），安装完再启动 AVD。')
      }
      if (avdName === '') {
        return startFailure('需要指定要启动的 AVD 名称；先运行 android_avd（action=list）看有哪些。')
      }
      // A snapshot name ends up on a command line and in a folder name, so it is
      // checked before anything else touches the disk.
      const snapshot = typeof input.snapshot === 'string' ? input.snapshot.trim() : ''
      if (snapshot !== '') {
        const checkedSnapshot = validateSnapshotName(snapshot)
        if (!checkedSnapshot.ok) return startFailure(checkedSnapshot.message)
      }
      const record = (Array.isArray(envReport?.avds) ? envReport.avds : [])
        .find(item => String(item.name).toLowerCase() === avdName.toLowerCase())
      if (record === undefined) {
        return startFailure(`没有找到 AVD「${avdName}」。先创建它（android_avd action=create），或检查 AVD 目录是否被移动过。`)
      }
      if (record.imageMissing === true) {
        return startFailure(`AVD「${avdName}」的系统镜像文件不在了（image.sysdir.1=${record.imageSysdir || '空'}）。用 android_avd 删除后重建，或用 android_sdk 重新安装对应的 system-images 包。`)
      }
      const coldBoot = input.coldBoot === true || (input.coldBoot === undefined && settingsSnapshot?.emulator?.coldBoot === true)
      if (snapshot !== '') {
        // Cold boot and quickboot are opposites: `-no-snapshot` throws the saved
        // state away, so honouring both would silently ignore one of them.
        if (coldBoot) {
          return startFailure(`「冷启动」（coldBoot）会丢掉快速启动状态，不能和 snapshot「${snapshot}」一起用：要么去掉 coldBoot，要么去掉 snapshot。`)
        }
        // The emulator answers a missing snapshot with a warning and then boots
        // cold anyway (emulator 37.3.10); naming the snapshots that exist turns
        // a silent full boot into an obvious mistake.
        const listed = await listSnapshots(record)
        if (listed.ok === true && !listed.items.some(item => item.name === snapshot)) {
          return startFailure(listed.items.length === 0
            ? `AVD「${avdName}」还没有任何快照，不能从「${snapshot}」启动。先启动一次并用 android_emulator action=snapshot-save 保存一个。`
            : `AVD「${avdName}」没有名为「${snapshot}」的快照，能用的有：${listed.items.map(item => item.name).join('、')}。用 android_emulator action=snapshots 查看。`)
        }
      }
      const acceleration = envReport?.sdk?.emulator?.acceleration ?? {}
      if (acceleration.available === false) {
        return startFailure(`模拟器没有可用的硬件加速${typeof acceleration.detail === 'string' && acceleration.detail !== '' ? `（${oneLine(acceleration.detail, 160)}）` : ''}：请在 BIOS 打开虚拟化并启用 Windows Hypervisor Platform（或安装 AEHD 驱动）。`)
      }

      // Already running? Answer with the existing identity instead of spawning a
      // second process against the same AVD, which the emulator refuses anyway.
      const liveBefore = await liveEntries()
      const existing = liveBefore.find(entry => entry.avd.toLowerCase() === avdName.toLowerCase())
      if (existing !== undefined) {
        const booted = (await readBootProp(existing.serial)) === '1'
        return {
          ok: true,
          serial: existing.serial,
          port: existing.port,
          pid: existing.pid,
          logPath: existing.logPath,
          booted,
          waitedMs: 0,
          taskId: undefined,
          alreadyRunning: true,
          message: `「${existing.avd}」已经在运行（${existing.serial}，端口 ${existing.port}）${booted ? '，系统已启动完成' : '，但还没启动完成，可用 android_emulator action=wait 等待'}。`,
        }
      }

      const headless = input.headless === true || (input.headless === undefined && settingsSnapshot?.emulator?.headless === true)
      const wipeData = input.wipeData === true || (input.wipeData === undefined && settingsSnapshot?.emulator?.wipeOnStart === true)
      const gpu = String(input.gpu ?? settingsSnapshot?.emulator?.gpu ?? 'auto')
      const extraArgs = input.extraArgs !== undefined ? input.extraArgs : (settingsSnapshot?.emulator?.extraArgs ?? '')
      const timeoutMs = clampInt(input.timeoutMs, 10_000, 1_800_000, settingsSnapshot?.emulator?.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS)
      const pollMs = clampInt(input.pollMs, 250, 15_000, DEFAULT_POLL_MS)
      const shouldWait = input.wait !== false && input.background !== true
      const snapshotNote = snapshot === '' ? '' : `，系统状态来自快照「${snapshot}」`

      return await withStartLock(async () => {
        // Re-read under the lock: another start may have taken the port.
        const deviceResult = await safeDevices()
        const live = await liveEntries()
        const takenSerials = [...deviceResult.rows.map(row => String(row.serial)), ...live.map(entry => entry.serial)]
        const fixedPort = clampInt(input.port, MIN_CONSOLE_PORT - 1, MAX_CONSOLE_PORT, 0)
        let port = 0
        if (fixedPort > 0) {
          const candidate = fixedPort % 2 === 0 ? fixedPort : fixedPort + 1
          if (!takenSerials.includes(serialForPort(candidate)) && !(await portBusy(candidate)) && !(await portBusy(candidate + 1))) {
            port = candidate
          }
        }
        if (port === 0) port = await allocatePort(takenSerials, live.map(entry => entry.port), settingsSnapshot)
        if (port === 0) {
          return startFailure(`没有可用的模拟器端口：从 ${normalizePortStart(settingsSnapshot?.emulator?.portStart)} 开始的端口都被占用了。关掉一些模拟器，或在「安卓工坊 → 设置」里把起始端口改高一点。`)
        }

        const logPath = path.join(logDir, `${safeFileName(record.name)}-${port}.log`)
        try {
          await mkdir(logDir, { recursive: true })
          // One log per boot: the tail shown on failure must describe this run.
          await writeFile(logPath, '', 'utf8')
        } catch (error) {
          return startFailure(`无法准备模拟器日志文件 ${logPath}：${oneLine(/** @type {any} */ (error)?.message ?? error, 200)}`)
        }

        const args = buildStartArgs({
          avd: record.name,
          port,
          headless,
          gpu,
          coldBoot,
          wipeData,
          snapshot,
          extraArgs,
        })
        const launched = startDetached({
          command: emulatorPath,
          args,
          cwd: path.dirname(emulatorPath),
          logFile: logPath,
          env: envReport?.sdk?.dir ? { ANDROID_HOME: envReport.sdk.dir, ANDROID_SDK_ROOT: envReport.sdk.dir } : {},
        })
        if (launched.pid === undefined || launched.pid <= 0) {
          return startFailure(`无法启动 emulator 进程：${launched.error ?? '未知原因'}（命令：${emulatorPath} ${args.join(' ')}）`)
        }

        const entry = {
          avd: record.name,
          serial: serialForPort(port),
          port,
          pid: launched.pid,
          startedAt: Date.now(),
          logPath,
          headless,
        }
        await addEntry(entry)
        logger.debug?.(`android-forge: emulator ${entry.avd} started pid=${entry.pid} ${entry.serial} log=${logPath}${snapshot === '' ? '' : ` snapshot=${snapshot}`}`)

        const runBoot = async control => {
          control.progress(8, `emulator 已拉起（${entry.serial}，端口 ${entry.port}），等待 adb 连接…`)
          const outcome = await waitForBoot({
            entry,
            timeoutMs,
            pollMs,
            signal: control.signal,
            onProgress: (percent, note) => control.progress(percent, note),
          })
          if (!outcome.ok) {
            if (outcome.exited === true) {
              await removeEntries(item => item.serial === entry.serial && item.pid === entry.pid)
            }
            throw new Error(outcome.message)
          }
          control.progress(100, '启动完成')
          return { serial: entry.serial, port: entry.port, booted: true, waitedMs: outcome.waitedMs }
        }

        const task = typeof tasks?.start === 'function'
          ? tasks.start({ kind: 'emulator-start', title: `启动 ${entry.avd}`, run: runBoot })
          : undefined

        if (task === undefined || typeof task.id !== 'string') {
          // No task registry (unit tests): still return the same shape.
          const outcome = await waitForBoot({ entry, timeoutMs, pollMs })
          if (!outcome.ok) {
            if (outcome.exited === true) await removeEntries(item => item.serial === entry.serial && item.pid === entry.pid)
            return { ...startFailure(outcome.message), serial: entry.serial, port: entry.port, pid: entry.pid, logPath: entry.logPath, waitedMs: outcome.waitedMs }
          }
          return {
            ok: true,
            serial: entry.serial,
            port: entry.port,
            pid: entry.pid,
            logPath: entry.logPath,
            booted: true,
            waitedMs: outcome.waitedMs,
            taskId: undefined,
            message: `「${entry.avd}」已启动（${entry.serial}，端口 ${entry.port}，用时 ${formatDuration(outcome.waitedMs)}${snapshotNote}）。`,
          }
        }

        if (!shouldWait) {
          return {
            ok: true,
            serial: entry.serial,
            port: entry.port,
            pid: entry.pid,
            logPath: entry.logPath,
            booted: false,
            waitedMs: 0,
            taskId: task.id,
            message: `已在后台启动「${entry.avd}」（${entry.serial}，端口 ${entry.port}${snapshotNote}）。启动进度看任务 ${task.id} 的日志，完成后可用 android_emulator action=wait。`,
          }
        }

        const view = await tasks.wait(task.id, { timeoutMs: timeoutMs + 30_000 })
        if (view === undefined) {
          return { ...startFailure('后台任务意外丢失了，用 android_emulator action=state 看模拟器状态。'), serial: entry.serial, port: entry.port, pid: entry.pid, logPath: entry.logPath, taskId: task.id }
        }
        if (view.timedOut === true) {
          return {
            ok: false,
            serial: entry.serial,
            port: entry.port,
            pid: entry.pid,
            logPath: entry.logPath,
            booted: false,
            waitedMs: Date.now() - entry.startedAt,
            taskId: task.id,
            message: `等待启动结果超时（任务 ${task.id} 还在后台跑）。稍后用 android_emulator action=wait 或 action=log 查看进度。`,
          }
        }
        if (view.status === 'succeeded') {
          const waitedMs = Number(view.result?.waitedMs ?? 0)
          return {
            ok: true,
            serial: entry.serial,
            port: entry.port,
            pid: entry.pid,
            logPath: entry.logPath,
            booted: true,
            waitedMs,
            taskId: task.id,
            message: `「${entry.avd}」已启动（${entry.serial}，端口 ${entry.port}，用时 ${formatDuration(waitedMs)}${snapshotNote}）。`,
          }
        }
        return {
          ok: false,
          serial: entry.serial,
          port: entry.port,
          pid: entry.pid,
          logPath: entry.logPath,
          booted: false,
          waitedMs: Date.now() - entry.startedAt,
          taskId: task.id,
          message: view.error !== '' ? view.error : (view.message !== '' ? view.message : '启动失败。'),
        }
      })
    },

    /**
     * Stop an emulator. Idempotent: a second call after a stop reports success
     * without touching anything.
     *
     * A tracked emulator is stopped by pid (after `emu kill`). When the AVD is
     * not in the durable state — for example an emulator started by Android
     * Studio — the serial is verified through `adb emu avd name` first, and only
     * `emu kill` is used. A serial that cannot prove it is an emulator console
     * (MuMu's `emulator-5554`) is refused, never killed.
     *
     * @param {{ avd?: string, serial?: string, mode?: 'kill' | 'shutdown' }} input
     * @returns {Promise<{ ok: boolean, message: string, stopped?: boolean }>}
     */
    async stop(input = {}) {
      const avdName = typeof input.avd === 'string' ? input.avd.trim() : ''
      const serial = typeof input.serial === 'string' ? input.serial.trim() : ''
      if (avdName === '' && serial === '') return { ok: false, message: '需要给出 AVD 名称或设备序列号。' }
      const live = await liveEntries()
      const entry = live.find(item => (serial !== '' && item.serial === serial)
        || (avdName !== '' && item.avd.toLowerCase() === avdName.toLowerCase()))
      if (entry === undefined) {
        // Nothing durable says this emulator is ours. That must not make the
        // page's 停止 button dead, so a console-verified emulator may still be
        // stopped — but only through `adb emu kill`, never a pid kill, because
        // the pid was never observed. A serial that cannot prove it is a
        // console (MuMu's emulator-5554) keeps the old "refuse" answer.
        const deviceResult = await safeDevices()
        const connected = new Set(deviceResult.rows.map(row => String(row.serial)))
        const killMode = input.mode === 'shutdown' ? 'shutdown' : 'kill'

        if (serial !== '') {
          if (!connected.has(serial)) {
            return { ok: true, message: `设备 ${serial} 不在 adb 列表里（可能已经停止），无需操作。` }
          }
          const probe = await consoleAvdName(serial)
          if (!probe.ok) {
            return { ok: true, message: `无法确认 ${serial} 是模拟器控制台（可能是 MuMu、LDPlayer 等第三方模拟器），不会停止它。` }
          }
          if (avdName !== '' && probe.name.toLowerCase() !== avdName.toLowerCase()) {
            return { ok: false, message: `序列号 ${serial} 上的模拟器是「${probe.name}」，不是「${avdName}」，不会停止。` }
          }
          return await stopByConsole(serial, probe.name, killMode)
        }

        // Only an `emulator-*` serial can carry an emulator console; probing the
        // list is bounded so a machine with many network devices stays fast.
        const candidates = deviceResult.rows
          .map(row => String(row.serial))
          .filter(value => /^emulator-\d{4,5}$/.test(value))
          .slice(0, 8)
        for (const candidate of candidates) {
          const probe = await consoleAvdName(candidate)
          if (!probe.ok) continue
          if (probe.name.toLowerCase() !== avdName.toLowerCase()) continue
          return await stopByConsole(candidate, probe.name, killMode)
        }

        // No console claims this AVD: keep the documented idempotent answers.
        const envReport = await env.probe()
        const known = (Array.isArray(envReport?.avds) ? envReport.avds : []).some(item => String(item.name).toLowerCase() === avdName.toLowerCase())
        if (!known) return { ok: false, message: `没有找到 AVD「${avdName}」，也没有本插件启动的模拟器在运行。` }
        return { ok: true, message: `AVD「${avdName}」没有正在运行的模拟器（可能已经停止），无需操作。` }
      }

      const mode = input.mode === 'shutdown' ? 'shutdown' : 'kill'
      logger.debug?.(`android-forge: stopping ${entry.avd} (${entry.serial}) mode=${mode}`)
      let graceful = false
      try {
        if (!adbReady()) {
          graceful = false
        } else if (mode === 'shutdown') {
          const result = await adb.shell(entry.serial, ['reboot', '-p'], { timeoutMs: 15_000, mustSucceed: false })
          graceful = result?.ok === true
        } else {
          const result = await adb.emuKill(entry.serial)
          graceful = result?.ok === true
        }
      } catch (error) {
        logger.warn?.(`android-forge: graceful stop of ${entry.serial} failed: ${String(error)}`)
        graceful = false
      }

      let forceKilled = false
      const disappeared = graceful ? await waitForProcessExit(entry.pid, STOP_WAIT_MS) : false
      if (!disappeared) {
        killTree(entry.pid)
        forceKilled = true
        await waitForProcessExit(entry.pid, 10_000)
      }
      await removeEntries(item => item.serial === entry.serial && item.pid === entry.pid)
      return {
        ok: true,
        message: `已停止「${entry.avd}」（${entry.serial}）${forceKilled ? '：emu kill 没有生效，已强制结束进程树' : ''}。`,
      }
    },

    /**
     * Wait for an already-started emulator to finish booting.
     *
     * @param {{ avd?: string, serial?: string, timeoutMs?: number }} input
     * @returns {Promise<{ ok: boolean, serial: string, waitedMs: number, message: string }>}
     */
    async waitReady(input = {}) {
      const avdName = typeof input.avd === 'string' ? input.avd.trim() : ''
      const serial = typeof input.serial === 'string' ? input.serial.trim() : ''
      const live = await liveEntries()
      const entry = live.find(item => (serial !== '' && item.serial === serial)
        || (avdName !== '' && item.avd.toLowerCase() === avdName.toLowerCase()))
        ?? (avdName === '' && serial === '' && live.length === 1 ? live[0] : undefined)
      if (entry === undefined) {
        return { ok: false, serial, waitedMs: 0, message: '没有本插件启动的模拟器在运行（先用 android_emulator action=start 启动一个）。' }
      }
      const settingsSnapshot = await config()
      const timeoutMs = clampInt(input.timeoutMs, 5_000, 1_800_000, settingsSnapshot?.emulator?.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS)
      const outcome = await waitForBoot({ entry, timeoutMs, pollMs: DEFAULT_POLL_MS })
      if (!outcome.ok && outcome.exited === true) {
        await removeEntries(item => item.serial === entry.serial && item.pid === entry.pid)
      }
      if (outcome.ok) {
        return { ok: true, serial: entry.serial, waitedMs: outcome.waitedMs, message: `「${entry.avd}」已经启动完成（${entry.serial}，等待 ${formatDuration(outcome.waitedMs)}）。` }
      }
      return { ok: false, serial: entry.serial, waitedMs: outcome.waitedMs, message: outcome.message }
    },

    /**
     * An AVD's snapshots, read from disk so it also works while stopped.
     *
     * `current` marks the snapshot the running emulator has loaded right now,
     * taken from the console's `avd snapshot get` (emulator 37.3.10 answers
     * with the name, or `(null)` when it cold-booted). With no emulator
     * running nothing is marked current: quickboot picks its snapshot at boot
     * time, so claiming one would be a guess.
     *
     * @param {{ avd?: string, serial?: string }} input
     * @returns {Promise<{
     *   ok: boolean, name: string, path: string,
     *   items: Array<{ name: string, bytes: number, mtimeMs: number, current: boolean }>,
     *   totalBytes?: number, message: string,
     * }>}
     */
    async snapshots(input = {}) {
      const target = await resolveSnapshotTarget(input)
      if (target.ok !== true) return { ok: false, name: target.name, path: '', items: [], message: target.message }
      const listed = await listSnapshots(target.record)
      if (listed.ok !== true) return { ok: false, name: target.name, path: listed.path, items: [], message: listed.message }
      let items = listed.items
      if (target.serial !== '') {
        const loaded = await consoleCurrentSnapshot(target.serial)
        if (loaded !== '') items = items.map(item => ({ ...item, current: item.name === loaded }))
      }
      const stoppedNote = target.serial === ''
        ? '（模拟器没在运行：这些是磁盘上的快照，启动时用 snapshot 指定其中一个即可恢复。）'
        : ''
      return {
        ok: true,
        name: target.name,
        path: listed.path,
        items,
        totalBytes: listed.totalBytes,
        message: `${listed.message}${stoppedNote}`,
      }
    },

    /**
     * Save the running emulator's state under a name.
     *
     * Console command (verified on emulator 37.3.10): `adb -s <serial> emu avd
     * snapshot save <name>`. It blocks until the snapshot is written (~2 s for
     * a 2 GB AVD) and answers `OK`; a refusal prints `KO: …` while still
     * exiting 0, so the reply text decides success.
     *
     * @param {{ avd?: string, serial?: string, name: string, settleMs?: number }} input
     * @returns {Promise<{ ok: boolean, name: string, message: string }>}
     */
    async snapshotSave(input = {}) {
      const validated = validateSnapshotName(input.name)
      if (!validated.ok) return { ok: false, name: validated.name, message: validated.message }
      const name = validated.name
      const target = await resolveSnapshotTarget(input)
      if (target.ok !== true) return { ok: false, name, message: target.message }
      if (target.serial === '') {
        return {
          ok: false,
          name,
          message: `「${target.name}」没有在运行：快照只能在运行中的模拟器上保存。先 android_emulator action=start 启动它，等系统起来再保存。`,
        }
      }
      const reply = await consoleSnapshotCommand(target.serial, ['save', name])
      if (reply.ok !== true) {
        return { ok: false, name, message: `保存快照「${name}」失败：${reply.message}` }
      }
      const settleMs = clampInt(input.settleMs, 0, 60_000, SNAPSHOT_SETTLE_MS)
      const appeared = await waitForSnapshotFolder(target.record, name, true, settleMs)
      return {
        ok: true,
        name,
        message: appeared
          ? `已保存快照「${name}」（${target.name}，${target.serial}）。下次启动可以指定 snapshot=${name} 从它恢复，运行中也可以用 snapshotLoad 直接切回去。`
          : `模拟器报告保存成功，但 ${Math.round(settleMs / 1000)} 秒内没在磁盘上看到 snapshots/${name}：可能还在写，稍后用 snapshots 再看一次。`,
      }
    },

    /**
     * Load a saved snapshot into the running emulator.
     *
     * Console command: `adb -s <serial> emu avd snapshot load <name>`. The RAM
     * restore happens inside the emulator, so after `OK` this waits (bounded)
     * for `sys.boot_completed=1` to come back — a load of a booted snapshot
     * took ~6 s on this machine.
     *
     * @param {{ avd?: string, serial?: string, name: string, waitMs?: number }} input
     * @returns {Promise<{ ok: boolean, name: string, booted?: boolean, message: string }>}
     */
    async snapshotLoad(input = {}) {
      const validated = validateSnapshotName(input.name)
      if (!validated.ok) return { ok: false, name: validated.name, message: validated.message }
      const name = validated.name
      const target = await resolveSnapshotTarget(input)
      if (target.ok !== true) return { ok: false, name, message: target.message }
      if (target.serial === '') {
        return {
          ok: false,
          name,
          message: `「${target.name}」没有在运行：快照只能加载到运行中的模拟器里。先 android_emulator action=start 启动它，再 snapshotLoad。`,
        }
      }
      // The emulator answers a missing snapshot with a warning line and then
      // cold-boots anyway; checking the folder gives a message that names the
      // snapshots that do exist.
      const listed = await listSnapshots(target.record)
      if (listed.ok === true && listed.items.length > 0 && !listed.items.some(item => item.name === name)) {
        return {
          ok: false,
          name,
          message: `「${target.name}」没有名为「${name}」的快照，现有的有：${listed.items.map(item => item.name).join('、')}。`,
        }
      }
      const reply = await consoleSnapshotCommand(target.serial, ['load', name])
      if (reply.ok !== true) return { ok: false, name, message: `加载快照「${name}」失败：${reply.message}` }
      const waitMs = clampInt(input.waitMs, 0, 180_000, 60_000)
      const booted = await waitForSnapshotBoot(target.serial, waitMs)
      return {
        ok: true,
        name,
        booted,
        message: booted
          ? `已从快照「${name}」恢复（${target.name}，${target.serial}），系统已回到快照里的状态。`
          : `模拟器已接受快照「${name}」（${target.name}，${target.serial}），但 ${Math.round(waitMs / 1000)} 秒内还没等到 boot_completed=1；稍后用 android_emulator action=wait 看进度。`,
      }
    },

    /**
     * Delete a snapshot.
     *
     * While running the console does it (`emu avd snapshot delete <name>`, which
     * also accepts the `del` alias); a running emulator owns its snapshot
     * folders, so a console refusal is reported and the files are left alone.
     * A stopped AVD is deleted straight from disk — the only way that works
     * without an emulator.
     *
     * @param {{ avd?: string, serial?: string, name: string, settleMs?: number }} input
     * @returns {Promise<{ ok: boolean, name: string, message: string }>}
     */
    async snapshotDelete(input = {}) {
      const validated = validateSnapshotName(input.name)
      if (!validated.ok) return { ok: false, name: validated.name, message: validated.message }
      const name = validated.name
      const target = await resolveSnapshotTarget(input)
      if (target.ok !== true) return { ok: false, name, message: target.message }
      const warn = DEFAULT_SNAPSHOT_NAMES.has(name.toLowerCase())
        ? '注意：这是快速启动用的默认快照，删掉以后下次启动是冷启动（而且模拟器退出时会重新写一份）。'
        : ''
      const settleMs = clampInt(input.settleMs, 0, 60_000, SNAPSHOT_SETTLE_MS)

      if (target.serial !== '') {
        const reply = await consoleSnapshotCommand(target.serial, ['delete', name])
        if (reply.ok !== true) {
          return {
            ok: false,
            name,
            message: `删除快照「${name}」失败：${reply.message}。模拟器正在运行，它自己管着快照目录，所以没有绕过控制台去删文件。`,
          }
        }
        const gone = await waitForSnapshotFolder(target.record, name, false, settleMs)
        return {
          ok: true,
          name,
          message: `已删除快照「${name}」（${target.name}，${target.serial}）${gone ? '' : '，但磁盘上的目录还没消失（可能正在被模拟器重建）'}。${warn}`.trim(),
        }
      }

      const folder = path.join(target.record.path, SNAPSHOT_DIR, name)
      if (!existsSync(folder)) {
        return { ok: true, name, message: `AVD「${target.name}」没有名为「${name}」的快照（可能已经删掉了）。${warn}`.trim() }
      }
      try {
        await rm(folder, { recursive: true, force: true })
      } catch (error) {
        return {
          ok: false,
          name,
          message: `删除快照目录失败：${oneLine(/** @type {any} */ (error)?.message ?? error, 200)}。文件可能被占用，关掉模拟器/资源管理器再试。`,
        }
      }
      return {
        ok: true,
        name,
        message: `已删除快照「${name}」（${target.name}；模拟器没在运行，直接删的 snapshots/${name}）。${warn}`.trim(),
      }
    },

    /**
     * Read the tail of an emulator log.
     *
     * @param {{ avd?: string, serial?: string, lines?: number }} input
     * @returns {Promise<{ ok: boolean, path: string, text: string, message: string }>}
     */
    async logs(input = {}) {
      const lines = clampInt(input.lines, 1, 2_000, 120)
      const avdName = typeof input.avd === 'string' ? input.avd.trim() : ''
      const serial = typeof input.serial === 'string' ? input.serial.trim() : ''
      const records = await readStateFile()
      const entry = records.find(item => (serial !== '' && item.serial === serial)
        || (avdName !== '' && item.avd.toLowerCase() === avdName.toLowerCase()))
      let file = entry?.logPath ?? ''
      if (file === '' && avdName !== '') file = await newestLogFor(avdName)
      if (file === '') {
        return { ok: false, path: '', text: '', message: '没有找到这个模拟器的日志（可能还没有启动过）。' }
      }
      const raw = await readLogTail(file, lines)
      // The emulator writes ANSI colouring and repeats one IPv6 warning per
      // boot; neither helps a reader of the last N lines.
      const text = stripAnsi(raw)
        .split(/\r?\n/)
        .filter(line => !/^Ignore IPv6 address/i.test(line.trim()))
        .join('\n')
        .trim()
      return { ok: true, path: file, text, message: text === '' ? '日志文件还是空的（或只有可忽略的噪声行）。' : '' }
    },
  }
}


