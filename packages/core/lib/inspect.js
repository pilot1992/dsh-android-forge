/**
 * Screen capture and view-hierarchy inspection.
 *
 * Two very different sources produce a screenshot and a layout on this
 * machine, and an agent should not have to care which answered:
 *
 * - the modern `android` CLI (`screen capture`, `layout`) is preferred while
 *   the toolchain setting is not `classic`: it returns a *semantic* layout
 *   (already flattened, with `center` coordinates and an `interactions` list)
 *   and can draw numbered boxes on a capture so the agent can say "tap #3";
 * - plain adb (`exec-out screencap -p`, `uiautomator dump`) is the fallback.
 *   `uiautomator` is killed with exit 137 on the MuMu images installed here,
 *   so the fallback is a real safety net, not an equivalent path.
 *
 * Both layout sources are normalised into one node shape, and one text
 * renderer turns that into the indented outline the model reads. Every step is
 * bounded: node caps, line caps, and process timeouts.
 *
 * Two verified quirks of the CLI are encoded here:
 * - it writes GBK-encoded JSON to *stdout* but UTF-8 to a *file*, so layout
 *   dumps are read from a file and decoded with a UTF-8 → GBK fallback;
 * - `screen capture` exits 0 even when it wrote nothing (unknown serial), so a
 *   capture is only accepted after the PNG on disk is validated.
 *
 * @module dsh-android-forge/lib/inspect
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import path from 'node:path'
import { runProcess } from './process.js'
import { clampInt, isPngBuffer, oneLine, pngSize, shortId } from './util.js'

/** Hard ceiling for one hierarchy read, matching the contract's node budget. */
export const MAX_UI_NODES = 4_000

/** How many lines the text outline may print before it is cut off. */
export const MAX_TEXT_LINES = 400

/** Longest text/description shown for one node in the outline. */
export const MAX_NODE_TEXT = 80

/** `android layout` needs a moment; a cold CLI start is ~3s on this machine. */
const CLI_LAYOUT_TIMEOUT_MS = 90_000

/** An annotated capture is slightly slower than a plain one. */
const CLI_CAPTURE_TIMEOUT_MS = 90_000

/** `screen resolve` re-detects boxes from the PNG, ~1s for 30 labels. */
const CLI_RESOLVE_TIMEOUT_MS = 60_000

/** Typing waits for the element (bounded by MAX_INPUT_WAIT_MS) then commits. */
const CLI_INPUT_TIMEOUT_MS = 60_000

/** How much CLI output a failure message may quote. */
const MAX_QUOTED_CLI_OUTPUT = 300

/** Labels are numbered from 1; probe this many in chunks until one is unresolved. */
const ANNOTATE_MAX_LABELS = 120

/** How many labels one `screen resolve` call asks for. */
const ANNOTATE_CHUNK = 40

/** How many annotate probes are allowed, so a misbehaving CLI stays cheap. */
const ANNOTATE_MAX_CHUNKS = 3

/** Ceiling on parsed annotation boxes (a launcher screen had ~60). */
const MAX_ANNOTATIONS = 400

/** Longest the CLI is asked to wait for a target element, in milliseconds. */
const MAX_INPUT_WAIT_MS = 5_000

/** Longest text one `input text` call may carry. */
const MAX_INPUT_TEXT = 2_000

/** A layout JSON bigger than this is not one screen's hierarchy. */
const MAX_LAYOUT_BYTES = 24 * 1024 * 1024

/** A PNG smaller than this cannot hold an IHDR + IEND. */
const MIN_PNG_BYTES = 64

/** Serials longer than this are not real; keeps file names and argv sane. */
const MAX_SERIAL_CHARS = 200

/* ------------------------------------------------------------------ helpers */

/** `android.widget.TextView` → `TextView`; empty class falls back to `Node`. */
export function shortClassName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return 'Node'
  const cut = text.lastIndexOf('.')
  const last = cut === -1 ? text : text.slice(cut + 1)
  return last === '' ? text : last
}

/** Shorten a resource id for the outline: `pkg:id/name` → `name`. */
export function shortResourceId(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  const slash = text.lastIndexOf('/')
  return slash === -1 ? text : text.slice(slash + 1)
}

/**
 * Decode bytes a Windows console tool wrote to its pipe.
 *
 * `android` prints GBK on a zh-CN console while its `--output` files are UTF-8.
 * `TextDecoder('gbk')` exists in this Node build; if it did not, the UTF-8
 * decode (with replacement characters) is the remaining best effort.
 * @param {Buffer} buffer
 */
export function decodeCliText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return ''
  const utf8 = buffer.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    const gbk = new TextDecoder('gbk').decode(buffer)
    return gbk.includes('\uFFFD') ? utf8 : gbk
  } catch {
    return utf8
  }
}

/** Parse `[x1,y1][x2,y2]` (and `x1,y1,x2,y2`) into a rectangle. */
export function parseBoundsText(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { x1: 0, y1: 0, x2: 0, y2: 0 }
  const pairs = /\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/.exec(text)
  if (pairs !== null) {
    return { x1: Number(pairs[1]), y1: Number(pairs[2]), x2: Number(pairs[3]), y2: Number(pairs[4]) }
  }
  const flat = text.split(/[^-\d]+/).filter(part => part !== '')
  if (flat.length === 4) {
    return { x1: Number(flat[0]), y1: Number(flat[1]), x2: Number(flat[2]), y2: Number(flat[3]) }
  }
  return { x1: 0, y1: 0, x2: 0, y2: 0 }
}

/** Parse `[x,y]` (or `x,y`) into a point, or `undefined`. */
export function parsePointText(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const match = /\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/.exec(text)
  if (match !== null) return { x: Number(match[1]), y: Number(match[2]) }
  const flat = text.split(/[^-\d]+/).filter(part => part !== '')
  if (flat.length === 2) return { x: Number(flat[0]), y: Number(flat[1]) }
  return undefined
}

/**
 * Pixel size of a rectangle.
 *
 * The CLI reports inclusive bottom/right, but an element whose right edge
 * equals its left edge is a 1px line and unusable as a tap target, so the
 * "zero area" test the contract asks for is `x2 > x1 && y2 > y1`.
 */
export function boundsSize(bounds) {
  if (bounds === undefined || bounds === null) return { width: 0, height: 0 }
  return { width: Math.max(0, bounds.x2 - bounds.x1), height: Math.max(0, bounds.y2 - bounds.y1) }
}

/** A stable file-name segment for a serial (`127.0.0.1:16384` → `127.0.0.1-16384`). */
export function sanitizeSerialName(serial) {
  const text = typeof serial === 'string' ? serial.trim() : ''
  const cleaned = text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned === '' ? 'device' : cleaned.slice(0, 60)
}

/** `20261207-141500-123` — sortable, file-system safe, unique per millisecond. */
export function timestampName(date) {
  const now = date instanceof Date ? date : new Date()
  const pad = (value, size = 2) => String(value).padStart(size, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    + `-${pad(now.getMilliseconds(), 3)}`
}

/** Pull the path out of the CLI's `Screenshot written to …` line. */
export function parseWrittenPath(text) {
  const match = /written to\s+(.+)$/im.exec(typeof text === 'string' ? text : '')
  return (match?.[1] ?? '').trim().replace(/^["']|["']$/g, '')
}

/* ------------------------------------------------------- layout: normalise */

/** True when an `interactions` entry names `flag` (`LONG_CLICKABLE` ≈ `LONGCLICKABLE`). */
function hasFlag(interactions, flag) {
  for (const entry of interactions) {
    if (typeof entry !== 'string') continue
    if (entry.replace(/[^A-Za-z]/g, '').toUpperCase() === flag) return true
  }
  return false
}

/** Read the interaction flags of a node, from either source's vocabulary. */
function readFlags(source) {
  const interactions = Array.isArray(source.interactions) ? source.interactions : []
  // The CLI also reports a `state` array (`FOCUSED`, `CHECKED`, …) next to
  // `interactions`; both describe the same flags, so they are read together.
  const states = Array.isArray(source.state) ? source.state : []
  const flags = [...interactions, ...states]
  const clickable = hasFlag(interactions, 'CLICKABLE') || source.clickable === true || source.clickable === 'true'
  const longClickable = hasFlag(interactions, 'LONGCLICKABLE') || source['long-clickable'] === 'true'
  const focusable = hasFlag(interactions, 'FOCUSABLE') || hasFlag(states, 'FOCUSED') || source.focusable === 'true'
  const scrollable = hasFlag(interactions, 'SCROLLABLE') || source.scrollable === 'true'
  const editable = hasFlag(flags, 'EDITABLE') || source.editable === 'true'
  const checked = hasFlag(flags, 'CHECKED') || source.checked === 'true'
  const selected = hasFlag(flags, 'SELECTED') || source.selected === 'true'
  const disabled = hasFlag(flags, 'DISABLED') || source.enabled === 'false'
  return {
    clickable,
    // Long-clickable is reported even on a clickable node: "long press for a
    // menu" is an affordance the agent should see, not a synonym to hide.
    longClickable,
    focusable,
    scrollable,
    editable,
    checked,
    selected,
    enabled: !disabled,
  }
}

/** `com.example:id/x` → `com.example`, or an empty string. */
function packageHintOf(id) {
  const cut = id.indexOf(':')
  return cut <= 0 ? '' : id.slice(0, cut)
}

/**
 * One node shape for both sources, so downstream code never branches on where
 * the hierarchy came from.
 *
 * `longClickable`, `editable`, `hidden` and `offScreen` are extensions beyond
 * the contract shape: the first two are needed to render flags, the last two to
 * tell an off-screen node apart from an empty one, and the CLI is the only
 * source that reports them.
 *
 * @param {Record<string, any>} source raw CLI JSON node or parsed XML attributes
 */
export function createUiNode(source) {
  const bounds = parseBoundsText(typeof source.bounds === 'string' ? source.bounds : undefined)
  const center = parsePointText(typeof source.center === 'string' ? source.center : undefined)
  const flags = readFlags(source)
  const id = typeof source['resource-id'] === 'string' ? source['resource-id'] : ''
  return {
    index: 0,
    class: typeof source.class === 'string' ? source.class : '',
    text: typeof source.text === 'string' ? source.text : '',
    desc: typeof source['content-desc'] === 'string' ? source['content-desc'] : '',
    id,
    bounds,
    center: center ?? {
      x: Math.round((bounds.x1 + bounds.x2) / 2),
      y: Math.round((bounds.y1 + bounds.y2) / 2),
    },
    clickable: flags.clickable,
    focusable: flags.focusable,
    scrollable: flags.scrollable,
    enabled: flags.enabled,
    checked: flags.checked,
    selected: flags.selected,
    package: typeof source.package === 'string' && source.package !== '' ? source.package : packageHintOf(id),
    longClickable: flags.longClickable,
    editable: flags.editable,
    hidden: source.hidden === true,
    offScreen: source['off-screen'] === true,
    children: [],
  }
}

/** Visit a CLI JSON node and map it into the shared shape. */
function convertLayoutNode(raw, state, maxNodes) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (state.count >= maxNodes) {
    state.truncated = true
    return null
  }
  state.count += 1
  const node = createUiNode(raw)
  node.index = state.index
  state.index += 1
  // Window children live under `content`, deeper nodes under `children`.
  const children = Array.isArray(raw.children)
    ? raw.children
    : (Array.isArray(raw.content) ? raw.content : [])
  for (const child of children) {
    if (state.count >= maxNodes) {
      state.truncated = true
      break
    }
    const converted = convertLayoutNode(child, state, maxNodes)
    if (converted !== null) node.children.push(converted)
  }
  return node
}

/**
 * Parse the JSON written by `android layout --pretty`.
 *
 * The CLI's keys are hyphenated (`window-title`, `content-desc`, `off-screen`)
 * and nesting changes between window level (`content`) and node level
 * (`children`); both spellings are accepted so a schema tweak on either side
 * does not break the reader. A bare node object is also accepted, because the
 * CLI returns a single object when only one window is visible.
 *
 * @param {unknown} raw parsed JSON
 * @param {{ maxNodes?: number }} [options]
 */
export function normalizeLayoutJson(raw, options = {}) {
  const maxNodes = clampInt(options.maxNodes, 1, MAX_UI_NODES, MAX_UI_NODES)
  const state = { count: 0, index: 0, truncated: false }
  const roots = Array.isArray(raw)
    ? raw
    : (raw !== null && typeof raw === 'object' && Array.isArray(/** @type {any} */ (raw).windows)
      ? /** @type {any} */ (raw).windows
      : (raw !== null && typeof raw === 'object' ? [raw] : []))
  const windows = []
  for (const entry of roots) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (state.count >= maxNodes) {
      state.truncated = true
      break
    }
    const window = /** @type {Record<string, any>} */ (entry)
    const children = Array.isArray(window.content)
      ? window.content
      : (Array.isArray(window.children) ? window.children : [])
    const converted = []
    for (const child of children) {
      const node = convertLayoutNode(child, state, maxNodes)
      if (node !== null) converted.push(node)
    }
    windows.push({
      title: typeof window['window-title'] === 'string' ? window['window-title'] : '',
      type: typeof window.type === 'string' && window.type !== '' ? window.type : 'WINDOW',
      layer: Number.isFinite(window.layer) ? window.layer : 0,
      active: window.active === true,
      focused: window.focused === true,
      // The CLI's right/bottom are the last visible pixel (`[0,0][2399,1079]`
      // on a 2400x1080 screen); uiautomator's are exclusive. Both spellings are
      // kept apart so `screen` is exact for each source.
      inclusiveBounds: true,
      bounds: parseBoundsText(typeof window.bounds === 'string' ? window.bounds : undefined),
      children: converted,
    })
  }
  return {
    ok: windows.length > 0,
    screen: screenOf(windows),
    windows,
    nodeCount: state.count,
    truncated: state.truncated,
  }
}

/** True pixel width/height of a window rectangle, honouring inclusive bounds. */
function windowSize(bounds, inclusive) {
  const size = boundsSize(bounds)
  return inclusive
    ? { width: size.width > 0 ? size.width + 1 : 0, height: size.height > 0 ? size.height + 1 : 0 }
    : size
}

/** Union of the window rectangles, in real screen pixels. */
function screenOf(windows) {
  let width = 0
  let height = 0
  for (const window of windows) {
    const size = windowSize(window.bounds, window.inclusiveBounds === true)
    if (size.width <= 0 && size.height <= 0) continue
    width = Math.max(width, size.width)
    height = Math.max(height, size.height)
  }
  return width > 0 && height > 0 ? { width, height } : undefined
}

/* ------------------------------------------------------------ layout: XML */

/** Convert a code point, dropping values a String cannot hold. */
function safeCodePoint(value) {
  if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) return ''
  try {
    return String.fromCodePoint(value)
  } catch {
    return ''
  }
}

/** Decode the entities `uiautomator` emits, including numeric references. */
export function decodeXmlEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** `key="value"` pairs of one start tag. Unquoted or broken attributes are skipped. */
function parseXmlAttributes(source) {
  const attributes = {}
  const pattern = /([A-Za-z0-9:_-]+)\s*=\s*"([^"]*)"/g
  let match
  while ((match = pattern.exec(source)) !== null) attributes[match[1]] = decodeXmlEntities(match[2])
  return attributes
}

/**
 * Parse a `uiautomator dump` hierarchy.
 *
 * A forward scan with an explicit stack, not a DOM parser: the dump is machine
 * generated, has no namespaces or CDATA, and is occasionally truncated (the
 * MuMu images kill the process mid-write) — a tolerant scanner recovers a
 * usable prefix from output a strict parser would reject.
 *
 * @param {string} xml
 * @param {{ maxNodes?: number }} [options]
 */
export function parseUiXml(xml, options = {}) {
  const maxNodes = clampInt(options.maxNodes, 1, MAX_UI_NODES, MAX_UI_NODES)
  const source = typeof xml === 'string' ? xml : ''
  /** @type {{ children: any[] }} */
  const root = { children: [] }
  const stack = [root]
  const pattern = /<node\b([^>]*?)(\/?)>|<\/node\s*>/g
  let count = 0
  let truncated = false
  let index = 0
  let match
  while ((match = pattern.exec(source)) !== null) {
    if (match[0].startsWith('</')) {
      if (stack.length > 1) stack.pop()
      continue
    }
    if (count >= maxNodes) {
      truncated = true
      break
    }
    count += 1
    const node = createUiNode(parseXmlAttributes(match[1]))
    node.index = index
    index += 1
    stack[stack.length - 1].children.push(node)
    if (match[2] !== '/') stack.push(node)
  }
  // The screen rectangle lives on <hierarchy>, else on the first root node.
  // Only an explicit attribute counts: parseBoundsText returns a zero rectangle
  // for "no bounds at all", which must not shadow the root node's own bounds.
  const hierarchy = /<hierarchy\b([^>]*)>/.exec(source)
  const hierarchyAttributes = hierarchy === null ? {} : parseXmlAttributes(hierarchy[1])
  const hierarchyBounds = hierarchyAttributes.bounds === undefined
    ? undefined
    : parseBoundsText(hierarchyAttributes.bounds)
  const rootBounds = hierarchyBounds ?? root.children[0]?.bounds
  const windows = root.children.length === 0
    ? []
    : [{
        title: '',
        type: 'APPLICATION',
        layer: 0,
        active: true,
        focused: true,
        // uiautomator reports exclusive right/bottom, unlike the CLI.
        inclusiveBounds: false,
        bounds: rootBounds ?? { x1: 0, y1: 0, x2: 0, y2: 0 },
        children: root.children,
      }]
  return {
    ok: windows.length > 0,
    screen: screenOf(windows),
    windows,
    nodeCount: count,
    truncated,
    // Only a dump with no <node> at all is unreadable; a partial tree still renders.
    malformed: count === 0,
  }
}

/* --------------------------------------------------------- text rendering */

/** True when a node has a rectangle an agent could tap. */
function nodeVisible(node) {
  if (node.hidden === true || node.offScreen === true) return false
  const { width, height } = boundsSize(node.bounds)
  return width > 0 && height > 0
}

/** True when the agent can act on the node. */
function nodeInteractive(node) {
  return node.clickable === true || node.longClickable === true
    || node.scrollable === true || node.editable === true
}

/**
 * Decide what the outline shows.
 *
 * The contract's rule: a node earns a line when it carries a label, an id, or
 * an interaction; invisible (zero-area / off-screen / hidden) nodes are dropped
 * unless `includeOffscreen`. `clickableOnly` narrows it to actionable nodes.
 * @param {Record<string, any>} node
 * @param {{ clickableOnly?: boolean, includeOffscreen?: boolean }} options
 */
function nodeWanted(node, options) {
  if (options.includeOffscreen !== true && !nodeVisible(node)) return false
  if (options.clickableOnly === true) return nodeInteractive(node)
  if (nodeInteractive(node)) return true
  if (node.text !== '' || node.desc !== '') return true
  return node.id !== ''
}

/**
 * Depth-first walk that keeps wanted nodes plus the ancestors needed to reach
 * them, flattened into printable rows.
 *
 * An unwanted node still passes its kept children up at the *same* depth, so an
 * anonymous wrapper does not indent the outline — the text stays a picture of
 * what is on screen rather than of the view hierarchy.
 *
 * @param {Array<Record<string, any>>} children
 * @param {{ clickableOnly?: boolean, includeOffscreen?: boolean }} [options]
 */
export function collectUiRows(children, options = {}) {
  /** @type {Array<{ node: Record<string, any>, depth: number }>} */
  const rows = []
  const walk = (nodes, depth) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const wanted = nodeWanted(node, options)
      if (wanted) rows.push({ node, depth })
      // A skipped wrapper does not indent its children: they are on screen at
      // the same level as anything else the outline prints there.
      walk(node.children, wanted ? depth + 1 : depth)
    }
  }
  walk(children, 0)
  return rows
}

/** Quote one label for the outline, clipped so one node never owns a screenful. */
function quote(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return '""'
  const clipped = text.length > MAX_NODE_TEXT ? `${text.slice(0, MAX_NODE_TEXT)}…` : text
  return JSON.stringify(clipped)
}

/**
 * One outline line: indentation, class, label, id, tap point, flags.
 *
 * Shape: `TextView "登录" desc="…" #login [540,1200] (clickable)`.
 * @param {Record<string, any>} node
 * @param {number} [depth]
 */
export function describeUiNode(node, depth = 0) {
  const indent = '  '.repeat(Math.max(0, Math.min(depth, 40)))
  const parts = [`${indent}${shortClassName(node.class)}`]
  if (node.text !== '') parts.push(quote(node.text))
  if (node.desc !== '' && node.desc !== node.text) parts.push(`desc=${quote(node.desc)}`)
  const id = shortResourceId(node.id)
  if (id !== '') parts.push(`#${id}`)
  const { width, height } = boundsSize(node.bounds)
  if (width > 0 || height > 0) {
    parts.push(`[${Math.round(node.center?.x ?? 0)},${Math.round(node.center?.y ?? 0)}]`)
  }
  const flags = []
  if (node.clickable === true) flags.push('clickable')
  if (node.longClickable === true) flags.push('long-clickable')
  if (node.scrollable === true) flags.push('scrollable')
  if (node.editable === true) flags.push('editable')
  if (node.checked === true) flags.push('checked')
  if (node.selected === true) flags.push('selected')
  if (node.enabled === false) flags.push('disabled')
  if (node.hidden === true) flags.push('hidden')
  if (node.offScreen === true) flags.push('off-screen')
  if (flags.length > 0) parts.push(`(${flags.join(',')})`)
  return parts.join(' ')
}

/** One header line per window, so the agent knows which app it is looking at. */
export function describeUiWindow(window) {
  const title = window.title === '' ? '' : ` ${quote(window.title)}`
  const size = windowSize(window.bounds, window.inclusiveBounds === true)
  const dims = size.width > 0 ? ` ${size.width}x${size.height}` : ''
  const state = window.focused === true ? ' focused' : window.active === true ? ' active' : ''
  return `[${window.type}]${title}${dims}${state}`
}

/**
 * Render the outline the model reads.
 *
 * Bounded twice: at most `maxLines` printable lines plus a trailing sentence
 * that says how many nodes were left out, so the agent knows the picture is
 * incomplete instead of believing the screen is that small.
 *
 * @param {Array<Record<string, any>>} windows
 * @param {{
 *   clickableOnly?: boolean,
 *   includeOffscreen?: boolean,
 *   maxLines?: number,
 *   includeHeaders?: boolean,
 * }} [options]
 */
export function renderUiText(windows, options = {}) {
  const maxLines = clampInt(options.maxLines, 1, 4_000, MAX_TEXT_LINES)
  const list = Array.isArray(windows) ? windows : []
  const perWindow = list.map(window => ({ window, rows: collectUiRows(window.children, options) }))
  const kept = perWindow.reduce((total, entry) => total + entry.rows.length, 0)
  // A header is only worth a line when it says something: a title, or more than
  // one window on screen (app + status bar + dialogs).
  const headers = options.includeHeaders !== false
    && (list.length > 1 || (list[0]?.title ?? '') !== '')
  const lines = []
  let shown = 0
  let hidden = 0
  for (const { window, rows } of perWindow) {
    if (headers && rows.length > 0) {
      if (shown >= maxLines) hidden += 1
      else {
        lines.push(describeUiWindow(window))
        shown += 1
      }
    }
    for (const row of rows) {
      if (shown >= maxLines) {
        hidden += 1
        continue
      }
      lines.push(describeUiNode(row.node, row.depth))
      shown += 1
    }
  }
  if (hidden > 0) lines.push(`…（还有 ${hidden} 个节点未显示）`)
  return {
    text: lines.join('\n'),
    lineCount: shown,
    kept,
    hidden,
    truncated: hidden > 0,
  }
}

/**
 * Flatten windows into the `nodes` array returned by `mode: 'flat'`.
 *
 * Children are dropped from each entry: a flat list that also carried its
 * subtrees would repeat the whole hierarchy once per node.
 * @param {Array<Record<string, any>>} windows
 */
export function flattenUiNodes(windows) {
  const nodes = []
  const walk = (children, depth, window) => {
    for (const node of Array.isArray(children) ? children : []) {
      const { children: _ignored, ...fields } = node
      nodes.push({ ...fields, depth, window: window.title, windowType: window.type })
      walk(node.children, depth + 1, window)
    }
  }
  for (const window of Array.isArray(windows) ? windows : []) walk(window.children, 0, window)
  return nodes
}

/* ------------------------------------------------------- annotate parsing */

/** First finite number among the candidates, else 0. */
function firstNumber(...values) {
  for (const value of values) {
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  return 0
}

/**
 * Offset just past the IEND chunk, or -1 when the buffer is not a whole PNG.
 *
 * A chunk walk instead of a "does the tail contain IEND" test, because
 * `android screen capture --annotate` appends its feature map *after* IEND:
 * that file is a perfectly good PNG followed by ~2KB of JSON, and a tail test
 * would call it truncated.
 * @param {Buffer} buffer
 */
export function pngEndOffset(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_PNG_BYTES || !isPngBuffer(buffer)) return -1
  let offset = 8
  for (let guard = 0; guard < 200_000; guard += 1) {
    if (offset + 8 > buffer.length) return -1
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    const next = offset + 12 + length
    if (type === 'IEND') return next <= buffer.length ? next : -1
    // A length that runs past the buffer, or a zero-advance chunk, means the
    // walk can no longer be trusted.
    if (next <= offset || next > buffer.length) return -1
    offset = next
  }
  return -1
}

/** True when the buffer holds a complete PNG (trailing bytes allowed). */
export function isUsablePng(buffer) {
  return pngEndOffset(buffer) > 0
}

/**
 * Parse the feature map `android screen capture --annotate` appends to its PNG.
 *
 * Verified shape (Android CLI 1.1.x):
 * `[{"label":0,"bounds":{"minX":2210,"minY":11,"maxX":2326,"maxY":47,
 *   "ll":{"x":2210,"y":11},"ur":{"x":2326,"y":47},"width":116,"height":36,
 *   "center":{"x":2268,"y":29}}}, …]`
 *
 * Labels are 0-based and are exactly what `android screen resolve --string
 * "#3"` accepts, so the outline label and `#N` agree by construction.
 *
 * @param {string} text
 * @returns {Array<{ index: number, label: string, center: { x: number, y: number }, bounds: { x1: number, y1: number, x2: number, y2: number } }>}
 */
export function parseAnnotationPayload(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '' || raw[0] !== '[') return []
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const annotations = []
  for (const entry of parsed) {
    if (annotations.length >= MAX_ANNOTATIONS) break
    if (entry === null || typeof entry !== 'object') continue
    const box = entry.bounds !== null && typeof entry.bounds === 'object' ? entry.bounds : {}
    const center = box.center !== null && typeof box.center === 'object' ? box.center : {}
    const label = Number.isFinite(Number(entry.label)) ? Math.trunc(Number(entry.label)) : annotations.length
    const x1 = firstNumber(box.minX, box.ll?.x, center.x)
    const y1 = firstNumber(box.minY, box.ll?.y, center.y)
    const x2 = firstNumber(box.maxX, box.ur?.x, x1 + firstNumber(box.width))
    const y2 = firstNumber(box.maxY, box.ur?.y, y1 + firstNumber(box.height))
    annotations.push({
      index: label,
      label: `#${label}`,
      center: { x: firstNumber(center.x, (x1 + x2) / 2), y: firstNumber(center.y, (y1 + y2) / 2) },
      bounds: { x1, y1, x2, y2 },
    })
  }
  return annotations
}

/**
 * Split a capture into the PNG and the CLI's appended feature map.
 * @param {Buffer} buffer
 */
export function splitAnnotatedPng(buffer) {
  if (!Buffer.isBuffer(buffer) || !isPngBuffer(buffer)) {
    return { png: Buffer.alloc(0), extra: '', annotations: [] }
  }
  const end = pngEndOffset(buffer)
  if (end <= 0) return { png: buffer, extra: '', annotations: [] }
  const extra = buffer.subarray(end).toString('utf8').trim()
  return { png: buffer.subarray(0, end), extra, annotations: parseAnnotationPayload(extra) }
}

/**
 * Parse `android screen resolve --string "#0 #1 …"` output.
 *
 * The CLI answers with `x y` pairs in label order and leaves a placeholder
 * untouched when the label is not in the feature map — for labels 0–2 plus an
 * unknown 999 it prints `2268 29 70 30 20 146 #999`. Labels are 0-based, and
 * `#N` here is the same N the capture's JSON calls `label`, so this is the
 * fallback when the appended map is missing (e.g. the file was re-encoded).
 *
 * @param {string} text
 * @param {number[] | number} labels the labels asked for, or a count (0..count-1)
 * @returns {Array<{ index: number, label: string, center: { x: number, y: number } }>}
 */
export function parseResolveOutput(text, labels) {
  const tokens = String(text ?? '').trim().split(/\s+/).filter(token => token !== '')
  const wanted = Array.isArray(labels)
    ? labels.filter(value => Number.isFinite(Number(value))).map(value => Math.trunc(Number(value))).slice(0, ANNOTATE_MAX_LABELS)
    : (() => {
        const count = clampInt(labels, 0, ANNOTATE_MAX_LABELS, 0)
        const list = []
        for (let index = 0; index < count; index += 1) list.push(index)
        return list
      })()
  const annotations = []
  let cursor = 0
  for (const label of wanted) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (/^#\d+$/.test(token)) {
      cursor += 1
      continue
    }
    const x = Number(token)
    const y = Number(tokens[cursor + 1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) break
    annotations.push({ index: label, label: `#${label}`, center: { x, y } })
    cursor += 2
  }
  return annotations
}

/**
 * Replace every `#N` in a string with the centre of that annotation.
 * @param {string} text
 * @param {Array<{ index: number, center: { x: number, y: number } }>} annotations
 */
export function substituteLabels(text, annotations) {
  const byIndex = new Map(annotations.map(entry => [entry.index, entry.center]))
  const missing = []
  const replaced = String(text ?? '').replace(/#(\d+)/g, (match, digits) => {
    const hit = byIndex.get(Number(digits))
    if (hit === undefined) {
      missing.push(match)
      return match
    }
    return `${hit.x} ${hit.y}`
  })
  return { text: replaced, missing }
}

/* --------------------------------------------------------------- inspector */

/** Read a PNG the CLI (or adb) just produced, splitting off any appended JSON. */
function readPngFile(target) {
  let info
  try {
    info = statSync(target)
  } catch {
    return undefined
  }
  if (!info.isFile() || info.size < MIN_PNG_BYTES) return undefined
  let raw
  try {
    raw = readFileSync(target)
  } catch {
    return undefined
  }
  const split = splitAnnotatedPng(raw)
  if (!isUsablePng(split.png)) return undefined
  const size = pngSize(split.png)
  if (size === undefined) return undefined
  return {
    raw,
    buffer: split.png,
    extra: split.extra,
    annotations: split.annotations,
    width: size.width,
    height: size.height,
    bytes: split.png.byteLength,
  }
}

/** Remove a file without caring whether it existed. */
function removeQuietly(target) {
  try {
    if (existsSync(target)) rmSync(target, { force: true })
  } catch {
    /* a leftover file is not worth failing the call over */
  }
}

/** First actionable line of a CLI failure, with its emulator-probe noise filtered out. */
function cliFailureLine(result) {
  const lines = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
    .filter(line => !/^Warning: unable to find name of virtual device/i.test(line))
  const interesting = [...lines].reverse().find(line => /error|not found|does not exist|fail|cannot|unable to/i.test(line))
  return oneLine(interesting ?? lines[0] ?? `退出码 ${result?.code ?? '未知'}`, 240)
}

/** Keep a caller-supplied file name inside the save directory and ending in .png. */
export function normalizeFilename(input, serial) {
  const raw = path.basename(String(input ?? '').trim())
  const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').trim()
  const base = cleaned === '' ? `${timestampName()}-${sanitizeSerialName(serial)}.png` : cleaned
  const withExt = /\.png$/i.test(base) ? base : `${base}.png`
  if (withExt.length <= 120) return withExt
  return `${withExt.replace(/\.png$/i, '').slice(0, 108)}.png`
}

/**
 * `<dir>/shot.png` → `<dir>/shot.annotated.png`.
 *
 * The annotated capture keeps the CLI's appended feature map (that is the only
 * input `android screen resolve` accepts), while `<dir>/shot.png` stays a clean
 * PNG every other consumer can read.
 * @param {string} target
 */
export function annotatedNameOf(target) {
  const dir = path.dirname(target)
  const base = path.basename(target).replace(/\.png$/i, '')
  return path.join(dir, `${base}.annotated.png`)
}

/** How many label lookups one `resolveLabels` call accepts. */
export const MAX_RESOLVE_LABELS = 8

/**
 * Parse the label argument of `resolveLabels` / `tap "#3"`.
 *
 * Accepts `3`, `'#3'`, or an array/space/comma separated mix; duplicates
 * collapse, at most {@link MAX_RESOLVE_LABELS} survive, and anything that is
 * not a small integer is rejected instead of being sent to the CLI.
 * @param {unknown} input
 * @returns {{ ok: boolean, labels: number[], invalid: string, truncated: boolean }}
 */
export function normalizeLabels(input) {
  const raw = Array.isArray(input) ? input : [input]
  /** @type {number[]} */
  const labels = []
  const seen = new Set()
  for (const entry of raw) {
    for (const token of String(entry ?? '').split(/[\s,]+/)) {
      const value = token.trim()
      if (value === '') continue
      if (!/^#?\d{1,3}$/.test(value)) return { ok: false, labels: [], invalid: value, truncated: false }
      const number = Number(value.replace('#', ''))
      if (seen.has(number)) continue
      seen.add(number)
      labels.push(number)
      if (labels.length >= MAX_RESOLVE_LABELS) return { ok: true, labels, invalid: '', truncated: true }
    }
  }
  return { ok: labels.length > 0, labels, invalid: '', truncated: false }
}

/** Field aliases the CLI selector grammar accepts, mapped to their canonical name. */
const SELECTOR_FIELDS = new Map([
  ['text', 'text'], ['txt', 'text'],
  ['id', 'id'], ['res', 'id'],
  ['class', 'class'], ['clazz', 'class'], ['cls', 'class'], ['clz', 'class'],
  ['desc', 'desc'], ['content', 'desc'],
])

/** Boolean selector fields, with the CLI's short aliases. */
const SELECTOR_FLAGS = new Map([
  ['clickable', 'clickable'], ['click', 'clickable'],
  ['scrollable', 'scrollable'], ['scroll', 'scrollable'],
  ['checkable', 'checkable'],
  ['focusable', 'focusable'],
  ['longclickable', 'longclickable'], ['longclick', 'longclickable'],
  ['checked', 'checked'],
  ['focused', 'focused'],
  ['selected', 'selected'],
])

/** True when a value is a `/regex/` selector, where commas are part of the pattern. */
function isSelectorRegex(value) {
  return value.length > 2 && value.startsWith('/') && value.endsWith('/')
}

/**
 * Compose the CLI's `key=value,key=value` selector from a plain object.
 *
 * `{ text: '搜索', clz: 'EditText' }` → `text=搜索,clz=EditText`. A string is
 * passed through (the caller may already have a selector), an empty object or
 * empty string is rejected rather than sent as a match-everything selector, and
 * a comma inside a non-regex value is rejected because it would split the
 * grammar.
 *
 * @param {string | Record<string, unknown> | undefined} input
 * @returns {{ ok: boolean, selector: string, invalid: string }}
 */
export function buildSelector(input) {
  if (typeof input === 'string') {
    const text = input.trim()
    return { ok: text !== '', selector: text, invalid: '' }
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, selector: '', invalid: '' }
  }
  const parts = []
  const push = (key, value) => {
    const text = typeof value === 'boolean' ? String(value) : String(value ?? '').trim()
    if (text === '') return ''
    if (!isSelectorRegex(text) && text.includes(',')) return text
    parts.push(`${key}=${text}`)
    return ''
  }
  /** @type {string[]} */
  const invalid = []
  for (const [rawKey, value] of Object.entries(input)) {
    const key = rawKey.trim()
    if (value === undefined || value === null || value === '') continue
    const field = SELECTOR_FIELDS.get(key.toLowerCase())
    if (field !== undefined) {
      const bad = push(field, value)
      if (bad !== '') invalid.push(`${key}=${bad}`)
      continue
    }
    const flag = SELECTOR_FLAGS.get(key.toLowerCase())
    if (flag !== undefined) {
      if (typeof value !== 'boolean') {
        invalid.push(`${key}=${value}`)
        continue
      }
      parts.push(`${flag}=${value}`)
      continue
    }
    invalid.push(key)
  }
  if (invalid.length > 0) return { ok: false, selector: parts.join(','), invalid: invalid.join('、') }
  return { ok: parts.length > 0, selector: parts.join(','), invalid: '' }
}

/**
 * Build the argv of `android input text` (without the executable).
 *
 * Kept separate from the call so the exact CLI contract is unit-testable
 * without a device, and so the tool layer can log what it ran.
 *
 * @param {{
 *   serial: string,
 *   text: string,
 *   selector: string,
 *   submit?: boolean,
 *   match?: 'first' | 'single',
 *   waitMs?: number,
 *   sdkDir?: string,
 * }} input
 * @returns {string[]}
 */
export function buildInputArgs(input) {
  const match = input.match === 'single' ? 'single' : 'first'
  const waitMs = clampInt(input.waitMs, 0, MAX_INPUT_WAIT_MS, 0)
  const args = []
  if (typeof input.sdkDir === 'string' && input.sdkDir !== '') args.push('--sdk', input.sdkDir)
  args.push('input', 'text', `--device=${input.serial}`, `--match=${match}`)
  if (waitMs > 0) args.push(`--wait=${waitMs}`)
  if (input.submit === true) args.push('--submit')
  // Positional arguments last: the text may start with '-' and the CLI parses
  // options only before them.
  args.push(input.text, input.selector)
  return args
}

/**
 * Create the inspector.
 *
 * Every method returns an object with `ok`; nothing throws. That keeps the tool
 * layer free of try/catch around user mistakes (unknown serial, missing SDK,
 * locked device) and lets it render the Chinese `message` verbatim.
 *
 * @param {{
 *   env: { probe: (options?: { refresh?: boolean }) => Promise<any> },
 *   adb: ReturnType<import('./adb.js').createAdb>,
 *   settings: { get: () => any },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} options
 */
export function createInspector(options) {
  const { env, adb, settings } = options
  const logger = options.logger ?? {}

  /** Resolve the Android CLI and the `--sdk` flag it needs, or an empty plan. */
  async function cliPlan(planOptions = {}) {
    let report
    try {
      report = await env.probe()
    } catch {
      return { path: '', sdkDir: '' }
    }
    const toolchain = settings.get?.()?.toolchain ?? 'auto'
    if (planOptions.ignoreToolchain !== true && toolchain === 'classic') return { path: '', sdkDir: '' }
    const executable = report?.tools?.androidCli ?? report?.androidCli?.path ?? ''
    if (executable === '' || report?.androidCli?.available !== true) return { path: '', sdkDir: '' }
    return { path: executable, sdkDir: report?.sdk?.dir ?? '' }
  }

  /** `--sdk <dir>` must precede the subcommand; only pass it when known. */
  function sdkArgs(plan) {
    return plan.sdkDir === '' ? [] : ['--sdk', plan.sdkDir]
  }

  /** Resolve where captures go: explicit → settings → `<DSH_HOME>/android-forge/shots`. */
  function resolveSaveDir(explicit) {
    if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit.trim())
    const configured = settings.get?.()?.screenshots?.dir ?? ''
    if (typeof configured === 'string' && configured.trim() !== '') return path.resolve(configured.trim())
    // No session cwd on the HTTP route: keep page screenshots next to the
    // settings file, the same place recordings land, instead of relying on the
    // server's launch directory.
    const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
    return path.join(home, 'android-forge', 'shots')
  }

  /**
   * `android screen resolve` for a set of label numbers.
   *
   * This is the fallback for a capture whose appended feature map is missing
   * (an older CLI, or a re-encoded file): `screen resolve` only *reads* that
   * map, it does not re-detect anything, so it cannot rescue a stripped PNG.
   * @param {{ path: string, sdkDir: string }} plan
   * @param {string} screenshotPath
   * @param {number[]} numbers
   * @param {AbortSignal | undefined} signal
   */
  async function resolveViaCli(plan, screenshotPath, numbers, signal) {
    const result = await runProcess(plan.path, [
      ...sdkArgs(plan),
      'screen', 'resolve',
      '--screenshot', screenshotPath,
      '--string', numbers.map(number => `#${number}`).join(' '),
    ], {
      timeoutMs: CLI_RESOLVE_TIMEOUT_MS,
      mustSucceed: false,
      signal,
      // This machine's console code page is 936, so the CLI writes GBK to a
      // pipe; `decodeAs` decodes the stream instead of mojibaking it.
      decodeAs: 'gbk',
    })
    if (!result.ok) return { ok: false, error: cliFailureLine(result), annotations: [], text: '' }
    return {
      ok: true,
      error: '',
      text: result.stdout.trim(),
      annotations: parseResolveOutput(result.stdout, numbers),
    }
  }

  /**
   * Ask the CLI's resolver for the centre of every numbered box in a capture.
   *
   * Labels are 0-based and sequential, so probing in chunks and stopping at the
   * first chunk that resolves nothing keeps this to 1–3 processes.
   * @param {{ path: string, sdkDir: string }} plan
   * @param {string} screenshotPath
   * @param {AbortSignal | undefined} signal
   */
  async function resolveAnnotations(plan, screenshotPath, signal) {
    /** @type {Array<{ index: number, label: string, center: { x: number, y: number } }>} */
    const annotations = []
    for (let chunk = 0; chunk < ANNOTATE_MAX_CHUNKS; chunk += 1) {
      const from = chunk * ANNOTATE_CHUNK
      if (from >= ANNOTATE_MAX_LABELS) break
      const to = Math.min(from + ANNOTATE_CHUNK - 1, ANNOTATE_MAX_LABELS - 1)
      const numbers = []
      for (let index = from; index <= to; index += 1) numbers.push(index)
      const result = await resolveViaCli(plan, screenshotPath, numbers, signal)
      if (!result.ok) {
        logger.warn?.(`android-forge: screen resolve failed: ${result.error}`)
        break
      }
      if (result.annotations.length === 0) break
      annotations.push(...result.annotations)
    }
    return annotations
  }

  /**
   * Look up the tap point of specific `#N` labels from one annotated capture.
   *
   * One capture and one lookup: this is what `android_input action=tap_label`
   * calls, so a label the agent read off the screenshot becomes coordinates
   * without a second screenshot or a guess.
   *
   * @param {{ serial: string, labels: unknown, saveDir?: string, signal?: AbortSignal }} resolveOptions
   * @returns {Promise<{
   *   ok: boolean,
   *   path: string,
   *   labels: Array<{ label: string, x: number | null, y: number | null, found: boolean }>,
   *   message: string,
   * }>}
   */
  async function resolveLabels(resolveOptions = {}) {
    const parsed = normalizeLabels(resolveOptions.labels)
    if (!parsed.ok) {
      const received = parsed.invalid === '' ? '(空)' : parsed.invalid
      return {
        ok: false,
        path: '',
        labels: [],
        message: `标注编号只能写成 #3 或 3（0–999），一次最多 ${MAX_RESOLVE_LABELS} 个；收到的是「${received}」。`,
      }
    }
    const shot = await screenshot({
      serial: resolveOptions.serial,
      saveDir: resolveOptions.saveDir,
      annotate: true,
      signal: resolveOptions.signal,
    })
    if (shot.ok !== true) {
      return { ok: false, path: '', labels: [], message: shot.message }
    }
    /** @type {Map<number, { x: number, y: number }>} */
    const centres = new Map(shot.annotations.map(entry => [entry.index, entry.center]))
    if (shot.source !== 'android-cli') {
      return {
        ok: false,
        path: shot.path,
        labels: [],
        message: '标注坐标需要 Android CLI（android screen capture --annotate）。'
          + '请在「安卓工坊 → 设置」里把工具链设为 auto 或 android-cli，并确认 cmdline-tools 已安装；'
          + '也可以直接用 android_ui 里的 [x,y] 坐标点按。',
      }
    }
    if (centres.size === 0) {
      const plan = await cliPlan()
      if (plan.path !== '') {
        const target = shot.annotatedPath !== '' ? shot.annotatedPath : shot.path
        const via = await resolveViaCli(plan, target, parsed.labels, resolveOptions.signal)
        if (via.ok) for (const entry of via.annotations) centres.set(entry.index, entry.center)
      }
    }
    const labels = parsed.labels.map(number => {
      const hit = centres.get(number)
      return {
        label: `#${number}`,
        x: hit === undefined ? null : hit.x,
        y: hit === undefined ? null : hit.y,
        found: hit !== undefined,
      }
    })
    const found = labels.filter(entry => entry.found)
    const missing = labels.filter(entry => !entry.found).map(entry => entry.label)
    const known = centres.size === 0
      ? '这一屏没有识别出可标注的元素。'
      : `这一屏的标号是 #0..#${Math.max(...centres.keys())}。`
    return {
      ok: found.length > 0,
      path: shot.path,
      labels,
      message: found.length === 0
        ? `没有解析出任何标注（问的是 ${labels.map(entry => entry.label).join('、')}）。${known}重新截一张带标注的图再试。`
        : `已解析 ${found.length}/${labels.length} 个标注：${found.map(entry => `${entry.label}→${entry.x},${entry.y}`).join('；')}`
          + `${missing.length === 0 ? '。' : `。没找到：${missing.join('、')}。${known}`}`,
    }
  }

  /**
   * Type text into a specific element through the CLI.
   *
   * adb's `input text` can only send ASCII into whatever has focus; the CLI
   * resolves a selector and types Unicode into it, which is the only correct
   * path for Chinese input.
   *
   * @param {{
   *   serial?: string,
   *   text: string,
   *   selector: string | Record<string, unknown>,
   *   submit?: boolean,
   *   match?: 'first' | 'single',
   *   waitMs?: number,
   *   signal?: AbortSignal,
   * }} inputOptions
   */
  async function cliInput(inputOptions = {}) {
    const serial = typeof inputOptions.serial === 'string' ? inputOptions.serial.trim().slice(0, MAX_SERIAL_CHARS) : ''
    if (serial === '') {
      return { ok: false, message: '没有指定设备。请传入 serial（例如 emulator-5554），或在「安卓工坊」里先选中一台在线设备。' }
    }
    const text = typeof inputOptions.text === 'string' ? inputOptions.text : ''
    if (text === '') return { ok: false, message: '要输入的文字是空的。' }
    if (text.length > MAX_INPUT_TEXT) {
      return { ok: false, message: `一次最多输入 ${MAX_INPUT_TEXT} 个字符（收到 ${text.length} 个），请分几次输入。` }
    }
    const selector = buildSelector(inputOptions.selector)
    if (!selector.ok) {
      return {
        ok: false,
        message: selector.invalid === ''
          ? '必须给一个选择器，例如 { text: "搜索" } 或 { clz: "EditText" }。空选择器会匹配任意元素，所以不允许。'
          : `选择器不合法：${selector.invalid}。可用字段：text/txt、id/res、class/clz、desc/content，布尔字段 clickable/scrollable/checkable/focusable/longclickable/checked/focused/selected；值里不要有逗号（正则除外，写成 /…/）。`,
      }
    }
    const plan = await cliPlan()
    if (plan.path === '') {
      return {
        ok: false,
        code: 'cli/unavailable',
        message: '非 ASCII 文字需要 Android CLI（android input text）。当前 android.exe 不可用或工具链设为 classic，'
          + '只能在「安卓工坊 → 设置」里把工具链改成 auto 或 android-cli；纯英文/数字可以继续用 adb 输入。',
      }
    }
    const args = buildInputArgs({
      serial,
      text,
      selector: selector.selector,
      submit: inputOptions.submit === true,
      match: inputOptions.match,
      waitMs: inputOptions.waitMs,
      sdkDir: plan.sdkDir,
    })
    const result = await runProcess(plan.path, args, {
      timeoutMs: CLI_INPUT_TIMEOUT_MS,
      mustSucceed: false,
      signal: inputOptions.signal,
      decodeAs: 'gbk',
    })
    const output = oneLine(`${result.stdout}\n${result.stderr}`, MAX_QUOTED_CLI_OUTPUT)
    if (!result.ok) {
      const noMatch = /no matching elements|not found/i.test(output)
      return {
        ok: false,
        selector: selector.selector,
        output: result.stdout.trim(),
        message: noMatch
          ? `没找到匹配「${selector.selector}」的输入框（${output}）。先用 android_ui 看一下当前界面的 text/id，再改选择器；界面可能还在切换，也可以加 waitMs。`
          : `输入失败：${output}。用 android_ui 确认输入框还在屏幕上，或先点一下再输入。`,
      }
    }
    return {
      ok: true,
      selector: selector.selector,
      submit: inputOptions.submit === true,
      output: result.stdout.trim(),
      message: `已通过 Android CLI 向「${selector.selector}」输入 ${text.length} 个字符${inputOptions.submit === true ? '并提交' : ''}。`,
    }
  }

  /**
   * Capture the screen.
   *
   * Never leaves a broken file behind: the PNG on disk is validated (signature,
   * IEND, IHDR dimensions) before it is reported, and a failed CLI attempt is
   * cleaned up before the adb fallback writes.
   *
   * @param {{
   *   serial: string,
   *   saveDir?: string,
   *   filename?: string,
   *   annotate?: boolean,
   *   prefer?: 'auto' | 'cli' | 'adb',
   *   signal?: AbortSignal,
   * }} captureOptions
   */
  async function screenshot(captureOptions = {}) {
    const serial = typeof captureOptions.serial === 'string' ? captureOptions.serial.trim().slice(0, MAX_SERIAL_CHARS) : ''
    if (serial === '') {
      return { ok: false, message: '没有指定设备。请传入 serial（例如 emulator-5554），或在「安卓工坊」里先选中一台在线设备。' }
    }
    // adb.screencap's own fallback path does not carry the signal, so an
    // already-cancelled call is stopped here instead of after a wasted capture.
    if (captureOptions.signal?.aborted === true) return { ok: false, cancelled: true, message: '操作已取消。' }
    const annotate = captureOptions.annotate === true
    const saveDir = resolveSaveDir(captureOptions.saveDir)
    try {
      mkdirSync(saveDir, { recursive: true })
    } catch (error) {
      return {
        ok: false,
        message: `创建截图目录失败：${oneLine(error?.message ?? error, 200)}。请检查磁盘权限，或在设置里换一个截图目录。`,
      }
    }
    const name = captureOptions.filename !== undefined && captureOptions.filename !== ''
      ? normalizeFilename(captureOptions.filename, serial)
      : `${timestampName()}-${sanitizeSerialName(serial)}.png`
    const target = path.join(saveDir, name)
    removeQuietly(target)

    /** @type {string[]} */
    const notes = []
    let source = ''
    let file
    let annotatedPath = ''

    const plan = await cliPlan()
    // adb's `exec-out screencap` is ~6x faster than the CLI on this machine, so
    // the CLI is only worth its startup cost when it adds something: numbered
    // annotation boxes, or an explicit `toolchain: 'android-cli'` preference.
    const toolchain = settings.get?.()?.toolchain ?? 'auto'
    const prefer = captureOptions.prefer === 'cli' || captureOptions.prefer === 'adb' ? captureOptions.prefer : 'auto'
    const useCli = plan.path !== ''
      && (prefer === 'cli' || (prefer === 'auto' && (annotate || toolchain === 'android-cli')))
    if (useCli) {
      const args = [...sdkArgs(plan), 'screen', 'capture', '--device', serial, '--output', target]
      if (annotate) args.push('--annotate')
      const result = await runProcess(plan.path, args, {
        timeoutMs: CLI_CAPTURE_TIMEOUT_MS,
        mustSucceed: false,
        signal: captureOptions.signal,
      })
      let captured = readPngFile(target)
      if (captured !== undefined && result.ok) {
        if (captured.extra !== '') {
          // `--annotate` appends its feature map after the IEND chunk. Keep the
          // CLI's own file (the only thing `screen resolve` can read) and hand
          // out a clean PNG, which is what every other consumer expects. The
          // map is read from the raw file first — re-reading the cleaned file
          // would find nothing appended.
          const fromMap = captured.annotations
          annotatedPath = annotatedNameOf(target)
          try {
            writeFileSync(annotatedPath, captured.raw)
            writeFileSync(target, captured.buffer)
          } catch (error) {
            removeQuietly(target)
            return {
              ok: false,
              message: `标注截图已取回，但写入失败：${oneLine(error?.message ?? error, 200)}。请检查截图目录是否可写。`,
            }
          }
          captured = readPngFile(target)
          if (captured !== undefined) captured = { ...captured, annotations: fromMap }
        }
        if (captured === undefined) {
          removeQuietly(target)
          notes.push('Android CLI 写出的标注重截图校验失败，已改用 adb 直接截图。')
        } else {
          file = captured
          source = 'android-cli'
        }
      } else {
        // Exit code alone is not evidence: the CLI returns 0 when the serial
        // is unknown and simply writes nothing.
        removeQuietly(target)
        notes.push(`Android CLI 截图没有产出可用 PNG（${cliFailureLine(result)}），已改用 adb 直接截图。`)
      }
    }

    if (source === '') {
      const shot = await adb.screencap(serial, { signal: captureOptions.signal })
      if (shot.ok !== true || !isUsablePng(shot.buffer)) {
        return {
          ok: false,
          message: `截图失败：${oneLine(shot.error ?? '设备没有返回完整 PNG', 200)}。`
            + '先确认设备没有锁屏、没有正在重启（android_devices 看状态），或改用 android_ui 读界面结构。',
        }
      }
      try {
        writeFileSync(target, shot.buffer)
      } catch (error) {
        return {
          ok: false,
          message: `截图已取回，但写入失败：${oneLine(error?.message ?? error, 200)}。请检查截图目录是否可写。`,
        }
      }
      file = readPngFile(target)
      if (file === undefined) {
        removeQuietly(target)
        return { ok: false, message: `截图写入后校验失败（${target}）。请检查磁盘空间后重试。` }
      }
      source = 'adb'
    }

    // A cancel that arrived while the capture was running still owns the result.
    if (captureOptions.signal?.aborted === true) {
      removeQuietly(target)
      if (annotatedPath !== '') removeQuietly(annotatedPath)
      return { ok: false, cancelled: true, message: '操作已取消，截图已丢弃。' }
    }

    /** @type {Array<{ index: number, label: string, center: { x: number, y: number }, bounds?: { x1: number, y1: number, x2: number, y2: number } }>} */
    let annotations = []
    if (annotate) {
      if (source === 'android-cli') {
        annotations = file.annotations ?? []
        if (annotations.length === 0) {
          // No appended map: ask the resolver, which is the CLI's own reader.
          annotations = await resolveAnnotations(plan, annotatedPath !== '' ? annotatedPath : target, captureOptions.signal)
        }
        if (annotations.length === 0) notes.push('这一屏没有识别到可标注的元素；截图本身可用，但没有 #N 标号。')
      } else {
        notes.push('标注截图需要 Android CLI（android screen capture --annotate），当前给的是普通截图。')
      }
    }

    logger.debug?.(`android-forge: screenshot ${serial} via ${source} (${file.bytes} bytes, ${annotations.length} labels)`)
    return {
      ok: true,
      path: target,
      annotatedPath,
      bytes: file.bytes,
      width: file.width,
      height: file.height,
      png: file.buffer,
      source,
      annotate: annotate && annotations.length > 0,
      annotations,
      note: notes.join(' '),
    }
  }

  /** One `android layout` run, dumped to a UTF-8 file and parsed. */
  async function readLayoutViaCli(plan, serial, maxNodes, includeOffscreen, signal) {
    const tempFile = path.join(tmpdir(), `android-forge-layout-${shortId()}.json`)
    const args = [...sdkArgs(plan), 'layout', '--device', serial, '--output', tempFile]
    // `--full` is the CLI's only switch that keeps hidden and off-screen nodes.
    if (includeOffscreen === true) args.push('--full')
    const result = await runProcess(plan.path, args, {
      timeoutMs: CLI_LAYOUT_TIMEOUT_MS,
      mustSucceed: false,
      signal,
      // The path in "Layout written to …" comes back on the pipe (GBK here);
      // the JSON itself is read from the file as UTF-8.
      decodeAs: 'gbk',
    })
    try {
      if (!result.ok) return { ok: false, error: cliFailureLine(result) }
      const written = parseWrittenPath(result.stdout)
      const file = written !== '' && existsSync(written) ? written : tempFile
      let info
      try {
        info = statSync(file)
      } catch {
        return { ok: false, error: `android layout 没有写出文件（${file}）` }
      }
      if (!info.isFile() || info.size === 0) return { ok: false, error: 'android layout 写出的文件是空的' }
      if (info.size > MAX_LAYOUT_BYTES) {
        return { ok: false, error: `界面结构超过 ${Math.round(MAX_LAYOUT_BYTES / 1024 / 1024)}MB，已放弃读取` }
      }
      const text = decodeCliText(readFileSync(file))
      let json
      try {
        json = JSON.parse(text)
      } catch (error) {
        return { ok: false, error: `android layout 输出的 JSON 无法解析（${oneLine(error?.message ?? error, 120)}）` }
      }
      const normalised = normalizeLayoutJson(json, { maxNodes })
      if (normalised.nodeCount === 0) return { ok: false, error: 'android layout 没有返回任何节点' }
      return normalised
    } catch (error) {
      return { ok: false, error: oneLine(error?.message ?? error, 200) }
    } finally {
      removeQuietly(tempFile)
      // The CLI may have appended its own name inside a directory we did not ask for.
      const written = parseWrittenPath(result.stdout)
      if (written !== '' && written !== tempFile) removeQuietly(written)
    }
  }

  /**
   * Read the view hierarchy.
   *
   * `android layout` first (fast, already semantic, has `center`), then
   * `uiautomator dump` XML. When both fail the message names the reason and the
   * next step, because on MuMu images the second path is guaranteed to fail
   * with exit 137 and the user should know that installing cmdline-tools is
   * what fixes it.
   *
   * @param {{
   *   serial: string,
   *   mode?: 'tree' | 'flat' | 'text',
   *   clickableOnly?: boolean,
   *   includeOffscreen?: boolean,
   *   maxNodes?: number,
   *   maxLines?: number,
   *   signal?: AbortSignal,
   * }} uiOptions
   */
  async function ui(uiOptions = {}) {
    const serial = typeof uiOptions.serial === 'string' ? uiOptions.serial.trim().slice(0, MAX_SERIAL_CHARS) : ''
    if (serial === '') {
      return { ok: false, message: '没有指定设备。请传入 serial（例如 emulator-5554），或在「安卓工坊」里先选中一台在线设备。' }
    }
    const mode = uiOptions.mode === 'tree' || uiOptions.mode === 'flat' ? uiOptions.mode : 'text'
    if (uiOptions.signal?.aborted === true) return { ok: false, cancelled: true, message: '操作已取消。' }
    const maxNodes = clampInt(uiOptions.maxNodes, 1, MAX_UI_NODES, MAX_UI_NODES)
    const filterOptions = {
      clickableOnly: uiOptions.clickableOnly === true,
      includeOffscreen: uiOptions.includeOffscreen === true,
    }
    /** @type {string[]} */
    const notes = []
    const startedAt = Date.now()
    const plan = await cliPlan()

    /** @type {ReturnType<typeof normalizeLayoutJson> | ReturnType<typeof parseUiXml> | undefined} */
    let parsed
    let source = ''

    if (plan.path !== '') {
      const viaCli = await readLayoutViaCli(plan, serial, maxNodes, filterOptions.includeOffscreen, uiOptions.signal)
      if (viaCli.ok) {
        parsed = viaCli
        source = 'android-cli'
      } else {
        notes.push(`android layout 失败（${viaCli.error}），已改用 uiautomator dump。`)
      }
    }

    if (parsed === undefined) {
      const dump = await adb.uiDump(serial, { signal: uiOptions.signal })
      if (dump.ok !== true) {
        // Prefer a real answer over a correct error: when the CLI exists but the
        // toolchain setting suppressed it, retry with the CLI before giving up.
        if (plan.path === '') {
          const rescue = await cliPlan({ ignoreToolchain: true })
          if (rescue.path !== '') {
            const viaCli = await readLayoutViaCli(rescue, serial, maxNodes, filterOptions.includeOffscreen, uiOptions.signal)
            if (viaCli.ok) {
              parsed = viaCli
              source = 'android-cli'
              notes.push('工具链设成了 classic，但 uiautomator 在这台设备上不可用，已自动改用 Android CLI 的 layout。')
            }
          }
        }
        if (parsed === undefined) {
          // A killed uiautomator leaves no stderr at all (exit 137, "Killed" on
          // stdout), so an empty reason is the normal shape of this failure and
          // must still produce an actionable sentence.
          const reason = oneLine(dump.error ?? '', 240)
          return {
            ok: false,
            source: 'uiautomator',
            message: reason === ''
              ? '读取界面结构失败：uiautomator 没有任何输出（MuMu 这类模拟器会直接把它杀掉，退出码 137）。'
                + '把「设置 → 安卓工坊 → 工具链」改回 auto，或在 SDK 里装 cmdline-tools（提供 android.exe）后本工具会改用 android layout；也可以先用 android_screen 看画面。'
              : `读取界面结构失败：${reason}。`
                + 'MuMu 这类模拟器会把 uiautomator 杀掉（退出码 137），这种情况下把工具链改回 auto 并安装 cmdline-tools' // eslint-disable-line
                + '（提供 android.exe），本工具就会改用 android layout；也可以先用 android_screen 看画面。',
          }
        }
      }
      if (parsed === undefined) {
        const fromXml = parseUiXml(dump.xml, { maxNodes })
        if (fromXml.ok !== true) {
          return {
            ok: false,
            source: 'uiautomator',
            message: 'uiautomator 返回的内容里没有任何 <node>，界面结构无法解析。等界面稳定后重试，或改用截图判断。',
          }
        }
        parsed = fromXml
        source = 'uiautomator'
        notes.push(plan.path === ''
          ? `用的是 uiautomator dump（via ${dump.via}）；Android CLI 不可用或工具链设为 classic。`
          : `用的是 uiautomator dump（via ${dump.via}）。`)
      }
    }

    const rendered = renderUiText(parsed.windows, { ...filterOptions, maxLines: uiOptions.maxLines })
    if (uiOptions.signal?.aborted === true) return { ok: false, cancelled: true, message: '操作已取消，界面结构已丢弃。' }
    if (rendered.hidden > 0) {
      notes.push(`文字大纲只显示了前 ${rendered.lineCount} 行（还有 ${rendered.hidden} 个节点）；要完整结构用 mode=tree，或加大 maxNodes。`)
    }
    if (parsed.truncated === true) notes.push(`节点数达到上限 ${maxNodes}，更深的内容没有读取。`)
    const elapsedMs = Date.now() - startedAt
    /** @type {Record<string, any>} */
    const result = {
      ok: true,
      mode,
      source,
      screen: parsed.screen,
      nodeCount: parsed.nodeCount,
      truncated: parsed.truncated === true || rendered.truncated === true,
      filtered: rendered.kept,
      text: rendered.text,
      lines: rendered.lineCount,
      note: notes.join(' '),
      elapsedMs,
      options: filterOptions,
    }
    if (mode === 'tree') result.tree = { screen: parsed.screen, windows: parsed.windows }
    else if (mode === 'flat') result.nodes = flattenUiNodes(parsed.windows)
    logger.debug?.(`android-forge: ui ${serial} via ${source} (${parsed.nodeCount} nodes in ${elapsedMs}ms)`)
    return result
  }

  /**
   * Turn `#0 #5` placeholders into coordinates, so a tool can accept
   * `tap "#3"` from an annotated capture.
   *
   * The capture carries its own feature map, so this needs no process at all in
   * the normal case; the CLI's resolver is used only when the file lost it.
   * @param {{ screenshot: string, text: string, signal?: AbortSignal }} resolveOptions
   */
  async function resolveTaps(resolveOptions = {}) {
    const screenshotPath = typeof resolveOptions.screenshot === 'string' ? resolveOptions.screenshot.trim() : ''
    const text = typeof resolveOptions.text === 'string' ? resolveOptions.text : ''
    if (screenshotPath === '' || text.trim() === '') {
      return { ok: false, message: '需要给出截图路径和含 #N 的文字，例如 text="#3"。' }
    }
    if (!existsSync(screenshotPath)) {
      return { ok: false, message: `找不到标注截图：${screenshotPath}。先用 android_screenshot（annotate=true）重新截一张。` }
    }
    const local = readPngFile(screenshotPath)
    if (local !== undefined && local.annotations.length > 0) {
      const substituted = substituteLabels(text, local.annotations)
      return {
        ok: substituted.missing.length === 0,
        text: substituted.text,
        unresolved: substituted.missing,
        source: 'feature-map',
        message: substituted.missing.length === 0
          ? `已解析：${oneLine(substituted.text, 200)}`
          : `这些标注不在截图里：${substituted.missing.slice(0, 12).join('、')}（这张图有 #0..#${local.annotations.length - 1}）。重新截一张带标注的图。`,
      }
    }
    const plan = await cliPlan()
    if (plan.path === '') {
      return {
        ok: false,
        message: '这张截图里没有标注数据，解析 #N 需要 Android CLI（android.exe）。'
          + '请在「安卓工坊 → 设置」里把工具链设为 auto 或 android-cli，并用 android_screenshot（annotate=true）重新截图。',
      }
    }
    const numbers = [...new Set([...text.matchAll(/#(\d+)/g)].map(match => Number(match[1])))]
      .filter(value => Number.isFinite(value))
      .slice(0, MAX_RESOLVE_LABELS)
    if (numbers.length === 0) {
      return { ok: false, message: '文字里没有 #N 形式的标注编号。' }
    }
    const via = await resolveViaCli(plan, screenshotPath, numbers, resolveOptions.signal)
    if (!via.ok) {
      return { ok: false, message: `解析标注失败：${via.error}。请确认截图是 android screen capture --annotate 生成的。` }
    }
    const substituted = substituteLabels(text, via.annotations)
    return {
      ok: substituted.missing.length === 0,
      text: substituted.text,
      unresolved: substituted.missing,
      source: 'cli-resolve',
      message: substituted.missing.length === 0
        ? `已解析：${oneLine(substituted.text, 200)}`
        : `这些标注没有解析出来：${substituted.missing.slice(0, 12).join('、')}。屏幕可能已经变了，重新截一张带标注的图。`,
    }
  }

  return {
    screenshot,
    ui,
    /** Capture once, then report the tap point of each requested `#N`. */
    resolveLabels,
    /** Type Unicode text into a selected element through the CLI. */
    cliInput,
    /** Substitute `#N` inside an arbitrary string from a capture's own map. */
    resolveTaps,
    /** Render one node the way the outline does, for the tool layer. */
    describeNode(node, depth = 0) {
      return describeUiNode(node, depth)
    },
    /** The directory a capture would land in; used by the page's preview route. */
    saveDir: resolveSaveDir,
  }
}
