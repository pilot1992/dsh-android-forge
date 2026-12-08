/**
 * The device file manager: browse, stat, create/remove/rename, and move files
 * between the host and a running Android device — all through `adb`.
 *
 * Both the agent tool and the browser modal (list / download / delete / mkdir /
 * upload) call this module, so every quirk a real device shows lives here once.
 *
 * Four adb behaviours are encoded, because each one silently breaks a naive
 * implementation:
 *
 * 1. **`adb shell` does not quote its arguments.** `adb shell ls -la /a b` is
 *    split by the *device* shell, and a filename containing `;` runs commands
 *    (`adb shell echo '/sdcard/x;id'` really executes `id`). So every path
 *    handed to `adb shell` goes through {@link quoteShellArg}: one argv element
 *    wrapped in single quotes, with `'` → `'\''`. The argv array stays an array
 *    — no shell string is ever assembled here.
 * 2. **`adb shell` translates `\n` to `\r\n`** (the device side runs the
 *    command through its line discipline), while `adb exec-out` returns the
 *    exact bytes. Text is therefore read with `exec-out head -c`.
 * 3. **`exec-out` always exits 0** and prints the command's error to stdout
 *    (`head: /x: No such file or directory`), so a read must validate both the
 *    byte count and that error prefix instead of trusting an exit code.
 * 4. **`ls -la <symlink-to-dir>` prints the link itself, not the contents**
 *    (`/sdcard` is a symlink on current Android), so `list()` retries once with
 *    `-H` (follow command-line symlinks) before believing the answer.
 *
 * Two more facts about the host side:
 * - `adb pull` writes its "1 file pulled" summary to *stderr* and returns 0;
 *   the exit code is the only trustworthy success signal.
 * - `adb pull` of a *directory* whose subtree has non-ASCII names fails on
 *   Windows with `Illegal byte sequence`, so directory pulls are refused with
 *   an explanation instead of half-copying a tree.
 *
 * Every entry point returns `{ ok, … , message }` and never throws: the caller
 * (tool or route) renders the Chinese `message` verbatim.
 *
 * @module dsh-android-forge/lib/files
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { clampInt, formatBytes, oneLine, shortId } from './util.js'

/** Where `list` starts when the caller names no path. */
export const DEFAULT_LIST_PATH = '/sdcard'

/** `readText` returns at most this many bytes by default. */
export const DEFAULT_READ_BYTES = 200_000

/** Hard ceiling for one `readText` call, so a typo cannot read a 4 GB file. */
export const MAX_READ_BYTES = 8_000_000

/** A path longer than this is not a real device path. */
export const MAX_DEVICE_PATH = 4_096

/** Serials longer than this are not real; keeps log lines and argv sane. */
const MAX_SERIAL_CHARS = 200

/** One directory listing: enough for a file browser, bounded for the wire. */
const MAX_LIST_ENTRIES = 2_000

/** Root paths `remove` refuses, whatever `recursive` says. */
const REFUSED_ROOTS = new Set([
  '/',
  '/sdcard',
  '/storage',
  // /sdcard resolves to /storage/emulated/0 on this device; both are the same
  // storage root, so deleting either wipes internal storage.
  '/storage/emulated',
  '/storage/emulated/0',
  '/storage/self',
  '/system',
  '/data',
])

/** Timeouts, sized per operation: a build-tree `rm -rf` is the slow one. */
const LIST_TIMEOUT_MS = 30_000
const STAT_TIMEOUT_MS = 20_000
const DF_TIMEOUT_MS = 20_000
const WRITE_TIMEOUT_MS = 30_000
const REMOVE_TIMEOUT_MS = 120_000
const TRANSFER_TIMEOUT_MS = 300_000
const READ_TIMEOUT_MS = 60_000

/** Type labels for Chinese messages. */
const TYPE_LABELS = { dir: '目录', file: '文件', link: '链接', other: '特殊文件' }

/** English month names `ls -l` prints on GNU userlands. */
const MONTHS = new Map([
  ['Jan', 1], ['Feb', 2], ['Mar', 3], ['Apr', 4], ['May', 5], ['Jun', 6],
  ['Jul', 7], ['Aug', 8], ['Sep', 9], ['Oct', 10], ['Nov', 11], ['Dec', 12],
])

/** `-rw-rw---- 1 u0_a45 media_rw 94888 2026-11-18 16:57 name` */
const LS_LINE = /^([-dlbcps?][rwxsStT-]{9})\s+(\d+|\?)\s+(\S+)\s+(\S+)\s+(.+)$/

/* ------------------------------------------------------------------ quoting */

/**
 * Quote one argv element for the *device* shell.
 *
 * `adb shell` joins its arguments with spaces and hands the line to the device
 * shell unquoted, so the quote has to live inside the element. Single quotes
 * make `;`, `$`, backticks, spaces and `*` literal; a literal `'` is spelled
 * `'\''` (close, escaped quote, reopen).
 *
 * @param {string} value
 * @returns {string}
 */
export function quoteShellArg(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`
}

/** `/<dir>/<name>`, tolerating a root directory. */
function joinDevicePath(dir, name) {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

/** Last path segment of a device path; `/` for the root. */
function baseNameOf(value) {
  const text = String(value ?? '')
  if (text === '/' || text === '') return '/'
  const cut = text.lastIndexOf('/')
  return cut === -1 ? text : text.slice(cut + 1)
}

/** Parent directory of a normalised device path. */
export function parentOfDevicePath(value) {
  const text = String(value ?? '')
  if (text === '' || text === '/') return '/'
  const cut = text.lastIndexOf('/')
  return cut <= 0 ? '/' : text.slice(0, cut)
}

/* -------------------------------------------------------------------- paths */

/**
 * Validate and canonicalise a device path.
 *
 * Accepts only absolute paths, collapses duplicate slashes, resolves `.` and
 * `..` lexically (never above `/`), and drops a trailing slash. Control
 * characters and NUL are rejected outright: they are not valid in a filename,
 * and they are how a shell-injection attempt would smuggle a second command
 * past a listing.
 *
 * @param {unknown} input
 * @returns {{ ok: boolean, path: string, message: string }}
 */
export function normalizeDevicePath(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (raw === '') return { ok: false, path: '', message: '没有给出设备路径。' }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, path: '', message: '设备路径里不能有控制字符或换行。' }
  }
  if (raw.length > MAX_DEVICE_PATH) {
    return { ok: false, path: '', message: `设备路径太长（${raw.length} 字符，上限 ${MAX_DEVICE_PATH}）。` }
  }
  if (!raw.startsWith('/')) {
    return {
      ok: false,
      path: '',
      message: `设备路径必须是绝对路径（以 / 开头），收到的是「${oneLine(raw, 120)}」。相对路径会落到设备上不确定的当前目录。`,
    }
  }
  /** @type {string[]} */
  const segments = []
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return { ok: true, path: segments.length === 0 ? '/' : `/${segments.join('/')}`, message: '' }
}

/**
 * True only when `child` is strictly inside `parent` after normalisation.
 *
 * Used to keep a UI action from escaping the directory it is scoped to: with
 * `parent = '/sdcard'`, `/sdcard/../data/x` normalises to `/data/x` and is
 * therefore not a safe child.
 *
 * @param {unknown} parent
 * @param {unknown} child
 * @returns {boolean}
 */
export function isSafeChild(parent, child) {
  const base = normalizeDevicePath(parent)
  const target = normalizeDevicePath(child)
  if (base.ok !== true || target.ok !== true) return false
  if (target.path === base.path) return false
  if (base.path === '/') return target.path !== '/'
  return target.path.startsWith(`${base.path}/`)
}

/* ------------------------------------------------------------------ parsing */

/** Two-digit zero padding for the normalised mtime shape. */
function pad2(value) {
  return String(value).padStart(2, '0')
}

/**
 * Peel the modification time off the tail of an `ls -l` line.
 *
 * Shapes seen in the wild:
 * - toybox on Android 15: `2026-11-18 16:57` (the normal case here);
 * - GNU recent: `Nov 18 16:57`; GNU old: `Nov 18  2024` (no time at all).
 *
 * The returned `mtime` is always one of the two shapes the contract names:
 * `YYYY-MM-DD HH:MM` when a year is known, `MM-DD HH:MM` otherwise. For the
 * GNU old-file shape the year is known but the time is not, so it is reported
 * as `00:00` — the alternative (an English date string) would leak into the UI.
 *
 * @param {string} rest
 */
function takeMtime(rest) {
  let match = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::\d{2})?\s+(.*)$/.exec(rest)
  if (match !== null) {
    return {
      mtime: `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`,
      mtimeMs: Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5])),
      rest: match[6],
    }
  }
  match = /^(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\s+(.*)$/.exec(rest)
  if (match !== null) {
    // No year: the year-less shape already carries everything there is.
    return { mtime: `${match[1]}-${match[2]} ${match[3]}:${match[4]}`, mtimeMs: 0, rest: match[5] }
  }
  match = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2})\s+(.*)$/.exec(rest)
  if (match !== null) {
    const month = MONTHS.get(match[1])
    if (month !== undefined) {
      return { mtime: `${pad2(month)}-${pad2(Number(match[2]))} ${match[3]}:${match[4]}`, mtimeMs: 0, rest: match[5] }
    }
  }
  match = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{4})\s+(.*)$/.exec(rest)
  if (match !== null) {
    const month = MONTHS.get(match[1])
    if (month !== undefined) {
      return {
        mtime: `${match[3]}-${pad2(month)}-${pad2(Number(match[2]))} 00:00`,
        mtimeMs: Date.UTC(Number(match[3]), month - 1, Number(match[2])),
        rest: match[4],
      }
    }
  }
  return { mtime: '', mtimeMs: 0, rest }
}

/**
 * Parse `ls -la` / `ls -ld` output (toybox or GNU) into entries.
 *
 * Handles the header (`total 32`), `.`/`..` (dropped), symlinks
 * (`name -> target`), names containing spaces, Chinese names, CRLF output,
 * device-node `major, minor` columns, and the time shapes {@link takeMtime}
 * documents.
 *
 * Fields:
 * - `type`: `dir` | `file` | `link` | `other` (device, socket, FIFO);
 * - `size`: human-readable text for display (`formatBytes`), `bytes`: the
 *   number `ls` reported;
 * - `mtime`: normalised device-local wall clock, `mtimeMs`: epoch used for
 *   sorting only (0 when the year is unknown);
 * - `path`: filled only when `ls` echoed an absolute path (i.e. the argument
 *   was a single file or a symlink), otherwise empty;
 * - `linkTarget`: the text after ` -> ` for a symlink, else empty.
 *
 * @param {string} text
 * @returns {Array<{
 *   name: string,
 *   path: string,
 *   type: 'dir' | 'file' | 'link' | 'other',
 *   size: string,
 *   bytes: number,
 *   mtime: string,
 *   mtimeMs: number,
 *   mode: string,
 *   linkTarget: string,
 *   hidden: boolean,
 * }>}
 */
export function parseLsOutput(text) {
  /** @type {ReturnType<typeof parseLsOutput>} */
  const entries = []
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r+$/, '').trimEnd()
    if (line.trim() === '') continue
    // `total 32`, and `ls: /x: Permission denied` diagnostics.
    if (/^total\s+\d+/i.test(line)) continue
    if (/^(?:ls|toybox):\s/.test(line)) continue
    const match = LS_LINE.exec(line)
    if (match === null) continue
    const mode = match[1]
    let rest = match[5]
    // Size, or a device node's `major, minor`.
    let bytes = 0
    const sizeMatch = /^(\d+)(?:,\s*\d+)?\s+(.*)$/.exec(rest)
    if (sizeMatch !== null) {
      bytes = Number(sizeMatch[1])
      rest = sizeMatch[2]
    }
    const time = takeMtime(rest)
    rest = time.rest
    let name = rest.trim()
    if (name === '') continue
    if (name === '.' || name === '..') continue
    let linkTarget = ''
    const arrow = name.indexOf(' -> ')
    if (arrow !== -1) {
      linkTarget = name.slice(arrow + 4)
      name = name.slice(0, arrow)
    }
    // A single file/symlink argument is echoed as the full path.
    let entryPath = ''
    if (name.startsWith('/')) {
      entryPath = name
      name = baseNameOf(name)
    }
    if (name === '') continue
    const type = mode[0] === 'd' ? 'dir' : mode[0] === '-' ? 'file' : mode[0] === 'l' ? 'link' : 'other'
    entries.push({
      name,
      path: entryPath,
      type,
      size: formatBytes(bytes),
      bytes,
      mtime: time.mtime,
      mtimeMs: time.mtimeMs,
      mode,
      linkTarget,
      hidden: name.startsWith('.'),
    })
  }
  return entries
}

/**
 * Parse `df -k <path>` into kilobytes.
 *
 * Verified shape on this device: `Filesystem  1K-blocks  Used  Available  Use%
 * Mounted on` followed by `/dev/fuse  132023748  6515868  118780712  6%
 * /storage/emulated`. The mount point is ignored (it is not the queried path —
 * `/sdcard` reports `/storage/emulated`); only the first numeric row is used.
 *
 * @param {string} text
 * @returns {{ totalKb: number, usedKb: number, freeKb: number }}
 */
export function parseDfOutput(text) {
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    if (/^Filesystem/i.test(line)) continue
    if (/^df:\s/.test(line)) continue
    const parts = line.split(/\s+/)
    if (parts.length < 4) continue
    const totalKb = Number(parts[1])
    const usedKb = Number(parts[2])
    const freeKb = Number(parts[3])
    if (!Number.isFinite(totalKb) || !Number.isFinite(usedKb) || !Number.isFinite(freeKb)) continue
    return { totalKb, usedKb, freeKb }
  }
  return { totalKb: 0, usedKb: 0, freeKb: 0 }
}

/* ------------------------------------------------------------------ messages */

/**
 * Turn an adb diagnostic into one readable Chinese sentence.
 *
 * The raw adb text is always kept (`android_*` tools quote the device's own
 * words so the model can recover the exact command), but the leading phrase
 * says what it means for the operation that was attempted.
 *
 * @param {string} text
 * @param {string} [target]
 */
export function describeAdbFailure(text, target = '') {
  const detail = oneLine(text, 300)
  const label = target === '' ? '目标' : `「${target}」`
  if (detail === '') return `${label}操作失败：adb 没有返回任何信息。`
  if (/No such file or directory|does not exist/i.test(detail)) return `设备上找不到${label}（${detail}）。`
  if (/Permission denied|Operation not permitted/i.test(detail)) return `没有权限访问${label}（${detail}）。`
  if (/Is a directory/i.test(detail)) return `${label}是目录（${detail}）。`
  if (/Not a directory/i.test(detail)) return `${label}不是目录（${detail}）。`
  if (/Read-only file system/i.test(detail)) return `目标分区是只读的，改不了${label}（${detail}）。`
  if (/File exists/i.test(detail)) return `${label}已经存在（${detail}）。`
  if (/Directory not empty/i.test(detail)) return `${label}目录不是空的（${detail}）。`
  if (/Illegal byte sequence/i.test(detail)) {
    return `${label}里有 Windows 处理不了的文件名（${detail}）。这是 adb 在 Windows 上处理非 ASCII 目录名的已知问题。`
  }
  return `${label}操作失败：${detail}`
}

/** First `ls`-style diagnostic line, for a message that has to stay short. */
function firstDiagnostic(...texts) {
  for (const text of texts) {
    for (const line of String(text ?? '').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed !== '') return trimmed
    }
  }
  return ''
}

/* --------------------------------------------------------------- the facade */

/**
 * Create the file manager.
 *
 * @param {{
 *   adb: {
 *     shell: (serial: string, argv: string[], options?: any) => Promise<any>,
 *     run: (args: string[], options?: any) => Promise<any>,
 *   },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   tempDir?: string,
 * }} options
 */
export function createFiles(options) {
  const adb = options.adb
  const logger = options.logger ?? {}
  const tempRoot = typeof options.tempDir === 'string' && options.tempDir.trim() !== ''
    ? path.resolve(options.tempDir.trim())
    : path.join(tmpdir(), 'android-forge-files')
  // One subdirectory per instance: two sessions sharing the default root must
  // not delete each other's in-flight downloads when either calls dispose().
  const instanceDir = path.join(tempRoot, shortId('files'))

  /** Normalise the serial, or an empty string. */
  function serialOf(serial) {
    const text = typeof serial === 'string' ? serial.trim() : ''
    return text.slice(0, MAX_SERIAL_CHARS)
  }

  /**
   * Run one device shell command and never throw.
   *
   * `adb.js` throws (rather than returning `ok: false`) when the adb executable
   * itself is missing, so every call goes through this guard: a file-manager
   * action must render as a message, never as a rejected promise.
   */
  async function shell(serial, argv, runOptions = {}) {
    logger.debug?.(`files: adb -s ${serial} shell ${argv.join(' ')}`)
    try {
      return await adb.shell(serial, argv, {
        timeoutMs: runOptions.timeoutMs ?? STAT_TIMEOUT_MS,
        mustSucceed: false,
        signal: runOptions.signal,
      })
    } catch (error) {
      return { ok: false, code: null, stdout: '', stderr: String(/** @type {any} */ (error)?.message ?? error) }
    }
  }

  /** Run one host-side adb command (`pull`/`push`/`exec-out`) and never throw. */
  async function runAdb(args, runOptions = {}) {
    logger.debug?.(`files: adb -s ${runOptions.serial ?? ''} ${args.join(' ')}`)
    try {
      return await adb.run(args, runOptions)
    } catch (error) {
      return { ok: false, code: null, stdout: '', stderr: String(/** @type {any} */ (error)?.message ?? error) }
    }
  }

  /** Make sure this instance's download directory exists. */
  function ensureInstanceDir() {
    mkdirSync(instanceDir, { recursive: true })
    return instanceDir
  }

  /** Read one path's `ls -ld` line. */
  async function readStat(serial, devicePath, signal) {
    const result = await shell(serial, ['ls', '-ld', quoteShellArg(devicePath)], {
      timeoutMs: STAT_TIMEOUT_MS,
      signal,
    })
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    if (result.ok !== true) {
      return { ok: false, entry: undefined, message: describeAdbFailure(text, devicePath) }
    }
    const entries = parseLsOutput(result.stdout)
    if (entries.length === 0) {
      const detail = firstDiagnostic(result.stderr, result.stdout)
      return {
        ok: false,
        entry: undefined,
        message: `读不出「${devicePath}」的信息${detail === '' ? '（设备只返回了空内容）' : `（${detail}）`}。`,
      }
    }
    const entry = { ...entries[0], name: baseNameOf(devicePath), path: devicePath }
    return { ok: true, entry, message: '' }
  }

  /** `df -k` for one path. */
  async function readSpace(serial, devicePath, signal) {
    const result = await shell(serial, ['df', '-k', quoteShellArg(devicePath)], {
      timeoutMs: DF_TIMEOUT_MS,
      signal,
    })
    if (result.ok !== true) {
      return {
        ok: false,
        totalKb: 0,
        usedKb: 0,
        freeKb: 0,
        message: describeAdbFailure(`${result.stderr ?? ''}\n${result.stdout ?? ''}`, devicePath),
      }
    }
    const parsed = parseDfOutput(result.stdout)
    if (parsed.totalKb === 0 && parsed.freeKb === 0) {
      return { ok: false, totalKb: 0, usedKb: 0, freeKb: 0, message: `读不出「${devicePath}」所在分区的剩余空间。` }
    }
    const usedPercent = parsed.totalKb > 0 ? Math.round((parsed.usedKb / parsed.totalKb) * 100) : 0
    return {
      ...parsed,
      ok: true,
      message: `共 ${formatBytes(parsed.totalKb * 1024)}，已用 ${usedPercent}%，剩余 ${formatBytes(parsed.freeKb * 1024)}。`,
    }
  }

  /** Sort directories first, then by name (natural order, so `10` > `9`). */
  function compareEntries(left, right) {
    const rank = entry => (entry.type === 'dir' ? 0 : 1)
    if (rank(left) !== rank(right)) return rank(left) - rank(right)
    return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
  }

  /* ---------------------------------------------------------------- methods */

  /**
   * List one directory.
   *
   * `space` is included whenever `df -k` answered, because the browser modal
   * shows a free-space line while browsing; it is `ok: false` (with zeros) when
   * the device did not answer, so the caller never has to branch on its
   * presence.
   *
   * @param {{ serial: string, path?: string, showHidden?: boolean, signal?: AbortSignal }} listOptions
   */
  async function list(listOptions = {}) {
    const serial = serialOf(listOptions.serial)
    if (serial === '') {
      return {
        ok: false,
        path: '',
        parent: '',
        entries: [],
        count: 0,
        space: { ok: false, totalKb: 0, usedKb: 0, freeKb: 0, message: '没有指定设备。' },
        message: '没有指定设备。请传入 serial（例如 emulator-5554）。',
      }
    }
    const normalized = normalizeDevicePath(listOptions.path ?? DEFAULT_LIST_PATH)
    if (normalized.ok !== true) {
      return {
        ok: false,
        path: '',
        parent: '',
        entries: [],
        count: 0,
        space: { ok: false, totalKb: 0, usedKb: 0, freeKb: 0, message: normalized.message },
        message: normalized.message,
      }
    }
    const devicePath = normalized.path
    const signal = listOptions.signal
    // `df` runs alongside `ls`: it is independent, and the listing is the slow half.
    const spacePromise = readSpace(serial, devicePath, signal)
    const result = await shell(serial, ['ls', '-la', quoteShellArg(devicePath)], {
      timeoutMs: LIST_TIMEOUT_MS,
      signal,
    })
    let space = await spacePromise
    if (result.ok !== true) {
      const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      return {
        ok: false,
        path: devicePath,
        parent: parentOfDevicePath(devicePath),
        entries: [],
        count: 0,
        space,
        message: `列不出「${devicePath}」：${describeAdbFailure(text, devicePath)}`,
      }
    }
    let entries = parseLsOutput(result.stdout)
    // /sdcard is a symlink to a directory: plain `ls -la` prints the link itself.
    if (entries.length === 1 && entries[0].type === 'link' && entries[0].path === devicePath) {
      const followed = await shell(serial, ['ls', '-laH', quoteShellArg(devicePath)], {
        timeoutMs: LIST_TIMEOUT_MS,
        signal,
      })
      if (followed.ok === true) {
        entries = parseLsOutput(followed.stdout)
      } else {
        const link = entries[0]
        return {
          ok: false,
          path: devicePath,
          parent: parentOfDevicePath(devicePath),
          entries: [],
          count: 0,
          space,
          message: `「${devicePath}」是一个链接，指向 ${link.linkTarget || '未知目标'}，但列不出它的内容：`
            + describeAdbFailure(`${followed.stderr ?? ''}\n${followed.stdout ?? ''}`, link.linkTarget || devicePath),
        }
      }
    }
    // The path itself was a file: `ls -la <file>` echoes just that file.
    if (entries.length === 1 && entries[0].path === devicePath && entries[0].type !== 'dir') {
      return {
        ok: false,
        path: devicePath,
        parent: parentOfDevicePath(devicePath),
        entries: [],
        count: 0,
        space,
        message: `「${devicePath}」是${TYPE_LABELS[entries[0].type] ?? '文件'}，不是目录。要读它的信息用 stat。`,
      }
    }
    const hiddenCount = entries.filter(entry => entry.hidden).length
    // Children are listed by basename; give each one its full device path so a
    // UI never has to join paths itself (and cannot join them wrongly).
    entries = entries.map(entry => (entry.path === '' ? { ...entry, path: joinDevicePath(devicePath, entry.name) } : entry))
    if (listOptions.showHidden === false) entries = entries.filter(entry => entry.hidden !== true)
    entries.sort(compareEntries)
    const truncated = entries.length > MAX_LIST_ENTRIES
    if (truncated) entries = entries.slice(0, MAX_LIST_ENTRIES)
    const dirs = entries.filter(entry => entry.type === 'dir').length
    const rest = entries.length - dirs
    const parts = [`列出「${devicePath}」：${entries.length} 个条目（${dirs} 个目录，${rest} 个文件/链接）`]
    if (truncated) parts.push(`（目录里还有更多条目，只返回前 ${MAX_LIST_ENTRIES} 个）`)
    if (listOptions.showHidden === false && hiddenCount > 0) parts.push(`已隐藏 ${hiddenCount} 个隐藏条目`)
    return {
      ok: true,
      path: devicePath,
      parent: parentOfDevicePath(devicePath),
      entries,
      count: entries.length,
      truncated,
      hiddenCount,
      space,
      message: `${parts.join('；')}。`,
    }
  }

  /**
   * Read one path's metadata (`ls -ld`).
   *
   * @param {{ serial: string, path: string, signal?: AbortSignal }} statOptions
   */
  async function stat(statOptions = {}) {
    const serial = serialOf(statOptions.serial)
    if (serial === '') return { ok: false, entry: null, message: '没有指定设备。请传入 serial。' }
    const normalized = normalizeDevicePath(statOptions.path)
    if (normalized.ok !== true) return { ok: false, entry: null, message: normalized.message }
    const info = await readStat(serial, normalized.path, statOptions.signal)
    if (info.ok !== true) return { ok: false, entry: null, message: info.message }
    const entry = info.entry
    const link = entry.type === 'link' && entry.linkTarget !== '' ? `，指向 ${entry.linkTarget}` : ''
    return {
      ok: true,
      entry,
      message: `「${entry.name}」是${TYPE_LABELS[entry.type] ?? '文件'}，大小 ${entry.size}（${entry.bytes} 字节），`
        + `修改时间 ${entry.mtime === '' ? '未知' : entry.mtime}${link}。`,
    }
  }

  /**
   * Create a directory, including missing parents.
   *
   * Existing state is checked first so the answer is honest: an already-present
   * directory is a success with `created: false`, while a same-named *file* is
   * a refusal (mkdiring over it would be a silent surprise).
   *
   * @param {{ serial: string, path: string, signal?: AbortSignal }} mkdirOptions
   */
  async function mkdir(mkdirOptions = {}) {
    const serial = serialOf(mkdirOptions.serial)
    if (serial === '') return { ok: false, path: '', created: false, message: '没有指定设备。请传入 serial。' }
    const normalized = normalizeDevicePath(mkdirOptions.path)
    if (normalized.ok !== true) return { ok: false, path: '', created: false, message: normalized.message }
    const devicePath = normalized.path
    if (devicePath === '/') {
      return { ok: false, path: devicePath, created: false, message: '不能把根目录当新目录创建。' }
    }
    const existing = await readStat(serial, devicePath, mkdirOptions.signal)
    if (existing.ok === true) {
      if (existing.entry.type === 'dir') {
        return { ok: true, path: devicePath, created: false, message: `目录已经存在：${devicePath}` }
      }
      return {
        ok: false,
        path: devicePath,
        created: false,
        message: `「${devicePath}」已经存在，而且不是目录（${TYPE_LABELS[existing.entry.type] ?? '文件'}），不能再建同名目录。`,
      }
    }
    const result = await shell(serial, ['mkdir', '-p', quoteShellArg(devicePath)], {
      timeoutMs: WRITE_TIMEOUT_MS,
      signal: mkdirOptions.signal,
    })
    if (result.ok !== true) {
      return {
        ok: false,
        path: devicePath,
        created: false,
        message: `建目录失败：${describeAdbFailure(`${result.stderr ?? ''}\n${result.stdout ?? ''}`, devicePath)}`,
      }
    }
    return { ok: true, path: devicePath, created: true, message: `已创建目录：${devicePath}` }
  }

  /**
   * Delete one path.
   *
   * `rm -rf` is used only when `recursive` is true. Storage roots are refused
   * outright, whatever the caller says: `/` and the four filesystems an Android
   * device cannot grow back.
   *
   * @param {{ serial: string, path: string, recursive?: boolean, signal?: AbortSignal }} removeOptions
   */
  async function remove(removeOptions = {}) {
    const serial = serialOf(removeOptions.serial)
    if (serial === '') return { ok: false, path: '', recursive: false, message: '没有指定设备。请传入 serial。' }
    const normalized = normalizeDevicePath(removeOptions.path)
    if (normalized.ok !== true) {
      return { ok: false, path: '', recursive: removeOptions.recursive === true, message: normalized.message }
    }
    const devicePath = normalized.path
    const recursive = removeOptions.recursive === true
    if (REFUSED_ROOTS.has(devicePath)) {
      return {
        ok: false,
        path: devicePath,
        recursive,
        message: `拒绝删除「${devicePath}」：这是系统或存储的根目录，删掉以后设备没法恢复。`,
      }
    }
    const argv = recursive ? ['rm', '-rf', quoteShellArg(devicePath)] : ['rm', '-f', quoteShellArg(devicePath)]
    // `rm -f` exits 0 for a path that is not there; a delete that removes
    // nothing must not be reported as success.
    const probe = await readStat(serial, devicePath, removeOptions.signal)
    if (probe.ok !== true) {
      return { ok: false, path: devicePath, recursive, message: `删除失败：${probe.message}` }
    }
    let result = await shell(serial, argv, { timeoutMs: REMOVE_TIMEOUT_MS, signal: removeOptions.signal })
    if (result.ok !== true && /Text file busy/i.test(`${result.stderr ?? ''}\n${result.stdout ?? ''}`)) {
      // FUSE storage (MuMu and some emulators) briefly reports "Text file busy"
      // for a directory that was just renamed or created. One short retry plus
      // `rmdir` for the empty case turns that into a success.
      await new Promise(resolve => setTimeout(resolve, 500))
      result = await shell(serial, argv, { timeoutMs: REMOVE_TIMEOUT_MS, signal: removeOptions.signal })
      if (result.ok !== true) {
        const rmdir = await shell(serial, ['rmdir', quoteShellArg(devicePath)], { timeoutMs: REMOVE_TIMEOUT_MS, signal: removeOptions.signal })
        if (rmdir.ok === true) {
          return { ok: true, path: devicePath, recursive, message: `已删除空目录：${devicePath}` }
        }
      }
    }
    if (result.ok !== true) {
      const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      if (!recursive && /Is a directory/i.test(text)) {
        return {
          ok: false,
          path: devicePath,
          recursive,
          message: `「${devicePath}」是目录，不能只删一层；要连里面的内容一起删请传 recursive: true。`,
        }
      }
      return {
        ok: false,
        path: devicePath,
        recursive,
        message: `删除失败：${describeAdbFailure(text, devicePath)}`,
      }
    }
    return {
      ok: true,
      path: devicePath,
      recursive,
      message: recursive ? `已递归删除：${devicePath}` : `已删除：${devicePath}`,
    }
  }

  /**
   * Rename (move) one path.
   *
   * `mv` is POSIX-shaped: a destination that is an existing *directory* would
   * receive the source inside it, and an existing *file* would be replaced.
   * Both are surprises in a file browser, so an existing destination is refused
   * unless `overwrite: true` is passed explicitly.
   *
   * @param {{ serial: string, from: string, to: string, overwrite?: boolean, signal?: AbortSignal }} renameOptions
   */
  async function rename(renameOptions = {}) {
    const serial = serialOf(renameOptions.serial)
    if (serial === '') return { ok: false, from: '', to: '', message: '没有指定设备。请传入 serial。' }
    const from = normalizeDevicePath(renameOptions.from)
    if (from.ok !== true) return { ok: false, from: '', to: '', message: `源路径：${from.message}` }
    const to = normalizeDevicePath(renameOptions.to)
    if (to.ok !== true) return { ok: false, from: from.path, to: '', message: `目标路径：${to.message}` }
    if (from.path === to.path) {
      return { ok: false, from: from.path, to: to.path, message: `源和目标相同：${from.path}` }
    }
    const overwrite = renameOptions.overwrite === true
    const target = await readStat(serial, to.path, renameOptions.signal)
    if (target.ok === true) {
      if (target.entry.type === 'dir') {
        return {
          ok: false,
          from: from.path,
          to: to.path,
          message: `目标「${to.path}」已经是一个目录；mv 会把源移进这个目录里，所以拒绝了。请换一个名字。`,
        }
      }
      if (!overwrite) {
        return {
          ok: false,
          from: from.path,
          to: to.path,
          message: `目标「${to.path}」已经存在（${TYPE_LABELS[target.entry.type] ?? '文件'}）；要覆盖请传 overwrite: true。`,
        }
      }
    }
    const result = await shell(serial, ['mv', quoteShellArg(from.path), quoteShellArg(to.path)], {
      timeoutMs: WRITE_TIMEOUT_MS,
      signal: renameOptions.signal,
    })
    if (result.ok !== true) {
      return {
        ok: false,
        from: from.path,
        to: to.path,
        message: `重命名失败：${describeAdbFailure(`${result.stderr ?? ''}\n${result.stdout ?? ''}`, from.path)}`,
      }
    }
    return { ok: true, from: from.path, to: to.path, message: `已重命名：${from.path} → ${to.path}` }
  }

  /**
   * Copy one file from the device to this machine.
   *
   * The device side is stat'ed first, so "not found", "is a directory" and a
   * truncated transfer all get their own sentence instead of a raw adb message.
   * Size equality is the integrity check; a zero-byte file is accepted as long
   * as the device says it is zero bytes and the local file exists.
   *
   * @param {{ serial: string, remote: string, localPath: string, signal?: AbortSignal }} pullOptions
   */
  async function pull(pullOptions = {}) {
    const serial = serialOf(pullOptions.serial)
    if (serial === '') return { ok: false, path: '', bytes: 0, message: '没有指定设备。请传入 serial。' }
    const remote = normalizeDevicePath(pullOptions.remote)
    if (remote.ok !== true) return { ok: false, path: '', bytes: 0, message: remote.message }
    const localInput = typeof pullOptions.localPath === 'string' ? pullOptions.localPath.trim() : ''
    if (localInput === '') return { ok: false, path: '', bytes: 0, message: '没有给出本机保存路径。' }
    const localPath = path.resolve(localInput)
    const info = await readStat(serial, remote.path, pullOptions.signal)
    if (info.ok !== true) return { ok: false, path: '', bytes: 0, message: info.message }
    if (info.entry.type === 'dir') {
      return {
        ok: false,
        path: '',
        bytes: 0,
        message: `「${remote.path}」是目录，不能当成一个文件下载。`
          + 'Windows 上的 adb 递归下载遇到非 ASCII 目录名会报 Illegal byte sequence，所以要逐个下载文件（或先在设备上打包成 zip）。',
      }
    }
    try {
      mkdirSync(path.dirname(localPath), { recursive: true })
    } catch (error) {
      return {
        ok: false,
        path: '',
        bytes: 0,
        message: `建不了本机目录「${path.dirname(localPath)}」：${String(/** @type {any} */ (error)?.message ?? error)}`,
      }
    }
    const result = await runAdb(['pull', remote.path, localPath], {
      serial,
      timeoutMs: TRANSFER_TIMEOUT_MS,
      mustSucceed: false,
      signal: pullOptions.signal,
    })
    if (result.ok !== true) {
      const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      return {
        ok: false,
        path: '',
        bytes: 0,
        message: `下载失败：${describeAdbFailure(text, remote.path)}`,
      }
    }
    let stats
    try {
      stats = statSync(localPath)
    } catch {
      return {
        ok: false,
        path: localPath,
        bytes: 0,
        message: `adb 报告下载成功，但本机没有生成「${localPath}」。`,
      }
    }
    if (stats.isDirectory()) {
      return {
        ok: false,
        path: localPath,
        bytes: 0,
        message: `本机路径「${localPath}」是一个目录，请给一个文件名。`,
      }
    }
    // A symlink's ls size is the link text, not the target's payload.
    if (info.entry.type === 'file' && info.entry.bytes !== stats.size) {
      return {
        ok: false,
        path: localPath,
        bytes: stats.size,
        message: `下载不完整：设备上是 ${info.entry.bytes} 字节，本机上只有 ${stats.size} 字节。`,
      }
    }
    return {
      ok: true,
      path: localPath,
      bytes: stats.size,
      remote: remote.path,
      message: `已下载「${remote.path}」→ ${localPath}（${formatBytes(stats.size)}）。`,
    }
  }

  /**
   * Copy one host file onto the device.
   *
   * If the destination is an existing directory adb pushes *into* it, so the
   * reported `path` is the file's real location. The remote size is read back
   * and compared: "1 file pushed" alone has been wrong before.
   *
   * @param {{ serial: string, local: string, remotePath: string, signal?: AbortSignal }} pushOptions
   */
  async function push(pushOptions = {}) {
    const serial = serialOf(pushOptions.serial)
    if (serial === '') return { ok: false, path: '', bytes: 0, message: '没有指定设备。请传入 serial。' }
    const localInput = typeof pushOptions.local === 'string' ? pushOptions.local.trim() : ''
    if (localInput === '') return { ok: false, path: '', bytes: 0, message: '没有给出本机文件路径。' }
    const localPath = path.resolve(localInput)
    let stats
    try {
      stats = statSync(localPath)
    } catch {
      return { ok: false, path: '', bytes: 0, message: `本机上找不到要推送的文件：${localPath}` }
    }
    if (!stats.isFile()) {
      return {
        ok: false,
        path: '',
        bytes: 0,
        message: `只能推送单个文件：「${localPath}」是目录，请先在设备或本机打包。`,
      }
    }
    const remote = normalizeDevicePath(pushOptions.remotePath)
    if (remote.ok !== true) return { ok: false, path: '', bytes: 0, message: remote.message }
    const result = await runAdb(['push', localPath, remote.path], {
      serial,
      timeoutMs: TRANSFER_TIMEOUT_MS,
      mustSucceed: false,
      signal: pushOptions.signal,
    })
    if (result.ok !== true) {
      const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      return { ok: false, path: '', bytes: 0, message: `上传失败：${describeAdbFailure(text, remote.path)}` }
    }
    // adb push into a directory keeps the local basename; find the real target.
    let finalPath = remote.path
    const after = await readStat(serial, remote.path, pushOptions.signal)
    if (after.ok === true && after.entry.type === 'dir') {
      finalPath = joinDevicePath(remote.path, path.basename(localPath))
    }
    const written = await readStat(serial, finalPath, pushOptions.signal)
    if (written.ok !== true) {
      return {
        ok: false,
        path: finalPath,
        bytes: 0,
        message: `adb 报告上传成功，但设备上找不到「${finalPath}」：${written.message}`,
      }
    }
    if (written.entry.type === 'file' && written.entry.bytes !== stats.size) {
      return {
        ok: false,
        path: finalPath,
        bytes: written.entry.bytes,
        message: `上传不完整：本机 ${stats.size} 字节，设备上只有 ${written.entry.bytes} 字节。`,
      }
    }
    return {
      ok: true,
      path: finalPath,
      bytes: stats.size,
      local: localPath,
      message: `已上传「${localPath}」→ ${finalPath}（${formatBytes(stats.size)}）。`,
    }
  }

  /** Keep a host-side download name free of separators and control characters. */
  function sanitizeLocalName(value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (raw === '') return ''
    const cleaned = raw
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|]+/g, '-')
      // Leading dots/dashes make a surprising file (and `.`/`..` are unsafe).
      .replace(/^[.\s-]+/, '')
      .trim()
    if (cleaned === '') return ''
    if (cleaned.length <= 80) return cleaned
    const dot = cleaned.lastIndexOf('.')
    if (dot > 0 && cleaned.length - dot <= 12) {
      return `${cleaned.slice(0, 80 - (cleaned.length - dot))}${cleaned.slice(dot)}`
    }
    return cleaned.slice(0, 80)
  }

  /**
   * Pull a file into this instance's temp directory, for streaming to a client.
   *
   * `cleanup()` is always a function (a no-op when the pull failed), so a route
   * can call it in a `finally` block without branching.
   *
   * @param {{ serial: string, remote: string, nameHint?: string, signal?: AbortSignal }} tempOptions
   */
  async function pullToTemp(tempOptions = {}) {
    const normalised = normalizeDevicePath(tempOptions.remote)
    if (normalised.ok !== true) {
      return { ok: false, path: '', bytes: 0, remote: '', cleanup: () => {}, message: normalised.message }
    }
    let target = ''
    try {
      ensureInstanceDir()
      const hint = sanitizeLocalName(tempOptions.nameHint)
      const fallback = sanitizeLocalName(baseNameOf(normalised.path)) || 'download'
      target = path.join(instanceDir, `${shortId('f')}-${hint === '' ? fallback : hint}`)
    } catch (error) {
      return {
        ok: false,
        path: '',
        bytes: 0,
        remote: normalised.path,
        cleanup: () => {},
        message: `建不了临时目录「${instanceDir}」：${String(/** @type {any} */ (error)?.message ?? error)}`,
      }
    }
    const pulled = await pull({
      serial: tempOptions.serial,
      remote: normalised.path,
      localPath: target,
      signal: tempOptions.signal,
    })
    if (pulled.ok !== true) {
      return { ok: false, path: '', bytes: 0, remote: normalised.path, cleanup: () => {}, message: pulled.message }
    }
    return {
      ok: true,
      path: target,
      bytes: pulled.bytes,
      remote: normalised.path,
      cleanup() {
        try {
          rmSync(target, { force: true })
        } catch {
          /* a leftover temp file must not fail the request */
        }
      },
      message: pulled.message,
    }
  }

  /**
   * Read a small text file into memory.
   *
   * Bytes come from `adb exec-out head -c`, so line endings survive untouched
   * (`adb shell` would turn every LF into CRLF). `head` runs at most one byte
   * past the limit, which is exactly what makes `truncated` exact.
   *
   * @param {{ serial: string, path: string, maxBytes?: number, signal?: AbortSignal }} readOptions
   */
  async function readText(readOptions = {}) {
    const serial = serialOf(readOptions.serial)
    if (serial === '') return { ok: false, text: '', truncated: false, bytes: 0, message: '没有指定设备。请传入 serial。' }
    const normalized = normalizeDevicePath(readOptions.path)
    if (normalized.ok !== true) {
      return { ok: false, text: '', truncated: false, bytes: 0, message: normalized.message }
    }
    const limit = clampInt(readOptions.maxBytes, 1, MAX_READ_BYTES, DEFAULT_READ_BYTES)
    /** @type {Buffer[]} */
    const chunks = []
    const result = await runAdb(['exec-out', 'head', '-c', String(limit + 1), normalized.path], {
      serial,
      timeoutMs: READ_TIMEOUT_MS,
      mustSucceed: false,
      // `raw` keeps the bytes untouched; the text accumulator is not used.
      raw: true,
      maxOutputChars: 64,
      signal: readOptions.signal,
      onStdoutBuffer: chunk => chunks.push(chunk),
    })
    const buffer = Buffer.concat(chunks)
    if (result.cancelled === true) {
      return { ok: false, text: '', truncated: false, bytes: 0, message: '读取已取消。' }
    }
    if (result.timedOut === true) {
      return { ok: false, text: '', truncated: false, bytes: 0, message: `读「${normalized.path}」超时。` }
    }
    // exec-out always exits 0; the command's own error arrives on stdout.
    const head = buffer.subarray(0, 512).toString('utf8')
    if (result.ok !== true) {
      // The adb executable itself failed (missing SDK, device gone, timeout).
      return {
        ok: false,
        text: '',
        truncated: false,
        bytes: buffer.length,
        message: describeAdbFailure(firstDiagnostic(result.stderr, result.stdout), normalized.path),
      }
    }
    if (/^(?:head|cat|toybox):\s/.test(head)
      && /No such file|Permission denied|Is a directory|Not a directory|Invalid argument/i.test(head)) {
      return {
        ok: false,
        text: '',
        truncated: false,
        bytes: 0,
        message: describeAdbFailure(firstDiagnostic(head), normalized.path),
      }
    }
    if (buffer.includes(0)) {
      return {
        ok: false,
        text: '',
        truncated: false,
        bytes: buffer.length,
        binary: true,
        message: `「${normalized.path}」是二进制文件（含 NUL 字节），不能当文本读。要拿到它请用 pull / 下载。`,
      }
    }
    const truncated = buffer.length > limit
    const slice = truncated ? buffer.subarray(0, limit) : buffer
    let text = slice.toString('utf8')
    if (truncated && text.endsWith('\uFFFD')) text = text.slice(0, -1)
    const invalid = text.includes('\uFFFD')
    const parts = [`读了「${normalized.path}」${text.length} 个字符`]
    if (truncated) parts.push(`（文件比 ${formatBytes(limit)} 大，只返回前 ${formatBytes(limit)}）`)
    if (invalid) parts.push('（内容不是合法 UTF-8，可能有乱码）')
    return {
      ok: true,
      text,
      truncated,
      bytes: buffer.length,
      invalid,
      message: `${parts.join('，')}。`,
    }
  }

  /**
   * Free space of the filesystem behind one path (`df -k`).
   *
   * @param {{ serial: string, path?: string, signal?: AbortSignal }} spaceOptions
   */
  async function space(spaceOptions = {}) {
    const serial = serialOf(spaceOptions.serial)
    if (serial === '') return { ok: false, totalKb: 0, usedKb: 0, freeKb: 0, message: '没有指定设备。请传入 serial。' }
    const normalized = normalizeDevicePath(spaceOptions.path ?? DEFAULT_LIST_PATH)
    if (normalized.ok !== true) {
      return { ok: false, totalKb: 0, usedKb: 0, freeKb: 0, message: normalized.message }
    }
    return await readSpace(serial, normalized.path, spaceOptions.signal)
  }

  /** Remove this instance's temp directory (a later pullToTemp recreates it). */
  function dispose() {
    try {
      rmSync(instanceDir, { recursive: true, force: true })
    } catch (error) {
      logger.warn?.(`files: could not remove temp dir: ${String(/** @type {any} */ (error)?.message ?? error)}`)
    }
    try {
      // Only drop the shared root once nothing else is using it.
      if (existsSync(tempRoot) && readdirSync(tempRoot).length === 0) rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      /* the shared root may be in use; leaving it is harmless */
    }
    logger.debug?.(`files: temp dir removed (${instanceDir})`)
  }

  return { list, stat, mkdir, remove, rename, pull, push, pullToTemp, readText, space, dispose }
}
