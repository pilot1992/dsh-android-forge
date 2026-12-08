/**
 * Performance sampling, continuous monitoring sessions, reports, and traces.
 *
 * The tuning loop this module serves is: take a snapshot, watch the app for a
 * while, change something, watch again, and compare. All of that reads the same
 * handful of device data sources, and every one of them is an unversioned text
 * dump whose layout differs between Android releases, OEM builds, and even
 * between `dumpsys` invocations (a process with no CPU usage is missing from
 * `cpuinfo`; a stopped app makes `gfxinfo` print `No process found`). So the
 * parsers here are written defensively: they never throw, they return a
 * complete zero-filled shape for a missing section, and the caller records a
 * Chinese `note` instead of failing the whole snapshot.
 *
 * Three layers live here:
 *
 * - pure parsers (`parseGfxInfo`, `parseMemInfo`, …) so the text formats can be
 *   tested against real device output without a device attached;
 * - sampling helpers (`summarizeSamples`, `toCsv`) that turn a series of small
 *   numeric samples into the numbers and the file a report needs;
 * - the session machinery (`startMonitor`/`stopMonitor`) built on the task
 *   registry, plus `snapshot`, `report`, `compare`, and `trace`.
 *
 * Samples are deliberately *small plain objects of numbers*: a monitoring run
 * can collect thousands of them, and keeping raw `dumpsys` text out of the
 * session is what makes that affordable.
 *
 * @module dsh-android-forge/lib/perf
 */

import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { clampInt, cleanJson, formatBytes, formatDuration, oneLine, shortId, sleep } from './util.js'

/** Sessions that may sample at the same time; each one owns a task and a device. */
const MAX_SESSIONS = 3

/** Finished sessions kept for later reports; the oldest are dropped beyond this. */
const MAX_SESSIONS_KEPT = 40

/** Hard ceiling for `maxSamples`, so a forgotten session cannot eat memory. */
const MAX_SAMPLES_LIMIT = 20_000

/** One snapshot probe must answer within this, or the device is wedged. */
const PROBE_TIMEOUT_MS = 8_000

/** Cheap per-tick reads (procfs, part of a monitoring sample). */
const QUICK_PROBE_TIMEOUT_MS = 5_000

/** Longest a monitoring run may be asked to last. */
const MAX_MONITOR_DURATION_MS = 6 * 60 * 60 * 1000

/** Default monitoring sample ceiling: one hour at one sample per second. */
const DEFAULT_MAX_SAMPLES = 3_600

/** How many points `report` returns; the CSV always keeps every sample. */
const REPORT_SAMPLE_POINTS = 300

/** USER_HZ for `/proc/<pid>/stat`; Android is built with 100 everywhere. */
const CLOCK_TICKS_PER_SECOND = 100

/** Window used for the "right now" frame rate on top of the whole frame buffer. */
const RECENT_FPS_WINDOW_MS = 2_000

/** Trace length bounds, matching perfetto's practical foreground window. */
const TRACE_MIN_SECONDS = 3
const TRACE_MAX_SECONDS = 60

/** Trace data sources that are useful for an app performance question. */
const TRACE_CATEGORIES = Object.freeze([
  'sched', 'freq', 'idle', 'am', 'wm', 'gfx', 'view', 'binder_driver', 'hal', 'dalvik', 'input', 'res', 'memory',
])

/** Perfetto writes traces here when the shell user cannot use /data/local/tmp. */
const REMOTE_TRACE_DIR = '/data/misc/perfetto-traces'

/** Column order of the exported CSV, and of one sample object. */
export const CSV_COLUMNS = Object.freeze([
  'ts',
  'elapsedSec',
  'cpuPercentApp',
  'cpuPercentSystem',
  'pssKbApp',
  'rssKbApp',
  'javaHeapKbApp',
  'nativeHeapKbApp',
  'graphicsKbApp',
  'jankPercent',
  'totalFrames',
  'recentFps',
  'p90Ms',
  'thermalStatus',
  'batteryTempC',
  'batteryLevel',
  'systemFreeKb',
  'dataFreeKb',
  'load1',
])

/** Android thermal status levels, index = `ThermalStatus` value. */
const THERMAL_LABELS = Object.freeze([
  '正常（无节流）',
  '轻度节流',
  '中度节流',
  '严重节流',
  '危急',
  '非常严重',
  '即将关机',
])

/** A zero-filled app memory reading, used when nothing could be parsed. */
const EMPTY_MEMORY = Object.freeze({
  pid: 0,
  package: '',
  pssKb: 0,
  rssKb: 0,
  privateDirtyKb: 0,
  swapKb: 0,
  javaHeapKb: 0,
  nativeHeapKb: 0,
  graphicsKb: 0,
  codeKb: 0,
  stackKb: 0,
  totalPssKb: 0,
  totalRssKb: 0,
  rows: Object.freeze([]),
})

/** A zero-filled gfxinfo reading. */
const EMPTY_GFX = Object.freeze({
  totalFrames: 0,
  jankyFrames: 0,
  jankPercent: 0,
  p50: 0,
  p90: 0,
  p95: 0,
  p99: 0,
  legacyJanky: 0,
  missedVsync: 0,
  slowUiThread: 0,
  frameDeadlineMissed: 0,
  slowDrawCommands: 0,
  sinceUptimeSec: 0,
})

/** A zero-filled battery reading. */
const EMPTY_BATTERY = Object.freeze({ level: 0, temperatureC: 0, voltageMv: 0, charging: false, status: 0 })

/** A zero-filled disk reading. */
const EMPTY_DISK = Object.freeze({ totalKb: 0, usedKb: 0, freeKb: 0 })

// ---------------------------------------------------------------------------
// Numbers and text
// ---------------------------------------------------------------------------

/** Coerce a possibly decorated string (`48ms`, `1.99%`, ` 63488`) to a number. */
function toNumber(value, fallback = 0) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  const text = String(value ?? '').trim()
  if (text === '') return fallback
  const direct = Number(text)
  if (Number.isFinite(direct)) return direct
  const cleaned = text.replace(/[^0-9.+-]/g, '')
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Coerce to a truncated integer. */
function toInt(value, fallback = 0) {
  const number = toNumber(value, NaN)
  return Number.isFinite(number) ? Math.trunc(number) : fallback
}

/** Round to a fixed number of decimals, never producing NaN. */
function round(value, digits = 0) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  const factor = 10 ** digits
  const scaled = Math.round(number * factor) / factor
  return Object.is(scaled, -0) ? 0 : scaled
}

/** Clamp a number into a range. */
function clamp(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, number))
}

/**
 * True when a package name is safe to hand to `adb shell` as one argv token.
 * A package name is `[A-Za-z0-9_.]`, so anything else is rejected rather than
 * quoted: these strings end up on a device shell command line.
 * @param {string} value
 */
export function isSafePackage(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.]*$/.test(value) && value.length <= 255
}

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

/**
 * Parse `dumpsys cpuinfo`.
 *
 * Two shapes matter: the `Load:` header (three load averages) and one line per
 * process, `  2.5% 691/surfaceflinger: 0.6% user + 1.8% kernel / faults: …`.
 * The `TOTAL:` footer has no pid and is ignored. Percentages may be `0%`,
 * `0.3%` or `12%`, and a process may be absent entirely when it used no CPU.
 *
 * @param {string} text
 * @returns {{ load: number[], processes: Array<{ pid: number, name: string, cpuPercent: number, user: number, kernel: number }> }}
 */
export function parseCpuInfo(text) {
  const source = String(text ?? '')
  /** @type {number[]} */
  let load = []
  const loadMatch = /^\s*Load:\s*([\d.]+)\s*\/\s*([\d.]+)\s*\/\s*([\d.]+)/m.exec(source)
  if (loadMatch !== null) {
    load = [toNumber(loadMatch[1]), toNumber(loadMatch[2]), toNumber(loadMatch[3])]
  } else {
    // `/proc/loadavg` style, useful when a caller feeds it to the same parser.
    const plain = /^\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+\d+\/\d+/m.exec(source)
    if (plain !== null) load = [toNumber(plain[1]), toNumber(plain[2]), toNumber(plain[3])]
  }

  /** @type {Array<{ pid: number, name: string, cpuPercent: number, user: number, kernel: number }>} */
  const processes = []
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trimEnd()
    // The name is `pid/name:`; a private process name may itself contain a
    // colon (`com.app:remote: 0% user`), so only the trailing separator is cut.
    const match = /^\s*([\d.]+)%\s+(\d+)\/(\S+)/.exec(line)
    if (match === null) continue
    const name = match[3].replace(/:$/, '')
    if (name === '' || name === 'TOTAL') continue
    const split = /([\d.]+)%\s*user\s*\+\s*([\d.]+)%\s*kernel/.exec(line)
    processes.push({
      pid: toInt(match[2]),
      name,
      cpuPercent: round(toNumber(match[1]), 2),
      user: round(split === null ? 0 : toNumber(split[1]), 2),
      kernel: round(split === null ? 0 : toNumber(split[2]), 2),
    })
  }
  return { load, processes }
}

/**
 * Parse `dumpsys meminfo <pkg>`.
 *
 * The dump has three relevant regions: the `** MEMINFO in pid N [pkg] **`
 * header, the per-category table whose `TOTAL` row carries Pss/Private/Rss, and
 * the `App Summary` block whose `Java Heap:`/`Native Heap:`/`Code:` lines are
 * the numbers people actually quote for an app. The summary lines win for the
 * named fields because they already aggregate the table's rows.
 *
 * @param {string} text
 */
export function parseMemInfo(text) {
  const source = String(text ?? '')
  const result = {
    pid: 0,
    package: '',
    pssKb: 0,
    rssKb: 0,
    privateDirtyKb: 0,
    swapKb: 0,
    javaHeapKb: 0,
    nativeHeapKb: 0,
    graphicsKb: 0,
    codeKb: 0,
    stackKb: 0,
    totalPssKb: 0,
    totalRssKb: 0,
    /** @type {Array<Record<string, number | string>>} */
    rows: [],
  }

  const head = /\*\*\s*MEMINFO in pid (\d+)\s*\[([^\]]*)\]/.exec(source)
  if (head !== null) {
    result.pid = toInt(head[1])
    result.package = head[2].trim()
  }

  /** Table rows end with 5–8 integers; the name is everything before them. */
  const trailingNumbers = /((?:[\d,]+\s+){4,8}[\d,]+)\s*$/
  /** App Summary lines look like `Java Heap:     7620       44452`. */
  const summaryLine = /^\s*([A-Za-z][A-Za-z ]*?):\s+(\d+)(?:\s+(\d+))?\s*$/
  let totalRowPss = 0
  let totalRowRss = 0
  let totalRowPrivateDirty = 0
  let totalRowSwap = 0

  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line.trim() === '') continue

    const summary = summaryLine.exec(line)
    if (summary !== null) {
      // The first column is Pss(KB); a far second column is Rss(KB).
      const label = summary[1].trim()
      const pss = toInt(summary[2])
      if (label === 'Java Heap') result.javaHeapKb = pss
      else if (label === 'Native Heap') result.nativeHeapKb = pss
      else if (label === 'Code') result.codeKb = pss
      else if (label === 'Stack') result.stackKb = pss
      else if (label === 'Graphics') result.graphicsKb = pss
      continue
    }

    const numbers = trailingNumbers.exec(line)
    if (numbers === null) continue
    const name = line.slice(0, numbers.index).trim()
    if (name === '') continue
    const values = numbers[1].trim().split(/\s+/).map(value => toInt(value))

    // Table rows: Pss Total, Private Dirty, Private Clean, Swap Dirty, Rss Total,
    // then Heap Size / Alloc / Free when the row has them.
    const row = {
      name,
      pssKb: values[0] ?? 0,
      privateDirtyKb: values[1] ?? 0,
      privateCleanKb: values[2] ?? 0,
      swapDirtyKb: values[3] ?? 0,
      rssKb: values[4] ?? 0,
      heapSizeKb: values[5] ?? 0,
      heapAllocKb: values[6] ?? 0,
      heapFreeKb: values[7] ?? 0,
    }
    if (name === 'TOTAL') {
      totalRowPss = row.pssKb
      totalRowPrivateDirty = row.privateDirtyKb
      totalRowSwap = row.swapDirtyKb
      totalRowRss = row.rssKb
      continue
    }
    result.rows.push(row)
  }

  let totalPss = 0
  let totalRss = 0
  let totalSwap = 0
  const summary = /TOTAL PSS:\s*(\d+)\s+TOTAL RSS:\s*(\d+)(?:\s+TOTAL SWAP \(KB\):\s*(\d+))?/.exec(source)
  if (summary !== null) {
    totalPss = toInt(summary[1])
    totalRss = toInt(summary[2])
    totalSwap = toInt(summary[3])
  }

  result.totalPssKb = totalPss > 0 ? totalPss : totalRowPss
  result.totalRssKb = totalRss > 0 ? totalRss : totalRowRss
  result.pssKb = result.totalPssKb
  result.rssKb = result.totalRssKb
  result.privateDirtyKb = totalRowPrivateDirty
  result.swapKb = summary !== null && summary[3] !== undefined ? totalSwap : totalRowSwap
  return result
}

/**
 * Parse the summary block of `dumpsys gfxinfo <pkg>`.
 *
 * `Total frames rendered: 0` is a normal state (the window has not drawn), not
 * an error. The `50th gpu percentile` lines are intentionally not matched:
 * `^\s*(\d+)th percentile:` requires `percentile` right after the ordinal.
 *
 * @param {string} text
 */
export function parseGfxInfo(text) {
  const source = String(text ?? '')
  const result = {
    totalFrames: 0,
    jankyFrames: 0,
    jankPercent: 0,
    p50: 0,
    p90: 0,
    p95: 0,
    p99: 0,
    legacyJanky: 0,
    missedVsync: 0,
    slowUiThread: 0,
    frameDeadlineMissed: 0,
    slowDrawCommands: 0,
    sinceUptimeSec: 0,
  }

  const total = /^\s*Total frames rendered:\s*(-?\d+)/m.exec(source)
  if (total !== null) result.totalFrames = toInt(total[1])

  const janky = /^\s*Janky frames:\s*(\d+)\s*\(\s*([\d.]+)\s*%\s*\)/m.exec(source)
  if (janky === null) {
    const bare = /^\s*Janky frames:\s*(\d+)/m.exec(source)
    if (bare !== null) result.jankyFrames = toInt(bare[1])
  } else {
    result.jankyFrames = toInt(janky[1])
    result.jankPercent = round(toNumber(janky[2]), 2)
  }

  const legacy = /^\s*Janky frames \(legacy\):\s*(\d+)/m.exec(source)
  if (legacy !== null) result.legacyJanky = toInt(legacy[1])

  const since = /Stats since:\s*(\d+)\s*ns/.exec(source)
  if (since !== null) result.sinceUptimeSec = round(toInt(since[1]) / 1e9, 1)

  const percentile = /^\s*(\d+)th percentile:\s*([\d.]+)\s*ms/gm
  for (;;) {
    const match = percentile.exec(source)
    if (match === null) break
    const value = round(toNumber(match[2]), 2)
    const which = toInt(match[1])
    if (which === 50) result.p50 = value
    else if (which === 90) result.p90 = value
    else if (which === 95) result.p95 = value
    else if (which === 99) result.p99 = value
  }

  const counts = [
    ['missedVsync', /^\s*Number Missed Vsync:\s*(\d+)/m],
    ['slowUiThread', /^\s*Number Slow UI thread:\s*(\d+)/m],
    ['frameDeadlineMissed', /^\s*Number Frame deadline missed:\s*(\d+)/m],
    ['slowDrawCommands', /^\s*Number Slow issue draw commands:\s*(\d+)/m],
  ]
  for (const [key, pattern] of counts) {
    const match = pattern.exec(source)
    if (match !== null) result[key] = toInt(match[1])
  }
  return result
}

/**
 * Parse the `framestats` CSV section of `dumpsys gfxinfo <pkg> framestats`.
 *
 * The section is delimited by `---PROFILEDATA---`, starts with a named column
 * header (the column set differs between Android versions, so positions are
 * read from the header rather than assumed), and each row is one frame with
 * timestamps in nanoseconds of uptime. Frames that never completed carry
 * `FrameCompleted = 0` and are skipped.
 *
 * `fpsRecent` is the rate across the whole frame buffer, which is what "the
 * recent frame rate" means for a rendering app: 120 frames at 60 Hz span two
 * seconds and read as 59.5 fps. A background app draws rarely, so its buffer
 * spans minutes and the same arithmetic honestly reports a fraction of a frame
 * per second — `spanMs` is returned so a caller can tell the two cases apart.
 * `windowFps` additionally measures only the last {@link RECENT_FPS_WINDOW_MS}.
 *
 * @param {string} text
 * @returns {{
 *   frames: Array<{ index: number, intendedVsyncMs: number, vsyncMs: number, frameCompletedMs: number, durationMs: number }>,
 *   fpsRecent: number,
 *   spanMs: number,
 *   frameCount: number,
 *   windowFps: number,
 *   windowSpanMs: number,
 * }}
 */
export function parseFrameStats(text) {
  const source = String(text ?? '')
  const result = { frames: [], fpsRecent: 0, spanMs: 0, frameCount: 0, windowFps: 0, windowSpanMs: 0 }
  const lines = source.split(/\r?\n/)

  let headerIndex = -1
  /** @type {string[]} */
  let columns = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line.includes('IntendedVsync')) continue
    const names = line.split(',').map(name => name.trim())
    if (!names.includes('FrameCompleted')) continue
    headerIndex = index
    columns = names
    break
  }
  if (headerIndex === -1) return result

  const indexOf = name => columns.indexOf(name)
  const intendedIndex = indexOf('IntendedVsync')
  const vsyncIndex = indexOf('Vsync')
  const completedIndex = indexOf('FrameCompleted')
  if (intendedIndex < 0 || completedIndex < 0) return result

  /** @type {Array<{ index: number, intendedVsyncMs: number, vsyncMs: number, frameCompletedMs: number, durationMs: number }>} */
  const frames = []
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    // Rows are comma separated integers; the closing marker ends the section.
    if (!/^[\d,.\-]+$/.test(line)) break
    const cells = line.split(',')
    const intendedNs = toNumber(cells[intendedIndex], 0)
    const completedNs = toNumber(cells[completedIndex], 0)
    if (intendedNs <= 0 || completedNs <= 0) continue
    const vsyncNs = vsyncIndex < 0 ? 0 : toNumber(cells[vsyncIndex], 0)
    frames.push({
      index: frames.length,
      intendedVsyncMs: round(intendedNs / 1e6, 3),
      vsyncMs: round(vsyncNs / 1e6, 3),
      frameCompletedMs: round(completedNs / 1e6, 3),
      durationMs: round((completedNs - intendedNs) / 1e6, 3),
    })
    if (frames.length >= 600) break
  }
  if (frames.length === 0) return result

  const newest = frames[frames.length - 1].frameCompletedMs
  const spanMs = round(newest - frames[0].frameCompletedMs, 3)
  result.frames = frames
  result.frameCount = frames.length
  result.spanMs = spanMs
  result.fpsRecent = spanMs > 0 ? round((frames.length - 1) / (spanMs / 1000), 1) : 0

  const window = frames.filter(frame => frame.frameCompletedMs >= newest - RECENT_FPS_WINDOW_MS)
  const windowSpanMs = window.length >= 2
    ? round(window[window.length - 1].frameCompletedMs - window[0].frameCompletedMs, 3)
    : 0
  result.windowSpanMs = windowSpanMs
  result.windowFps = windowSpanMs > 0 ? round((window.length - 1) / (windowSpanMs / 1000), 1) : 0
  return result
}

/**
 * Parse `/proc/stat` or `/proc/<pid>/stat` for the CPU tick counters.
 *
 * The second field of `/proc/<pid>/stat` is `(comm)` and may contain spaces and
 * parentheses (and Android truncates it to 15 characters), so pid and name are
 * cut around the outermost parentheses; the remaining fields keep their fixed
 * positions after that point (`utime` is field 14, `stime` field 15).
 *
 * No CPU percentage is derived here: a percentage needs the delta between two
 * readings, so the caller keeps the previous tick's counters and divides by the
 * elapsed time (the session loop does exactly that).
 *
 * @param {string} text
 * @param {number} [hertz] clock ticks per second (USER_HZ)
 * @returns {{ pid: number, name: string, utimeTicks: number, stimeTicks: number, cpuTicks: number, cpuSec: number }}
 */
export function parseProcStat(text, hertz = CLOCK_TICKS_PER_SECOND) {
  const source = String(text ?? '')
  const result = { pid: 0, name: '', utimeTicks: 0, stimeTicks: 0, cpuTicks: 0, cpuSec: 0 }
  const open = source.indexOf('(')
  const close = source.lastIndexOf(')')
  /** @type {string[]} */
  let fields
  if (open > 0 && close > open) {
    result.pid = toInt(source.slice(0, open))
    result.name = source.slice(open + 1, close).trim()
    fields = source.slice(close + 1).trim().split(/\s+/)
  } else {
    // No `(comm)`: assume `<pid> <comm> <state> …` and keep field positions.
    const tokens = source.trim().split(/\s+/)
    if (tokens.length < 3) return result
    result.pid = toInt(tokens[0])
    result.name = tokens[1]
    fields = tokens.slice(2)
  }
  if (fields.length < 13) return result
  // fields[0] is field 3 (`state`), so field N lives at fields[N - 3].
  result.utimeTicks = toInt(fields[11])
  result.stimeTicks = toInt(fields[12])
  result.cpuTicks = result.utimeTicks + result.stimeTicks
  const rate = Number.isFinite(hertz) && hertz > 0 ? hertz : CLOCK_TICKS_PER_SECOND
  result.cpuSec = round(result.cpuTicks / rate, 2)
  return result
}

/**
 * Parse `/proc/meminfo`. `MemAvailable` is the number worth watching; it falls
 * back to `MemFree` on kernels that do not export it.
 * @param {string} text
 * @returns {{ totalKb: number, availableKb: number, freeKb: number }}
 */
export function parseMemTotal(text) {
  const source = String(text ?? '')
  const pick = pattern => {
    const match = pattern.exec(source)
    return match === null ? 0 : toInt(match[1])
  }
  const totalKb = pick(/^MemTotal:\s*(\d+)/m)
  const availableKb = pick(/^MemAvailable:\s*(\d+)/m)
  const freeKb = pick(/^MemFree:\s*(\d+)/m)
  return { totalKb, availableKb: availableKb > 0 ? availableKb : freeKb, freeKb }
}

/**
 * Parse `dumpsys thermalservice`. Both `ThermalStatus: 0` and
 * `Thermal Status: 0` spellings exist across releases; `ThermalStatusListeners:`
 * does not match because the colon must follow the keyword.
 * @param {string} text
 * @returns {{ status: number, statusLabel: string }}
 */
export function parseThermal(text) {
  const source = String(text ?? '')
  const match = /Thermal\s*Status\s*:\s*(-?\d+)/i.exec(source)
  const status = match === null ? -1 : toInt(match[1])
  const statusLabel = status >= 0 && status < THERMAL_LABELS.length ? THERMAL_LABELS[status] : '未知'
  return { status, statusLabel }
}

/**
 * Parse `dumpsys battery`. Android reports temperature in tenths of a degree and
 * voltage in millivolts; `status` is BatteryManager's 2=charging, 5=full, so an
 * emulator can report `status: 3` while also saying `AC powered: true`.
 * @param {string} text
 */
export function parseBattery(text) {
  const source = String(text ?? '')
  const pick = pattern => {
    const match = pattern.exec(source)
    return match === null ? 0 : toInt(match[1])
  }
  const level = pick(/^\s*level:\s*(\d+)/m)
  const temperature = pick(/^\s*temperature:\s*(-?\d+)/m)
  const voltageMv = pick(/^\s*voltage:\s*(-?\d+)/m)
  const status = pick(/^\s*status:\s*(\d+)/m)
  const powered = /^\s*(?:AC|USB|Wireless)\s+powered:\s*true\b/mi.test(source)
  const charging = status === 2 || status === 5 || powered
  return { level, temperatureC: round(temperature / 10, 1), voltageMv, charging, status }
}

/** Convert one `df` size column to kilobytes; accepts `132023748` or `1.2G`. */
function sizeToKb(value) {
  const match = /^(-?[\d.]+)\s*([KMGTP]?)i?B?$/i.exec(String(value ?? '').trim())
  if (match === null) return 0
  const scale = { '': 1, K: 1, M: 1024, G: 1024 ** 2, T: 1024 ** 3, P: 1024 ** 4 }[match[2].toUpperCase()] ?? 1
  return Math.round(toNumber(match[1]) * scale)
}

/**
 * Parse `df -k /data` (and tolerate plain `df /data` with `G`/`M` columns).
 *
 * `/data` is often reported through its mount point (`/data/user/0`), and a long
 * device-mapper name can wrap the filesystem column onto its own line, so the
 * numbers are anchored on the `Use%` column instead of a fixed token count.
 *
 * @param {string} text
 * @returns {{ totalKb: number, usedKb: number, freeKb: number }}
 */
export function parseDisk(text) {
  const source = String(text ?? '')
  const result = { totalKb: 0, usedKb: 0, freeKb: 0 }
  for (const line of source.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(token => token !== '')
    if (tokens.length < 5) continue
    const mount = tokens[tokens.length - 1]
    if (!mount.startsWith('/data')) continue
    const percentIndex = tokens.findIndex((token, index) => index >= 1 && /^\d+%$/.test(token))
    if (percentIndex < 3) continue
    const totalKb = sizeToKb(tokens[percentIndex - 3])
    const usedKb = sizeToKb(tokens[percentIndex - 2])
    const freeKb = sizeToKb(tokens[percentIndex - 1])
    if (totalKb <= 0) continue
    result.totalKb = totalKb
    result.usedKb = usedKb
    result.freeKb = freeKb
  }
  return result
}

// ---------------------------------------------------------------------------
// Summaries and CSV
// ---------------------------------------------------------------------------

/**
 * Linear-interpolated percentile of an already sorted array.
 * `p95` of `[1..10]` is 9.55 rather than 10: the value `9.5` sits between the
 * 9th and 10th entries, which is what monitoring tools like perfetto report.
 */
function percentileOf(sorted, fraction) {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]
  const position = (sorted.length - 1) * fraction
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

/** min/avg/p95/max of a numeric series. */
function statsOf(values, digits = 2) {
  const list = values.filter(value => Number.isFinite(value))
  if (list.length === 0) return { avg: 0, p95: 0, max: 0, min: 0 }
  const sorted = [...list].sort((left, right) => left - right)
  const sum = list.reduce((total, value) => total + value, 0)
  return {
    avg: round(sum / list.length, digits),
    p95: round(percentileOf(sorted, 0.95), digits),
    max: round(sorted[sorted.length - 1], digits),
    min: round(sorted[0], digits),
  }
}

/**
 * Summarise a sampling series.
 *
 * Every field is a number (never `undefined`), including for an empty or
 * single-point series: a report is rendered even when a session was stopped
 * before it collected anything.
 *
 * @param {Array<Record<string, number>>} samples
 */
export function summarizeSamples(samples) {
  const list = Array.isArray(samples)
    ? samples.filter(sample => sample !== null && typeof sample === 'object')
    : []
  const summary = {
    count: list.length,
    durationSec: 0,
    cpu: { avg: 0, p95: 0, max: 0, min: 0 },
    pss: { avg: 0, p95: 0, max: 0, min: 0 },
    fps: { avg: 0, p95: 0, max: 0, min: 0 },
    jank: { avg: 0, p95: 0, max: 0, min: 0 },
    /** @type {Array<{ at: number, from: number, to: number, label: string }>} */
    thermalChanges: [],
  }
  if (list.length === 0) return summary

  const first = toNumber(list[0].ts)
  const last = toNumber(list[list.length - 1].ts)
  summary.durationSec = round(Math.max(0, last - first) / 1000, 1)
  summary.cpu = statsOf(list.map(sample => toNumber(sample.cpuPercentApp)), 2)
  summary.pss = statsOf(list.map(sample => toNumber(sample.pssKbApp)), 0)
  summary.fps = statsOf(list.map(sample => toNumber(sample.recentFps)), 1)
  summary.jank = statsOf(list.map(sample => toNumber(sample.jankPercent)), 2)

  let previous = null
  for (const sample of list) {
    const value = toNumber(sample.thermalStatus, -1)
    if (previous !== null && value !== previous) {
      const from = previous
      const fromLabel = from >= 0 && from < THERMAL_LABELS.length ? THERMAL_LABELS[from] : '未知'
      const toLabel = value >= 0 && value < THERMAL_LABELS.length ? THERMAL_LABELS[value] : '未知'
      summary.thermalChanges.push({
        at: toNumber(sample.ts),
        from,
        to: value,
        label: `${fromLabel} → ${toLabel}`,
      })
    }
    previous = value
  }
  return summary
}

/**
 * Compare two summaries.
 *
 * "Better" always means: less CPU, less memory, more FPS, fewer janky frames.
 * A difference only counts when it clears both a relative threshold and a noise
 * floor, because device sampling jitters by about a percentage point of CPU and
 * a few hundred KB of PSS — reporting that as a win would be noise, not tuning:
 *
 * - CPU: more than 5% **and** at least 1.0 percentage point;
 * - PSS: more than 5% **and** at least 512 KB;
 * - FPS: more than 3% **and** at least 1.0 fps;
 * - jank: more than 0.5 percentage points (absolute, as jank is already a rate).
 *
 * Exported because both `compare()` and the browser page need the same verdict
 * rules, and because it is the only piece of `compare()` worth unit-testing
 * without two real sessions.
 *
 * @param {ReturnType<typeof summarizeSamples>} base
 * @param {ReturnType<typeof summarizeSamples>} target
 */
export function compareSummaries(base, target) {
  const safe = summary => (summary !== null && typeof summary === 'object' ? summary : summarizeSamples([]))
  const left = safe(base)
  const right = safe(target)
  const delta = {
    cpuAvg: round(toNumber(right.cpu?.avg) - toNumber(left.cpu?.avg), 2),
    pssAvg: round(toNumber(right.pss?.avg) - toNumber(left.pss?.avg), 0),
    fpsAvg: round(toNumber(right.fps?.avg) - toNumber(left.fps?.avg), 1),
    jankAvg: round(toNumber(right.jank?.avg) - toNumber(left.jank?.avg), 2),
    countDelta: toNumber(right.count) - toNumber(left.count),
  }

  /** Direct change from `from` to `to`; anything from zero is a full change. */
  const relative = (from, to) => (Math.abs(from) < 1e-9 ? (Math.abs(to) < 1e-9 ? 0 : 1) : (to - from) / Math.abs(from))
  /** True when a change clears both its relative threshold and its noise floor. */
  const meaningful = (delta, from, relativeThreshold, floor) => {
    if (Math.abs(delta) < floor) return false
    return Math.abs(relative(from, from + delta)) > relativeThreshold
  }

  /** @type {string[]} */
  const better = []
  /** @type {string[]} */
  const worse = []

  if (meaningful(delta.cpuAvg, toNumber(left.cpu?.avg), 0.05, 1)) {
    const text = `CPU 均值${delta.cpuAvg < 0 ? '下降' : '上升'} ${Math.abs(delta.cpuAvg)} 个百分点`
    ;(delta.cpuAvg < 0 ? better : worse).push(text)
  }
  if (meaningful(delta.pssAvg, toNumber(left.pss?.avg), 0.05, 512)) {
    const text = `PSS 均值${delta.pssAvg < 0 ? '下降' : '上升'} ${Math.abs(delta.pssAvg)} KB`
    ;(delta.pssAvg < 0 ? better : worse).push(text)
  }
  if (meaningful(delta.fpsAvg, toNumber(left.fps?.avg), 0.03, 1)) {
    const text = `帧率均值${delta.fpsAvg > 0 ? '上升' : '下降'} ${Math.abs(delta.fpsAvg)} fps`
    ;(delta.fpsAvg > 0 ? better : worse).push(text)
  }
  if (Math.abs(delta.jankAvg) > 0.5) {
    const text = `掉帧率${delta.jankAvg < 0 ? '下降' : '上升'} ${Math.abs(delta.jankAvg)} 个百分点`
    ;(delta.jankAvg < 0 ? better : worse).push(text)
  }

  let verdictKind = 'same'
  let verdict = '基本持平：CPU、内存、帧率和掉帧率的变化都在阈值内（±5% / ±3% / ±0.5 个百分点）。'
  if (better.length > 0 && worse.length > 0) {
    verdictKind = 'mixed'
    verdict = `有好有坏：${better.join('，')}；${worse.join('，')}。`
  } else if (better.length > 0) {
    verdictKind = 'better'
    verdict = `变好了：${better.join('，')}。`
  } else if (worse.length > 0) {
    verdictKind = 'worse'
    verdict = `变差了：${worse.join('，')}。`
  }
  return { delta, verdict, verdictKind, better, worse }
}

/** Render one CSV field, quoting when it contains a comma, quote, or newline. */
function csvField(value) {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value)
  if (!/[",\r\n]/.test(text)) return text
  return `"${text.replace(/"/g, '""')}"`
}

/**
 * Render samples as CSV with a header row.
 *
 * `columns` is overridable so a caller (or the test suite) can export a
 * different projection, e.g. to prove that commas and quotes are escaped.
 *
 * @param {Array<Record<string, unknown>>} samples
 * @param {readonly string[]} [columns]
 */
export function toCsv(samples, columns = CSV_COLUMNS) {
  const keys = Array.isArray(columns) ? columns : CSV_COLUMNS
  const list = Array.isArray(samples) ? samples : []
  const lines = [keys.join(',')]
  for (const sample of list) {
    const row = sample !== null && typeof sample === 'object' ? sample : {}
    lines.push(keys.map(key => csvField(row[key])).join(','))
  }
  return `${lines.join('\n')}\n`
}

/** Evenly spaced downsample that always keeps the first and last point. */
function downsample(samples, limit) {
  if (!Array.isArray(samples)) return []
  if (samples.length <= limit) return samples.map(sample => ({ ...sample }))
  const step = (samples.length - 1) / (limit - 1)
  const out = []
  for (let index = 0; index < limit; index += 1) {
    out.push({ ...samples[Math.round(index * step)] })
  }
  return out
}

/** Chinese sentence for why a monitoring session ended. */
function stopReasonText(reason) {
  if (reason === 'duration') return '到达设定时长'
  if (reason === 'cancelled') return '被手动停止'
  if (reason === 'max-samples') return '到达采样上限'
  if (reason === 'error') return '采样出错'
  return '已停止'
}

/**
 * Build one monitoring sample from the cached sub-readings.
 *
 * Every field is a number: the session holds thousands of these, and raw
 * `dumpsys` text is parsed away before it gets here.
 */
function buildSample(input) {
  const memory = input.memory ?? EMPTY_MEMORY
  const gfx = input.gfx ?? EMPTY_GFX
  const thermal = input.thermal ?? { status: -1 }
  const battery = input.battery ?? EMPTY_BATTERY
  const disk = input.disk ?? EMPTY_DISK
  return {
    ts: Math.round(input.at),
    elapsedSec: round((input.at - input.startedAt) / 1000, 2),
    cpuPercentApp: round(clamp(input.cpuPercentApp, 0, 1_000), 1),
    cpuPercentSystem: round(clamp(input.cpuPercentSystem, 0, 100), 1),
    pssKbApp: toInt(memory.pssKb),
    rssKbApp: toInt(memory.rssKb),
    javaHeapKbApp: toInt(memory.javaHeapKb),
    nativeHeapKbApp: toInt(memory.nativeHeapKb),
    graphicsKbApp: toInt(memory.graphicsKb),
    jankPercent: round(toNumber(gfx.jankPercent), 2),
    totalFrames: toInt(gfx.totalFrames),
    recentFps: round(toNumber(input.recentFps), 1),
    p90Ms: round(toNumber(gfx.p90), 1),
    thermalStatus: toInt(thermal.status, -1),
    batteryTempC: round(toNumber(battery.temperatureC), 1),
    batteryLevel: toInt(battery.level),
    systemFreeKb: toInt(input.availableKb),
    dataFreeKb: toInt(disk.freeKb),
    load1: round(toNumber(input.load1), 2),
  }
}

/**
 * Create the performance facade.
 *
 * @param {{
 *   adb: { available?: () => boolean, shell: Function, run: Function, devices: Function },
 *   settings?: { get?: () => any },
 *   tasks?: { start: Function, cancel: Function, wait: Function, get: Function },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   now?: () => number,
 *   saveDir?: string | (() => string),
 * }} options
 */
export function createPerf(options = {}) {
  const adb = /** @type {any} */ (options.adb ?? {})
  const settings = options.settings
  const tasks = /** @type {any} */ (options.tasks ?? null)
  const logger = options.logger ?? {}
  const clock = typeof options.now === 'function' ? options.now : () => Date.now()
  const configuredSaveDir = options.saveDir

  /** @type {Map<string, any>} */
  const sessionsById = new Map()
  let disposed = false

  /** True when the adb facade can actually talk to a device. */
  function adbReady() {
    try {
      if (typeof adb.shell !== 'function') return false
      return typeof adb.available === 'function' ? adb.available() !== false : true
    } catch {
      return false
    }
  }

  /** The adb-missing sentence every entry point reuses. */
  const NO_ADB = '没有找到可用的 adb，请先在「安卓工坊 → 设置」里指定 Android SDK 或 adb 路径。'

  /** Chinese labels for the snapshot probes, used in the `notes` list. */
  const PROBE_LABELS = Object.freeze({
    pid: '进程号',
    memory: '内存信息',
    gfx: '渲染统计',
    frames: '帧统计',
    cpuinfo: 'CPU 信息',
    memtotal: '系统内存',
    thermal: '温度状态',
    battery: '电池',
    disk: '磁盘空间',
  })

  /** Run one device shell command, never throwing; returns stdout and both streams. */
  async function shellText(serial, args, runOptions = {}) {
    try {
      const result = await adb.shell(serial, args, {
        timeoutMs: runOptions.timeoutMs ?? PROBE_TIMEOUT_MS,
        signal: runOptions.signal,
        mustSucceed: false,
        maxOutputChars: runOptions.maxOutputChars,
      })
      const stdout = String(result?.stdout ?? '')
      const stderr = String(result?.stderr ?? '')
      return {
        ok: result?.ok === true,
        text: stdout,
        stdout,
        stderr,
        output: `${stdout}\n${stderr}`.trim(),
        timedOut: result?.timedOut === true,
        cancelled: result?.cancelled === true,
        error: result?.ok === true ? '' : oneLine(stderr || stdout || `退出码 ${result?.code ?? '未知'}`, 160),
      }
    } catch (error) {
      const message = oneLine(/** @type {any} */ (error)?.message ?? String(error), 160)
      return { ok: false, text: '', stdout: '', stderr: '', output: message, timedOut: false, cancelled: false, error: message }
    }
  }

  /**
   * Read one probe's stdout, throwing when the command produced nothing useful.
   * A `dumpsys` that answers with text but a non-zero exit code (a stopped
   * package says `No process found`) is still parsed.
   */
  async function readProbeText(serial, args, runOptions = {}) {
    const result = await shellText(serial, args, runOptions)
    if (!result.ok && result.text.trim() === '') {
      throw new Error(result.error || (result.timedOut ? '读取超时' : '设备没有返回内容'))
    }
    return result.text
  }

  /** Pick the device a call is about: explicit, then configured, then a single running device. */
  async function resolveSerial(input) {
    const explicit = typeof input === 'string' ? input.trim() : ''
    if (explicit !== '') return explicit
    try {
      const configured = settings?.get?.()?.defaults?.serial
      if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
    } catch {
      /* a broken settings document must not stop a snapshot */
    }
    try {
      const listing = await adb.devices()
      const rows = Array.isArray(listing?.rows) ? listing.rows : []
      const usable = rows.filter(row => row.state === 'device')
      // Do not silently pick the first adb row: with MuMu and an AVD both
      // connected that is how a heap/trace ends up on the wrong device.
      return usable.length === 1 && typeof usable[0]?.serial === 'string' ? usable[0].serial : ''
    } catch {
      return ''
    }
  }

  /** Resolve the directory a CSV or a trace is written to. */
  function resolveSaveDir(input) {
    const explicit = typeof input === 'string' ? input.trim() : ''
    if (explicit !== '') return path.resolve(explicit)
    try {
      const configured = typeof configuredSaveDir === 'function' ? configuredSaveDir() : configuredSaveDir
      if (typeof configured === 'string' && configured.trim() !== '') return path.resolve(configured.trim())
    } catch {
      /* fall through to the defaults */
    }
    try {
      const shots = settings?.get?.()?.screenshots?.dir
      if (typeof shots === 'string' && shots.trim() !== '') return path.resolve(shots.trim())
    } catch {
      /* ignore */
    }
    return path.resolve(process.cwd(), 'android-forge', 'perf')
  }

  /** The package argument for a call, or `''` when only system metrics are wanted. */
  function readPackage(input) {
    const raw = typeof input === 'string' ? input.trim() : ''
    return raw
  }

  // -------------------------------------------------------------------------
  // Snapshot
  // -------------------------------------------------------------------------

  /**
   * Take one performance snapshot.
   *
   * Every probe runs in parallel and is individually guarded: a device that
   * answers `No process found` for a stopped package, or a `thermalservice`
   * that is unavailable on an old build, degrades to a zero-filled section plus
   * a Chinese note — the snapshot itself still succeeds.
   *
   * @param {{ serial?: string, package?: string, top?: number, signal?: AbortSignal }} [input]
   */
  async function snapshot(input = {}) {
    if (!adbReady()) return { ok: false, message: NO_ADB }
    const serial = await resolveSerial(input.serial)
    if (serial === '') return { ok: false, message: '没有唯一可用的设备（没有设备或有多个），请用 serial 指定。' }
    const pkg = readPackage(input.package)
    if (pkg !== '' && !isSafePackage(pkg)) {
      return { ok: false, message: `包名「${oneLine(pkg, 80)}」不合法：只能是字母、数字、下划线和点。` }
    }
    const top = clampInt(input.top, 1, 20, 5)
    const signal = input.signal
    const at = Math.round(clock())
    /** @type {string[]} */
    const notes = []

    /** @type {Array<[string, () => Promise<unknown>]>} */
    const specs = []
    if (pkg !== '') {
      // `pidof` exits 1 for a package that is not running, which is a normal
      // answer rather than a failed probe, so it never throws here.
      specs.push(['pid', async () => (await shellText(serial, ['pidof', pkg], { signal })).text])
      specs.push(['memory', async () => parseMemInfo(await readProbeText(serial, ['dumpsys', 'meminfo', pkg], { signal }))])
      specs.push(['gfx', async () => parseGfxInfo(await readProbeText(serial, ['dumpsys', 'gfxinfo', pkg], { signal }))])
      specs.push(['frames', async () => parseFrameStats(await readProbeText(serial, ['dumpsys', 'gfxinfo', pkg, 'framestats'], { signal }))])
    }
    specs.push(['cpuinfo', async () => parseCpuInfo(await readProbeText(serial, ['dumpsys', 'cpuinfo'], { signal }))])
    specs.push(['memtotal', async () => parseMemTotal(await readProbeText(serial, ['cat', '/proc/meminfo'], { signal }))])
    specs.push(['thermal', async () => parseThermal(await readProbeText(serial, ['dumpsys', 'thermalservice'], { signal }))])
    specs.push(['battery', async () => parseBattery(await readProbeText(serial, ['dumpsys', 'battery'], { signal }))])
    specs.push(['disk', async () => parseDisk(await readProbeText(serial, ['df', '-k', '/data'], { signal }))])

    const outcomes = await Promise.all(specs.map(async ([key, run]) => {
      try {
        return { key, ok: true, value: await run() }
      } catch (error) {
        return { key, ok: false, value: undefined, error: oneLine(/** @type {any} */ (error)?.message ?? String(error), 160) }
      }
    }))
    /** @type {Record<string, any>} */
    const picked = {}
    for (const outcome of outcomes) {
      if (outcome.ok) picked[outcome.key] = outcome.value
      else notes.push(`读取${PROBE_LABELS[outcome.key] ?? outcome.key}失败：${outcome.error}`)
    }
    // Nothing answered: this is a device problem, not a partially available
    // snapshot, and the caller needs to be told rather than shown nine zeros.
    // `pidof` is excluded because "not running" is a legitimate empty answer.
    const required = outcomes.filter(outcome => outcome.key !== 'pid')
    if (required.length > 0 && required.every(outcome => !outcome.ok)) {
      const first = required.find(outcome => !outcome.ok)
      return cleanJson({
        ok: false,
        at,
        serial,
        package: pkg,
        message: `读不到设备数据：${first?.error ?? '设备没有响应'}`,
        notes: [...new Set(notes)],
      })
    }

    const cpuinfo = picked.cpuinfo ?? { load: [], processes: [] }
    const memtotal = picked.memtotal ?? { totalKb: 0, availableKb: 0, freeKb: 0 }
    const thermal = picked.thermal ?? { status: -1, statusLabel: '未知' }
    const battery = picked.battery ?? EMPTY_BATTERY
    const disk = picked.disk ?? EMPTY_DISK
    const memory = picked.memory ?? EMPTY_MEMORY
    const gfx = picked.gfx ?? EMPTY_GFX
    const frames = picked.frames ?? { frames: [], fpsRecent: 0, spanMs: 0, frameCount: 0 }

    let pid = 0
    if (pkg !== '') {
      const pidText = String(picked.pid ?? '').trim()
      pid = toInt(pidText.split(/\s+/)[0])
      // `dumpsys meminfo` resolves the pid itself, which recovers the case where
      // `pidof` misses a package that only has a private (`pkg:remote`) process.
      if (pid === 0 && picked.memory !== undefined) pid = toInt(picked.memory.pid)
    } else {
      notes.push('没有指定包名，应用指标为空，只有系统级指标。')
    }

    // Application CPU is summed over the package's own processes (`pkg:remote`).
    let appCpuPercent = 0
    let matchedProcesses = 0
    for (const process of cpuinfo.processes ?? []) {
      if (pkg === '') break
      if (process.name === pkg || process.name.startsWith(`${pkg}:`)) {
        appCpuPercent += process.cpuPercent
        matchedProcesses += 1
      }
    }
    if (pkg !== '' && pid === 0 && matchedProcesses === 0) {
      notes.push(`包 ${pkg} 没有在运行（找不到进程），应用指标按 0 返回。`)
    }

    const processRunning = pkg === '' || pid > 0 || matchedProcesses > 0
    const appMemory = pkg !== '' && processRunning ? memory : EMPTY_MEMORY
    const appGfx = pkg !== '' && processRunning ? gfx : EMPTY_GFX
    const appFrames = pkg !== '' && processRunning ? frames : { frames: [], fpsRecent: 0, spanMs: 0, frameCount: 0 }

    if (pkg !== '' && pid > 0 && appMemory.pssKb === 0) notes.push('内存信息里没有 PSS 行，内存指标可能不准。')
    if (pkg !== '' && pid > 0 && appGfx.totalFrames === 0) notes.push('这个包目前渲染帧数为 0（可能没有可见窗口）。')
    if (pkg !== '' && appFrames.frameCount === 0) notes.push('没有取到帧统计（framestats），最近帧率按 0 返回。')
    if (picked.thermal !== undefined && toInt(thermal.status, -1) < 0) notes.push('这台设备没有可用的温度状态。')

    const unique = [...new Set(notes)]
    return cleanJson({
      ok: true,
      at,
      serial,
      package: pkg,
      pid,
      app: {
        cpuPercent: round(appCpuPercent, 2),
        pssKb: appMemory.pssKb,
        rssKb: appMemory.rssKb,
        privateDirtyKb: appMemory.privateDirtyKb,
        javaHeapKb: appMemory.javaHeapKb,
        nativeHeapKb: appMemory.nativeHeapKb,
        graphicsKb: appMemory.graphicsKb,
        codeKb: appMemory.codeKb,
        stackKb: appMemory.stackKb,
      },
      system: {
        loadAvg: [0, 1, 2].map(index => round(toNumber(cpuinfo.load?.[index]), 2)),
        totalMemKb: memtotal.totalKb,
        freeMemKb: memtotal.availableKb,
        memFreeKb: memtotal.freeKb,
        cpu: (cpuinfo.processes ?? []).slice(0, top).map(process => ({
          pid: process.pid,
          name: process.name,
          cpuPercent: process.cpuPercent,
        })),
        dataTotalKb: disk.totalKb,
        dataUsedKb: disk.usedKb,
        dataFreeKb: disk.freeKb,
      },
      gfx: {
        totalFrames: appGfx.totalFrames,
        jankyFrames: appGfx.jankyFrames,
        jankPercent: appGfx.jankPercent,
        p50: appGfx.p50,
        p90: appGfx.p90,
        p95: appGfx.p95,
        p99: appGfx.p99,
      },
      fps: {
        recentFps: appFrames.fpsRecent,
        spanMs: appFrames.spanMs,
        frameCount: appFrames.frameCount,
      },
      thermal: { status: toInt(thermal.status, -1), statusLabel: thermal.statusLabel },
      thermalAvailable: picked.thermal !== undefined && toInt(thermal.status, -1) >= 0,
      battery: {
        level: battery.level,
        temperatureC: battery.temperatureC,
        charging: battery.charging === true,
        voltageMv: battery.voltageMv,
      },
      notes: unique,
    })
  }

  // -------------------------------------------------------------------------
  // Monitoring
  // -------------------------------------------------------------------------

  /** Resolve the pid of a package, or 0. */
  async function readPid(serial, pkg, signal) {
    if (pkg === '') return 0
    const result = await shellText(serial, ['pidof', pkg], { timeoutMs: QUICK_PROBE_TIMEOUT_MS, signal })
    if (!result.ok) return 0
    return toInt(String(result.text).trim().split(/\s+/)[0])
  }

  /**
   * Read the cheap procfs numbers in one round trip.
   *
   * `echo` markers split the concatenated output of four tiny files; batching
   * them keeps a monitoring tick to one adb call instead of four, which is what
   * makes a 1 s interval affordable.
   */
  async function readProcBatch(serial, pid, signal) {
    const at = Math.round(clock())
    const parts = [
      'echo @@stat; head -1 /proc/stat',
      'echo @@load; cat /proc/loadavg',
      'echo @@mem; grep MemTotal /proc/meminfo; grep MemAvailable /proc/meminfo; grep MemFree /proc/meminfo',
    ]
    const hasPid = Number.isFinite(pid) && pid > 0
    if (hasPid) parts.push(`echo @@pid; cat /proc/${Math.trunc(pid)}/stat`)
    const result = await shellText(serial, [parts.join('; ')], { timeoutMs: QUICK_PROBE_TIMEOUT_MS, signal })
    if (!result.ok && result.text.trim() === '') return undefined
    const sections = { stat: '', load: '', mem: '', pid: '' }
    let current = ''
    for (const raw of result.text.split(/\r?\n/)) {
      const marker = /^@@(\w+)$/.exec(raw.trim())
      if (marker !== null) {
        current = marker[1]
        continue
      }
      if (current !== '' && Object.prototype.hasOwnProperty.call(sections, current)) sections[current] += `${raw}\n`
    }
    // No marker at all means the device never ran the command (unplugged, shell
    // refused, adb error): that tick has no data rather than zeros.
    if (sections.stat === '' && sections.mem === '') return undefined

    /** @type {Record<string, number>} */
    const reading = {
      at,
      cpuTotalTicks: 0,
      cpuIdleTicks: 0,
      load1: 0,
      totalKb: 0,
      availableKb: 0,
      freeKb: 0,
      pid: 0,
      pidTicks: 0,
    }

    const stat = /^cpu\s+(.+)$/m.exec(sections.stat)
    if (stat !== null) {
      const values = stat[1].trim().split(/\s+/).map(value => toInt(value))
      // user nice system idle iowait irq softirq steal …
      reading.cpuTotalTicks = values.slice(0, 8).reduce((total, value) => total + value, 0)
      reading.cpuIdleTicks = (values[3] ?? 0) + (values[4] ?? 0)
    }

    const load = /^\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(sections.load)
    if (load !== null) reading.load1 = round(toNumber(load[1]), 2)

    if (sections.mem !== '') {
      const mem = parseMemTotal(sections.mem)
      reading.totalKb = mem.totalKb
      reading.availableKb = mem.availableKb
      reading.freeKb = mem.freeKb
    }

    if (hasPid && sections.pid.trim() !== '') {
      const proc = parseProcStat(sections.pid, CLOCK_TICKS_PER_SECOND)
      reading.pid = proc.pid
      reading.pidTicks = proc.cpuTicks
    }
    return reading
  }

  /** Read + parse `dumpsys meminfo <pkg>` for one monitoring tick. */
  async function readAppMemory(serial, pkg, signal) {
    const at = Math.round(clock())
    const value = await shellText(serial, ['dumpsys', 'meminfo', pkg], { signal })
    // A failed read must not overwrite the last good reading with zeros.
    if (!value.ok && value.text.trim() === '') return undefined
    return { ...parseMemInfo(value.text), at }
  }

  /** Read + parse `dumpsys gfxinfo <pkg>` for one monitoring tick. */
  async function readAppGfx(serial, pkg, signal) {
    const at = Math.round(clock())
    const value = await shellText(serial, ['dumpsys', 'gfxinfo', pkg], { signal })
    if (!value.ok && value.text.trim() === '') return undefined
    return { ...parseGfxInfo(value.text), at }
  }

  /** Read + parse one thermal / battery / disk reading, or `undefined`. */
  async function readAux(serial, args, parser, signal) {
    const at = Math.round(clock())
    const value = await shellText(serial, args, { timeoutMs: QUICK_PROBE_TIMEOUT_MS, signal })
    if (!value.ok && value.text.trim() === '') return undefined
    return { ...parser(value.text), at }
  }

  /**
   * Collect one monitoring sample.
   *
   * Cadence is chosen per data source: procfs on every tick, app memory and
   * gfxinfo every other tick, thermal/battery every fifth, disk every tenth.
   * Values in between are carried forward, so every sample has the full shape
   * without paying for a full `dumpsys` round each second.
   */
  async function sampleOnce(session, state, tick, signal) {
    const serial = session.serial
    const pkg = session.package
    if (pkg !== '' && (state.pid === 0 || tick % 100 === 0)) {
      state.pid = await readPid(serial, pkg, signal)
    }

    /** @type {Record<string, Promise<unknown>>} */
    const pending = { proc: readProcBatch(serial, state.pid, signal) }
    if (pkg !== '' && tick % 2 === 0) {
      pending.memory = readAppMemory(serial, pkg, signal)
      pending.gfx = readAppGfx(serial, pkg, signal)
    }
    if (tick % 5 === 0) {
      pending.thermal = readAux(serial, ['dumpsys', 'thermalservice'], parseThermal, signal)
      pending.battery = readAux(serial, ['dumpsys', 'battery'], parseBattery, signal)
    }
    if (tick % 10 === 0) {
      pending.disk = readAux(serial, ['df', '-k', '/data'], parseDisk, signal)
    }

    /** @type {Record<string, any>} */
    const settled = {}
    for (const [key, promise] of Object.entries(pending)) {
      settled[key] = await promise.catch(() => undefined)
    }
    if (signal?.aborted === true) return undefined

    if (settled.memory !== undefined) state.memory = settled.memory
    if (settled.gfx !== undefined) state.gfx = settled.gfx
    if (settled.thermal !== undefined) state.thermal = settled.thermal
    if (settled.battery !== undefined) state.battery = settled.battery
    if (settled.disk !== undefined) state.disk = settled.disk
    if (settled.proc === undefined) return undefined

    const proc = settled.proc
    if (state.pid > 0 && proc.pid === 0) state.pid = 0

    let cpuPercentApp = 0
    if (state.pid > 0) {
      if (state.prevProc !== undefined && proc.at > state.prevProc.at) {
        const deltaTicks = proc.pidTicks - state.prevProc.ticks
        const seconds = (proc.at - state.prevProc.at) / 1000
        if (deltaTicks >= 0 && seconds > 0) {
          cpuPercentApp = (deltaTicks / CLOCK_TICKS_PER_SECOND / seconds) * 100
        }
      }
      state.prevProc = { ticks: proc.pidTicks, at: proc.at }
    } else {
      state.prevProc = undefined
    }

    let cpuPercentSystem = 0
    if (proc.cpuTotalTicks > 0) {
      if (state.prevCpu !== undefined && proc.at > state.prevCpu.at) {
        const totalDelta = proc.cpuTotalTicks - state.prevCpu.totalTicks
        const idleDelta = proc.cpuIdleTicks - state.prevCpu.idleTicks
        const seconds = (proc.at - state.prevCpu.at) / 1000
        if (totalDelta > 0 && seconds > 0) {
          cpuPercentSystem = ((totalDelta - idleDelta) / totalDelta) * 100
        }
      }
      state.prevCpu = { totalTicks: proc.cpuTotalTicks, idleTicks: proc.cpuIdleTicks, at: proc.at }
    }

    let recentFps = state.fps ?? 0
    if (settled.gfx !== undefined) {
      if (state.prevGfx !== undefined && settled.gfx.at > state.prevGfx.at) {
        const deltaFrames = settled.gfx.totalFrames - state.prevGfx.frames
        const seconds = (settled.gfx.at - state.prevGfx.at) / 1000
        if (seconds > 0) recentFps = deltaFrames >= 0 ? deltaFrames / seconds : 0
      }
      state.prevGfx = { frames: settled.gfx.totalFrames, at: settled.gfx.at }
      state.fps = recentFps
    }

    return buildSample({
      at: proc.at,
      startedAt: session.startedAt,
      cpuPercentApp,
      cpuPercentSystem,
      recentFps,
      availableKb: proc.availableKb,
      load1: proc.load1,
      memory: state.memory,
      gfx: state.gfx,
      thermal: state.thermal,
      battery: state.battery,
      disk: state.disk,
    })
  }

  /** The sampling loop; runs inside a task so it can be cancelled. */
  async function runMonitor(session, control) {
    const state = {
      pid: 0,
      prevProc: undefined,
      prevCpu: undefined,
      prevGfx: undefined,
      fps: 0,
      memory: undefined,
      gfx: undefined,
      thermal: undefined,
      battery: undefined,
      disk: undefined,
    }
    const target = session.package === '' ? '系统指标' : session.package
    control.log(`开始监测 ${target}：每 ${session.intervalMs}ms 一次${session.durationMs > 0 ? `，持续 ${formatDuration(session.durationMs)}` : ''}`)
    let tick = 0
    let stopReason = 'stopped'
    // A tick with no data means the device stopped answering; three in a row is
    // a disconnected device, not a blocking sample.
    let misses = 0
    try {
      for (;;) {
        if (control.signal.aborted) {
          stopReason = 'cancelled'
          break
        }
        if (session.samples.length >= session.maxSamples) {
          stopReason = 'max-samples'
          break
        }
        const tickStartedAt = clock()
        if (session.durationMs > 0 && tickStartedAt - session.startedAt >= session.durationMs) {
          stopReason = 'duration'
          break
        }
        const sample = await sampleOnce(session, state, tick, control.signal)
        if (sample !== undefined) {
          misses = 0
          session.samples.push(sample)
          const count = session.samples.length
          if (count === 1 || count % 5 === 0) {
            control.log(`#${count} CPU ${sample.cpuPercentApp}% · PSS ${sample.pssKbApp}KB · 掉帧 ${sample.jankPercent}% · ${sample.recentFps}fps`)
          }
        } else if (!control.signal.aborted) {
          misses += 1
          if (misses >= 3) {
            session.status = 'failed'
            session.error = '连续 3 次都读不到设备数据，监测已停止（设备可能断开了）。'
            stopReason = 'error'
            break
          }
        }
        tick += 1
        if (tick > MAX_SAMPLES_LIMIT) {
          stopReason = 'max-samples'
          break
        }
        const elapsed = clock() - session.startedAt
        const percent = session.durationMs > 0
          ? clamp((elapsed / session.durationMs) * 100, 0, 99)
          : clamp((session.samples.length / session.maxSamples) * 100, 0, 99)
        control.progress(percent, `已采样 ${session.samples.length} 次 · ${formatDuration(elapsed)}`)

        let waitMs = session.intervalMs - (clock() - tickStartedAt)
        if (session.durationMs > 0) {
          const remaining = session.durationMs - (clock() - session.startedAt)
          if (remaining <= 0) {
            stopReason = 'duration'
            break
          }
          waitMs = Math.min(waitMs, remaining)
        }
        if ((await sleep(Math.max(0, waitMs), control.signal)) === false) {
          stopReason = 'cancelled'
          break
        }
      }
    } catch (error) {
      session.error = oneLine(/** @type {any} */ (error)?.message ?? String(error), 300)
      session.status = 'failed'
      stopReason = 'error'
      logger.warn?.(`android-forge: perf monitor ${session.id} failed: ${session.error}`)
    }
    if (session.status !== 'failed') session.status = 'stopped'
    session.stopReason = stopReason
    session.endedAt = Math.round(clock())
    session.summary = summarizeSamples(session.samples)
    control.progress(100, `监测结束：${session.samples.length} 个样本（${stopReasonText(stopReason)}）`)
    control.log(`监测结束：${session.samples.length} 个样本，${stopReasonText(stopReason)}`)
    return { sessionId: session.id, sampleCount: session.samples.length, status: session.status, stopReason }
  }

  /** Start a monitoring session. */
  async function startMonitor(input = {}) {
    if (disposed) return { ok: false, message: '插件已卸载，无法开始监测。' }
    if (!adbReady()) return { ok: false, message: NO_ADB }
    if (tasks === null || typeof tasks.start !== 'function') {
      return { ok: false, message: '任务系统不可用，无法开始后台监测。' }
    }
    const running = [...sessionsById.values()].filter(session => session.status === 'running')
    if (running.length >= MAX_SESSIONS) {
      return {
        ok: false,
        message: `同时最多 ${MAX_SESSIONS} 个监测会话，请先停止一个（${running.map(session => session.id).join('、')}）。`,
      }
    }
    const serial = await resolveSerial(input.serial)
    if (serial === '') return { ok: false, message: '没有唯一可用的设备（没有设备或有多个），请用 serial 指定。' }
    const pkg = readPackage(input.package)
    if (pkg !== '' && !isSafePackage(pkg)) {
      return { ok: false, message: `包名「${oneLine(pkg, 80)}」不合法：只能是字母、数字、下划线和点。` }
    }
    const intervalMs = clampInt(input.intervalMs, 500, 60_000, 1_000)
    const durationMs = clampInt(input.durationMs, 0, MAX_MONITOR_DURATION_MS, 0)
    const maxSamples = clampInt(input.maxSamples, 10, MAX_SAMPLES_LIMIT, DEFAULT_MAX_SAMPLES)
    const title = typeof input.title === 'string' && input.title.trim() !== ''
      ? oneLine(input.title, 80)
      : (pkg === '' ? '系统性能监测' : `${pkg} 性能监测`)

    const session = {
      id: shortId('perf'),
      serial,
      package: pkg,
      title,
      intervalMs,
      durationMs,
      maxSamples,
      startedAt: Math.round(clock()),
      endedAt: 0,
      status: 'running',
      stopReason: '',
      error: '',
      taskId: '',
      samples: [],
      summary: undefined,
    }
    sessionsById.set(session.id, session)
    pruneSessions()

    let taskView
    try {
      taskView = tasks.start({
        kind: 'android-perf',
        title,
        run: async control => await runMonitor(session, control),
      })
    } catch (error) {
      sessionsById.delete(session.id)
      return { ok: false, message: `无法启动后台任务：${oneLine(/** @type {any} */ (error)?.message ?? String(error), 160)}` }
    }
    session.taskId = typeof taskView?.id === 'string' ? taskView.id : ''
    logger.debug?.(`android-forge: perf monitor ${session.id} started on ${serial}${pkg === '' ? '' : ` (${pkg})`}`)
    return cleanJson({
      ok: true,
      sessionId: session.id,
      taskId: session.taskId,
      status: session.status,
      serial,
      package: pkg,
      intervalMs,
      durationMs,
      maxSamples,
      startedAt: session.startedAt,
      message: `已开始监测${pkg === '' ? '系统指标' : ` ${pkg}`}：每 ${intervalMs}ms 一次，最多 ${maxSamples} 个样本${durationMs > 0 ? `，${formatDuration(durationMs)} 后自动停止` : ''}。`,
    })
  }

  /** Plain view of a session; `detailed` adds the samples. */
  function sessionView(session, viewOptions = {}) {
    const summary = summaryOfSession(session)
    /** @type {Record<string, any>} */
    const view = {
      id: session.id,
      serial: session.serial,
      package: session.package,
      title: session.title,
      status: session.status,
      stopReason: session.stopReason,
      taskId: session.taskId,
      intervalMs: session.intervalMs,
      durationMs: session.durationMs,
      maxSamples: session.maxSamples,
      startedAt: session.startedAt,
      elapsedMs: (session.endedAt > 0 ? session.endedAt : clock()) - session.startedAt,
      sampleCount: session.samples.length,
      summary,
    }
    if (session.endedAt > 0) view.endedAt = session.endedAt
    if (session.error !== '') view.error = session.error
    if (viewOptions.detailed === true) view.samples = session.samples.map(sample => ({ ...sample }))
    return view
  }

  /** Look up a session by id, or return `undefined`. */
  function findSession(sessionId) {
    return sessionsById.get(String(sessionId ?? ''))
  }

  /**
   * Keep the session list bounded: a long-lived profile that starts many short
   * sessions would otherwise hold every sample forever. Only finished sessions
   * are pruned, oldest first, and running ones are never touched.
   */
  function pruneSessions() {
    if (sessionsById.size <= MAX_SESSIONS_KEPT) return
    const finished = [...sessionsById.values()]
      .filter(session => session.status !== 'running')
      .sort((left, right) => left.startedAt - right.startedAt)
    while (sessionsById.size > MAX_SESSIONS_KEPT && finished.length > 0) {
      const victim = finished.shift()
      sessionsById.delete(victim.id)
    }
  }

  /**
   * A session's summary.
   *
   * A running session is recomputed on demand because its samples keep growing;
   * a finished one reuses the summary its sampling loop stored.
   */
  function summaryOfSession(session) {
    if (session.status === 'running') return summarizeSamples(session.samples)
    return session.summary ?? summarizeSamples(session.samples)
  }

  /** Stop a monitoring session (a no-op when it already stopped). */
  async function stopMonitor(input = {}) {
    const session = findSession(input.sessionId)
    if (session === undefined) {
      return { ok: false, message: `找不到监测会话「${oneLine(input.sessionId, 60)}」。` }
    }
    if (session.status === 'running' && tasks !== null) {
      try {
        tasks.cancel(session.taskId)
      } catch (error) {
        logger.warn?.(`android-forge: cannot cancel perf task ${session.taskId}: ${String(error)}`)
      }
      try {
        await tasks.wait(session.taskId, { timeoutMs: 10_000 })
      } catch {
        /* the loop still notices the abort on its own */
      }
      if (session.status === 'running') {
        // The task registry may have dropped the task; settle the session here so
        // its samples stay reportable.
        session.status = 'stopped'
        session.stopReason = 'cancelled'
        session.endedAt = Math.round(clock())
        session.summary = summarizeSamples(session.samples)
      }
    }
    const summary = summaryOfSession(session)
    return cleanJson({
      ok: true,
      sessionId: session.id,
      status: session.status,
      stopReason: session.stopReason,
      taskId: session.taskId,
      startedAt: session.startedAt,
      endedAt: session.endedAt > 0 ? session.endedAt : undefined,
      sampleCount: session.samples.length,
      durationSec: summary.durationSec,
      summary,
      message: `会话 ${session.id} 已停止：${session.samples.length} 个样本，${stopReasonText(session.stopReason)}。`,
    })
  }

  /** One session's status, including its live summary. */
  async function status(input = {}) {
    const session = findSession(input.sessionId)
    if (session === undefined) {
      return { ok: false, message: `找不到监测会话「${oneLine(input.sessionId, 60)}」。` }
    }
    const view = sessionView(session)
    const last = session.samples.length > 0 ? session.samples[session.samples.length - 1] : undefined
    return cleanJson({
      ok: true,
      sessionId: session.id,
      ...view,
      lastSample: last,
      taskStatus: tasks === null ? '' : (tasks.get?.(session.taskId)?.status ?? ''),
      message: session.status === 'running'
        ? `会话 ${session.id} 正在采样：已有 ${session.samples.length} 个样本。`
        : `会话 ${session.id} 已结束（${stopReasonText(session.stopReason)}）：${session.samples.length} 个样本。`,
    })
  }

  /** Every session, newest first, without the sample arrays. */
  async function sessions() {
    return cleanJson([...sessionsById.values()]
      .sort((left, right) => right.startedAt - left.startedAt)
      .map(session => sessionView(session)))
  }

  /** Write the CSV for a session and return the report. */
  async function report(input = {}) {
    const session = findSession(input.sessionId)
    if (session === undefined) {
      return { ok: false, message: `找不到监测会话「${oneLine(input.sessionId, 60)}」。` }
    }
    const summary = summarizeSamples(session.samples)
    // A running session keeps growing, so its cached summary is only stored once
    // it stopped; until then the report recomputes from the samples it writes.
    if (session.status !== 'running') session.summary = summary
    const csv = toCsv(session.samples)
    const directory = resolveSaveDir(input.saveDir)
    const csvPath = path.join(directory, `${session.id}.csv`)
    try {
      await mkdir(directory, { recursive: true })
      await writeFile(csvPath, csv, 'utf8')
    } catch (error) {
      return { ok: false, message: `无法写入 CSV：${oneLine(/** @type {any} */ (error)?.message ?? String(error), 200)}` }
    }
    const csvBytes = Buffer.byteLength(csv, 'utf8')
    const points = downsample(session.samples, REPORT_SAMPLE_POINTS)
    const message = summary.count === 0
      ? `会话 ${session.id} 还没有样本，CSV 只有表头（${csvBytes} 字节）。`
      : `会话 ${session.id}：${summary.count} 个样本 / ${formatDuration(summary.durationSec * 1000)}，CSV 已写入 ${csvPath}（${formatBytes(csvBytes)}）。`
    return cleanJson({
      ok: true,
      sessionId: session.id,
      status: session.status,
      stopReason: session.stopReason,
      package: session.package,
      serial: session.serial,
      sampleCount: summary.count,
      summary,
      samples: points,
      csvPath,
      csvBytes,
      message,
    })
  }

  /** Compare two sessions and say which way each metric moved. */
  async function compare(input = {}) {
    const baseSession = findSession(input.baseId)
    if (baseSession === undefined) {
      return { ok: false, message: `找不到基线会话「${oneLine(input.baseId, 60)}」。` }
    }
    const targetSession = findSession(input.targetId)
    if (targetSession === undefined) {
      return { ok: false, message: `找不到对比会话「${oneLine(input.targetId, 60)}」。` }
    }
    const baseSummary = summaryOfSession(baseSession)
    const targetSummary = summaryOfSession(targetSession)
    const comparison = compareSummaries(baseSummary, targetSummary)
    return cleanJson({
      ok: true,
      base: { ...baseSummary, sessionId: baseSession.id, package: baseSession.package, status: baseSession.status },
      target: { ...targetSummary, sessionId: targetSession.id, package: targetSession.package, status: targetSession.status },
      delta: comparison.delta,
      verdict: comparison.verdict,
      verdictKind: comparison.verdictKind,
      message: comparison.verdict,
    })
  }

  // -------------------------------------------------------------------------
  // Perfetto
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Heap / method trace
  // -------------------------------------------------------------------------

  /** Dump the app's Java heap and pull the hprof for Studio/MAT. */
  async function heap(input = {}) {
    if (disposed) return { ok: false, message: '插件已卸载，无法抓取堆转储。' }
    if (!adbReady()) return { ok: false, message: NO_ADB }
    const serial = await resolveSerial(input.serial)
    if (serial === '') return { ok: false, message: '没有唯一可用的设备（没有设备或有多个），请用 serial 指定。' }
    const pkg = readPackage(input.package)
    if (pkg === '' || !isSafePackage(pkg)) {
      return { ok: false, message: 'heap 需要合法的应用包名（字母、数字、下划线、点）。' }
    }
    const signal = input.signal
    const stamp = String(Date.now())
    const remotePath = `/data/local/tmp/forge-heap-${stamp}.hprof`
    const dumped = await shellText(serial, ['am', 'dumpheap', pkg, remotePath], {
      timeoutMs: 120_000,
      signal,
      maxOutputChars: 20_000,
    })
    if (dumped.cancelled || signal?.aborted === true) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return { ok: false, cancelled: true, message: '抓取堆转储已取消。' }
    }
    const sizeText = await shellText(serial, ['stat', '-c', '%s', remotePath], { timeoutMs: 10_000, signal })
    const remoteBytes = toInt(sizeText.text)
    if (!dumped.ok || !(remoteBytes > 0)) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return {
        ok: false,
        message: `am dumpheap 失败：${oneLine(dumped.error || dumped.output || '没有生成 hprof（应用需要是 debuggable 的 debug 构建）', 300)}`,
      }
    }
    const directory = resolveSaveDir(input.outDir ?? input.saveDir)
    const localPath = path.join(directory, `heap-${stamp}.hprof`)
    try {
      await mkdir(directory, { recursive: true })
    } catch (error) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return { ok: false, message: `无法创建堆转储目录：${oneLine(String(error?.message ?? error), 160)}` }
    }
    const pulled = await adb.run(['pull', remotePath, localPath], { serial, timeoutMs: 180_000, mustSucceed: false, signal })
    await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
    if (pulled?.ok !== true) {
      return { ok: false, message: `hprof 已生成，但取回失败：${oneLine(pulled?.stderr || pulled?.stdout || 'adb pull 失败', 200)}` }
    }
    let bytes = 0
    try { bytes = (await stat(localPath)).size } catch { bytes = remoteBytes }
    return cleanJson({
      ok: true,
      package: pkg,
      serial,
      localPath,
      bytes,
      message: `堆转储已保存（${formatBytes(bytes)}）：${localPath}。用 Android Studio 的 Memory Profiler 或 MAT 打开。`,
    })
  }

  /** Record a method trace for N seconds and pull the .trace file. */
  async function methodTrace(input = {}) {
    if (disposed) return { ok: false, message: '插件已卸载，无法抓取方法 trace。' }
    if (!adbReady()) return { ok: false, message: NO_ADB }
    const serial = await resolveSerial(input.serial)
    if (serial === '') return { ok: false, message: '没有唯一可用的设备（没有设备或有多个），请用 serial 指定。' }
    const pkg = readPackage(input.package)
    if (pkg === '' || !isSafePackage(pkg)) {
      return { ok: false, message: 'method-trace 需要合法的应用包名（字母、数字、下划线、点）。' }
    }
    const signal = input.signal
    const seconds = clampInt(input.seconds, 3, 60, 10)
    const stamp = String(Date.now())
    const remotePath = `/data/local/tmp/forge-method-${stamp}.trace`
    const started = await shellText(serial, ['am', 'profile', 'start', pkg, remotePath], {
      timeoutMs: 20_000,
      signal,
      maxOutputChars: 20_000,
    })
    if (!started.ok) {
      return { ok: false, message: `am profile start 失败：${oneLine(started.error || started.output, 300)}` }
    }
    const slept = await sleep(seconds * 1000, signal)
    if (slept === false || signal?.aborted === true) {
      // Stop without the aborted signal: an aborted process helper spawns then
      // immediately kills, which would leave the app tracing forever.
      await shellText(serial, ['am', 'profile', 'stop', pkg], { timeoutMs: 30_000 })
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return { ok: false, cancelled: true, message: '方法 trace 已取消，已请求停止 profiler。' }
    }
    const stopped = await shellText(serial, ['am', 'profile', 'stop', pkg], { timeoutMs: 30_000, maxOutputChars: 20_000 })
    const sizeText = await shellText(serial, ['stat', '-c', '%s', remotePath], { timeoutMs: 10_000, signal })
    const remoteBytes = toInt(sizeText.text)
    if (!stopped.ok || !(remoteBytes > 0)) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return {
        ok: false,
        message: `方法 trace 没有生成（应用需要是 debuggable 的 debug 构建）：${oneLine(stopped.error || stopped.output || '文件为空', 300)}`,
      }
    }
    const directory = resolveSaveDir(input.outDir ?? input.saveDir)
    const localPath = path.join(directory, `method-${stamp}.trace`)
    try {
      await mkdir(directory, { recursive: true })
    } catch (error) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return { ok: false, message: `无法创建方法 trace 目录：${oneLine(String(error?.message ?? error), 160)}` }
    }
    const pulled = await adb.run(['pull', remotePath, localPath], { serial, timeoutMs: 180_000, mustSucceed: false, signal })
    await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
    if (pulled?.ok !== true) {
      return { ok: false, message: `方法 trace 已生成，但取回失败：${oneLine(pulled?.stderr || pulled?.stdout || 'adb pull 失败', 200)}` }
    }
    let bytes = 0
    try { bytes = (await stat(localPath)).size } catch { bytes = remoteBytes }
    return cleanJson({
      ok: true,
      package: pkg,
      serial,
      seconds,
      localPath,
      bytes,
      message: `方法 trace 已保存（${seconds}s，${formatBytes(bytes)}）：${localPath}。用 Android Studio 的 CPU Profiler 打开。`,
    })
  }

  /** Capture a Perfetto trace and pull it back to the working directory. */
  async function trace(input = {}) {
    if (disposed) return { ok: false, message: '插件已卸载，无法抓取 trace。' }
    if (!adbReady()) return { ok: false, message: NO_ADB }
    const serial = await resolveSerial(input.serial)
    if (serial === '') return { ok: false, message: '没有唯一可用的设备（没有设备或有多个），请用 serial 指定。' }
    const requested = toInt(input.seconds, 10)
    const seconds = clampInt(input.seconds, TRACE_MIN_SECONDS, TRACE_MAX_SECONDS, 10)
    const pkg = readPackage(input.package)
    if (pkg !== '' && !isSafePackage(pkg)) {
      return { ok: false, message: `包名「${oneLine(pkg, 80)}」不合法：只能是字母、数字、下划线和点。` }
    }
    const signal = input.signal

    const version = await shellText(serial, ['perfetto', '--version'], { timeoutMs: 10_000, signal })
    if (!/perfetto/i.test(version.output)) {
      return {
        ok: false,
        message: `设备上没有 perfetto（Android 10+ 一般都有），无法抓取 trace${version.output === '' ? '' : `：${oneLine(version.output, 120)}`}`,
      }
    }
    const versionLine = oneLine(version.text.split(/\r?\n/).find(line => /perfetto/i.test(line)) ?? version.text, 60)

    const stamp = String(Date.now())
    const remotePath = `${REMOTE_TRACE_DIR}/forge-${stamp}.trace`
    const argv = ['perfetto', '-o', remotePath, '-t', `${seconds}s`, ...TRACE_CATEGORIES]
    if (pkg !== '') argv.push('--app', pkg)

    const startedAt = clock()
    const result = await shellText(serial, argv, {
      timeoutMs: seconds * 1000 + 20_000,
      signal,
      maxOutputChars: 200_000,
    })
    const elapsedMs = Math.round(clock() - startedAt)
    if (result.cancelled || signal?.aborted === true) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return { ok: false, cancelled: true, message: '抓取 trace 已取消，远端临时文件已清理。' }
    }
    const wrote = /Wrote\s+(\d+)\s+bytes/.exec(result.output)
    if (!result.ok && wrote === null) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return {
        ok: false,
        message: `perfetto 抓取失败：${oneLine(result.error || result.output || '没有输出', 300)}`,
        seconds,
        elapsedMs,
      }
    }
    if (wrote !== null && toInt(wrote[1]) <= 0) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return { ok: false, message: 'perfetto 抓到的 trace 是空的（0 字节），可能是数据源都没启用。' }
    }

    const directory = resolveSaveDir(input.outDir ?? input.saveDir)
    const localPath = path.join(directory, `trace-${stamp}.trace`)
    try {
      await mkdir(directory, { recursive: true })
    } catch (error) {
      await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })
      return { ok: false, message: `无法创建 trace 目录 ${directory}：${oneLine(/** @type {any} */ (error)?.message ?? String(error), 160)}` }
    }

    let pulled
    try {
      pulled = await adb.run(['pull', remotePath, localPath], {
        serial,
        timeoutMs: 120_000,
        mustSucceed: false,
        signal,
      })
    } catch (error) {
      pulled = { ok: false, stderr: oneLine(/** @type {any} */ (error)?.message ?? String(error), 160) }
    }
    await shellText(serial, ['rm', '-f', remotePath], { timeoutMs: 10_000 })

    if (pulled?.ok !== true) {
      return {
        ok: false,
        message: `trace 已生成，但从设备取回失败：${oneLine(pulled?.stderr || pulled?.stdout || 'adb pull 失败', 200)}`,
        remotePath,
      }
    }
    let bytes = 0
    try {
      const info = await stat(localPath)
      bytes = info.size
    } catch {
      bytes = 0
    }
    if (bytes <= 0) {
      return { ok: false, message: `trace 文件取回后是空的：${localPath}` }
    }
    logger.debug?.(`android-forge: perfetto trace ${localPath} (${bytes} bytes, ${elapsedMs}ms)`)
    const clamped = requested !== seconds ? `（请求 ${requested} 秒，按 ${TRACE_MIN_SECONDS}–${TRACE_MAX_SECONDS} 秒的范围取 ${seconds} 秒）` : ''
    return cleanJson({
      ok: true,
      path: localPath,
      bytes,
      seconds,
      serial,
      package: pkg,
      perfettoVersion: versionLine,
      elapsedMs,
      requestedSeconds: clamped === '' ? undefined : requested,
      message: `已抓取 ${seconds} 秒 trace${clamped}（${formatBytes(bytes)}）：${localPath}。用 https://ui.perfetto.dev 打开这个文件。`,
    })
  }

  /** Stop every session and forget the cache (plugin unload). */
  function dispose() {
    disposed = true
    for (const session of sessionsById.values()) {
      if (session.status === 'running' && tasks !== null) {
        try {
          tasks.cancel(session.taskId)
        } catch {
          /* ignore */
        }
      }
    }
    sessionsById.clear()
  }

  /** Test hook: every session with its samples, as lossless JSON. */
  function __sessions() {
    return cleanJson([...sessionsById.values()].map(session => sessionView(session, { detailed: true })))
  }

  return { snapshot, startMonitor, stopMonitor, status, sessions, report, compare, trace, heap, methodTrace, dispose, __sessions }
}

