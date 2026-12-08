/**
 * Small pure helpers shared by the Host half.
 *
 * Nothing here touches the filesystem or spawns a process; `process.js` owns
 * execution and `env.js` owns discovery. Keeping these pure makes them cheap to
 * unit-test with the Electron-as-Node runner used by this workspace.
 *
 * @module dsh-android-forge/lib/util
 */

import { randomUUID } from 'node:crypto'
import path from 'node:path'

/** Longest text a single tool sentence keeps before it is clipped. */
export const DEFAULT_TEXT_LIMIT = 4_000

/**
 * Trim a value to a bounded length, keeping the tail when `fromEnd` is set.
 * @param {unknown} value
 * @param {number} limit
 * @param {{ fromEnd?: boolean }} [options]
 */
export function clip(value, limit = DEFAULT_TEXT_LIMIT, options = {}) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text.length <= limit) return text
  const marker = `…（已截断 ${text.length - limit} 字符）`
  if (options.fromEnd === true) return `${marker}\n${text.slice(text.length - limit)}`
  return `${text.slice(0, limit)}\n${marker}`
}

/** Collapse a multi-line message into one sentence. */
export function oneLine(value, limit = 300) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/**
 * Remove control sequences a Windows console tool may emit: ANSI escapes,
 * backspace redraws, and carriage-return progress bars.
 * @param {string} text
 */
export function stripAnsi(text) {
  return String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001B\][^\u0007]*\u0007/g, '')
}

/**
 * Turn a progress-bar-heavy stream into readable lines: `\r` segments collapse
 * to their last frame, and backspace runs are applied.
 * @param {string} text
 */
export function squashProgress(text) {
  const applied = String(text ?? '').replace(/[^\n]*\b\b[^\n]*/g, segment => {
    let out = ''
    for (const char of segment) {
      if (char === '\b') out = out.slice(0, -1)
      else out += char
    }
    return out
  })
  return stripAnsi(applied)
    .split(/\r?\n/)
    .map(line => line.split('\r').filter(part => part !== '').pop() ?? line)
    .join('\n')
}

/**
 * Recursively convert a value into lossless JSON: drop `undefined`, replace
 * non-finite numbers, and unwrap class instances into plain objects.
 * Tool results must satisfy this because the executor rejects anything else.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cleanJson(value) {
  if (value === null) return /** @type {any} */ (null)
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return /** @type {any} */ (Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : 0)
  if (type === 'bigint') return /** @type {any} */ (Number(value))
  if (type === 'undefined' || type === 'function' || type === 'symbol') return /** @type {any} */ (undefined)
  if (Array.isArray(value)) {
    return /** @type {any} */ (value.map(entry => {
      const next = cleanJson(entry)
      return next === undefined ? null : next
    }))
  }
  if (value instanceof Error) {
    return /** @type {any} */ ({
      name: value.name,
      message: value.message,
      ...(typeof value.code === 'string' ? { code: value.code } : {}),
    })
  }
  if (value instanceof Date) return /** @type {any} */ (value.toISOString())
  if (type === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [key, entry] of Object.entries(/** @type {any} */ (value))) {
      const next = cleanJson(entry)
      if (next !== undefined) out[key] = next
    }
    return /** @type {any} */ (out)
  }
  return /** @type {any} */ (String(value))
}

/** Sleep for a bounded duration, optionally abortable. */
export function sleep(ms, signal) {
  const bounded = Math.max(0, Math.min(Number(ms) || 0, 86_400_000))
  return new Promise(resolve => {
    if (signal?.aborted === true) {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve(true)
    }, bounded)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** Human byte size. */
export function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '未知'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  const shown = unit === 0 || size >= 100 ? String(Math.round(size)) : size.toFixed(1).replace(/\.0$/, '')
  return `${shown} ${units[unit]}`
}

/** Short duration such as `1.4s`, `12s`, `3m 05s`. */
export function formatDuration(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return '未知'
  if (value < 1000) return `${Math.round(value)}ms`
  const seconds = value / 1000
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  if (minutes < 60) return `${minutes}m ${String(rest).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}

/** Expand a leading `~` and normalise separators; an empty string stays empty. */
export function expandPath(input, home) {
  const raw = typeof input === 'string' ? input.trim().replace(/^"(.*)"$/, '$1') : ''
  if (raw === '') return ''
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(home, raw.slice(2))
  return path.normalize(raw)
}

/** True when a buffer starts with the PNG signature. */
export function isPngBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return false
  return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
}

/** Read width/height from a PNG buffer, or `undefined` when it is not a PNG. */
export function pngSize(buffer) {
  if (!isPngBuffer(buffer)) return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** True when the PNG ends with an IEND chunk (a complete capture).
 *
 * `android screen capture --annotate` appends its feature map *after* the IEND
 * chunk, so the marker is searched anywhere rather than only at the tail; 8
 * bytes before it must be the zero-length chunk header of IEND.
 */
export function isCompletePng(buffer) {
  if (!isPngBuffer(buffer) || buffer.length < 12) return false
  const index = buffer.lastIndexOf('IEND')
  if (index < 8) return false
  // Validate the IEND chunk's length field (0) immediately before the type.
  return buffer.readUInt32BE(index - 4) === 0
}

/** A short opaque id for tasks and one-shot records. */
export function shortId(prefix = '') {
  const id = randomUUID().replace(/-/g, '').slice(0, 12)
  return prefix === '' ? id : `${prefix}-${id}`
}

/** Escape a string for use inside a regular expression. */
export function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** First non-empty string among the arguments. */
export function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/** Clamp an integer with a fallback. */
export function clampInt(value, min, max, fallback) {
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    const parsed = Math.trunc(Number(value))
    return Math.min(max, Math.max(min, parsed))
  }
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** Group array entries by a key function, preserving insertion order. */
export function groupBy(rows, keyOf) {
  const groups = new Map()
  for (const row of rows) {
    const key = keyOf(row)
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [row])
    else bucket.push(row)
  }
  return groups
}

/** Compare version-ish strings (`35.0.0`) descending, newest first. */
export function compareVersionsDesc(a, b) {
  const parse = value => String(value ?? '').split(/[^0-9]+/).filter(part => part !== '').map(Number)
  const left = parse(a)
  const right = parse(b)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (right[index] ?? 0) - (left[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** Render a table of rows as `label: value` lines. */
export function fieldLines(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
}
