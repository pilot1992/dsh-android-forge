/**
 * Code-level debugging for a running Android app, over JDWP, driven through the
 * JDK's own `jdb`.
 *
 * Why `jdb` instead of a JDWP client of our own: the JDK already ships it next
 * to `javac.exe`, it speaks the exact vocabulary an agent needs (`stop in`,
 * `cont`, `next`, `locals`, `where`, `print`, `threads`), and its protocol is a
 * line-oriented prompt on stdin/stdout. A hand-written JDWP client would be a
 * thousand lines of packet framing to produce the same text.
 *
 * The module is built around two awkward facts about jdb's terminal:
 *
 * 1. **It is asynchronous.** `cont` prints its prompt while the VM keeps
 *    running, and the breakpoint hit arrives later together with a *thread*
 *    prompt (`main[1] `) that nobody asked for. A prompt that arrives with no
 *    waiter is therefore kept as an unsolicited event (`status().lastEvent`),
 *    never dropped and never mistaken for the next command's output.
 * 2. **The prompt is a ready-for-input marker, not an end-of-reply marker.**
 *    Verified: `cont` prints `> ` *before* its own `Nothing suspended.` line.
 *    So a reply is "the text received since the last command, with prompt
 *    tokens stripped", and the suspended/running state comes from the last
 *    prompt token seen (`> ` = running, `thread[n] ` = suspended).
 *
 * A command that times out leaves a *discard* sentinel in the waiter queue, so
 * the late reply is thrown away instead of desynchronising the next call, and
 * the queue is flushed of stray output before the next command is written.
 *
 * Sessions are bounded ({@link MAX_SESSIONS}), every child has a deadline, and
 * stopping a session closes stdin, removes the `adb forward`, makes sure the
 * jdb process is gone and clears any `am set-debug-app` flag — in that order,
 * and verified afterwards, so a failed call never leaves a port mapping, a
 * stray JVM or a 「Waiting For Debugger」 dialog behind.
 *
 * @module dsh-android-forge/lib/debug
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { killTree, resolveExecutable, runProcess } from './process.js'

/** How many debuggable apps may be attached at once (one jdb + one forward each). */
export const MAX_SESSIONS = 2

/** Per-command output ceiling. jdb prints a screenful for `locals`/`where`. */
export const MAX_OUTPUT_CHARS = 4_000

/** Default deadline for attaching (jdb's first prompt). */
export const DEFAULT_ATTACH_TIMEOUT_MS = 30_000

/** Default deadline for one jdb command. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000

/** adb plumbing calls (`pidof`, `forward`, …) are fast or broken. */
const ADB_TIMEOUT_MS = 30_000

/** `dumpsys package` on a big app is the slowest adb call here. */
const DUMP_TIMEOUT_MS = 60_000

/** `logcat -b crash -d` can dump a lot; still bounded. */
const LOGCAT_TIMEOUT_MS = 45_000

/** First candidate host port for `adb forward tcp:<port> jdwp:<pid>`. */
const PORT_BASE = 8700

/** How many candidate ports one attach may try (each verified by adb). */
const PORT_TRIES = 12

/** Longest text kept in a session's unread buffer before the front is dropped. */
const MAX_BUFFER = 64 * 1024

/** How many unsolicited jdb blocks (breakpoint hits) a session remembers. */
const MAX_EVENTS = 20

/** How much jdb stderr is kept for diagnostics. */
const MAX_STDERR = 4_000

/** Longest command an agent may send to jdb. */
const MAX_COMMAND_CHARS = 500

/** Longest expression accepted by `print`. */
const MAX_EXPRESSION_CHARS = 500

/** Longest crash report text handed back (native traces are huge). */
const MAX_CRASH_TEXT = 8_000

/** Default `lines` for {@link createDebugger} crash reports. */
const DEFAULT_CRASH_LINES = 120

/**
 * Env patch for the local jdb JVM.
 *
 * A Chinese Windows install otherwise makes jdb speak the system language in
 * the ANSI code page, which both garbles the output and breaks the English
 * error patterns this module classifies. `-Dstdout.encoding` needs JDK 18+;
 * older JDKs ignore it. The `Picked up JAVA_TOOL_OPTIONS` banner lands on stderr
 * only, so it never pollutes the stdout protocol.
 */
const JDB_ENV = Object.freeze({
  JAVA_TOOL_OPTIONS: '-Duser.language=en -Duser.country=US -Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8',
})

/**
 * The JDI connector jdb has to use for `localhost:<port>`.
 *
 * Verified on this machine: `jdb -attach localhost:8700` fails with
 * `java.io.IOException: shmemBase_attach failed` because Windows makes the
 * shared-memory connector the default; naming the socket connector explicitly
 * is the working form.
 */
const SOCKET_CONNECTOR = 'com.sun.jdi.SocketAttach'

/**
 * The jdb command vocabulary an agent may drive.
 *
 * This is deliberately a list, not a "starts with a letter" test: it keeps the
 * surface to debugger commands, so a call can never turn into an arbitrary
 * shell (nothing is ever passed to a shell anyway — the text goes to jdb's
 * stdin — but an unknown verb is a mistake worth reporting).
 */
const JDB_COMMANDS = Object.freeze([
  'run', 'cont', 'step', 'stepi', 'next', 'nexti',
  'where', 'whereall', 'up', 'down', 'list',
  'locals', 'print', 'dump', 'eval', 'set',
  'threads', 'thread', 'suspend', 'resume',
  'stop', 'clear', 'catch', 'ignore',
  'trace', 'untrace', 'watch', 'unwatch',
  'classes', 'class', 'methods', 'fields',
  'status', 'help', 'version',
  'monitor', 'exclude', 'use', 'lock', 'unlock',
  'pop', 'reenter', 'gc',
])

/** Fast lookup for the vocabulary above. */
const JDB_COMMAND_SET = new Set(JDB_COMMANDS)

/**
 * A complete prompt at the very end of the buffer.
 *
 * Kept for {@link parseJdbPrompt}, which callers use on a standalone block.
 * The session reader does *not* rely on this: jdb prints the prompt when it is
 * ready for input, which for an asynchronous command (`cont`) happens *before*
 * that command's message arrives — so a prompt can sit in the middle of a
 * reply. See {@link scanPrompts}.
 */
const PROMPT_TAIL = /(?:^|\r?\n)(>|([A-Za-z_$][\w$<>.\-]*)\[(\d+)\])[ \t]*(?:\r?\n)?$/

/** A prompt token at the start of a line (used to strip it out of a reply). */
const PROMPT_PREFIX = /^(?:>[ \t]?|[A-Za-z_$][\w$<>.\-]*\[\d+\][ \t]?)/

/** Prompt tokens anywhere, each of which must start a line. */
const PROMPT_SCAN = /(?:^|\n)(>|[A-Za-z_$][\w$<>.\-]*\[\d+\])(?=[ \t]|\n|$)[ \t]*/g

/** A crash-buffer header line in `threadtime` form. */
const LOGCAT_LINE = /^(\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEAF])\s+([^:]+?)\s*:\s?(.*)$/

/** Payload of a logcat `time`/`brief` line (`E/AndroidRuntime( 1234): …`). */
const LOGCAT_BRIEF = /^([VDIWEAF])\/([^(]+)\(\s*(\d+)\):\s?(.*)$/

/**
 * Strip the trailing prompt and a leading command echo from one jdb reply.
 *
 * The block is what the model should read: `> ` at the end is the *next*
 * prompt, and the echoed command (when a build echoes stdin) is noise.
 *
 * @param {unknown} text Raw text between two prompts.
 * @param {string} [command] Command that produced it; when known, an exact
 *   leading echo is removed. Without it a conservative heuristic drops a
 *   leading line that parses as a jdb command invocation.
 * @returns {string} Clean output block (no trailing prompt, no leading echo).
 */
export function parseJdbPrompt(text, command = '') {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  let body = normalized
  const tail = PROMPT_TAIL.exec(body)
  // The tail may also be a bare prompt with no preceding newline ("main[1] ").
  if (tail !== null) body = body.slice(0, tail.index)
  else if (/^(?:>|[A-Za-z_$][\w$<>.\-]*\[\d+\])[ \t]*$/.test(body.trim())) body = ''
  const lines = body.split('\n')
  while (lines.length > 0 && lines[0].trim() === '') lines.shift()
  const wanted = String(command ?? '').trim()
  if (wanted !== '' && lines.length > 0 && lines[0].trim() === wanted) lines.shift()
  else if (wanted === '' && lines.length > 0 && looksLikeCommandEcho(lines[0])) lines.shift()
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  return lines.join('\n')
}

/**
 * True when a line can only be a `jdb` command echo and not result text.
 *
 * A `locals` row (`this = com.x@1`) is protected by its ` = `, and jdb's own
 * result lines (`1+1 = 2`, `[1] com.x.m (X.java:1)`) never start with a verb
 * from the vocabulary.
 * @param {string} line
 */
function looksLikeCommandEcho(line) {
  const text = String(line ?? '').trim()
  if (text === '' || text.length > 300) return false
  if (text.includes(' = ')) return false
  const verb = text.split(/\s+/)[0]
  return JDB_COMMAND_SET.has(verb)
}

/**
 * Classify a failure sentence into the shape the tool layer reports.
 *
 * @param {unknown} text
 * @returns {'' | 'not-debuggable' | 'no-pid' | 'forward' | 'attach' | 'timeout'}
 */
export function classifyJdbError(text) {
  const source = String(text ?? '')
  if (source.trim() === '') return ''
  if (/not debuggable|debuggable=false|run-as[\s:]|run-as 失败|不是可调试/i.test(source)) return 'not-debuggable'
  if (/pidof|process not found|no process|not running|没有在运行|pid 为空|拿不到 pid|找不到进程/i.test(source)) return 'no-pid'
  if (/adb forward|forward 失败|forward --remove|cannot bind|address already in use|listener/i.test(source)) return 'forward'
  if (/timed? ?out|timeout|超时|没有回到提示符|没有出现提示符|没有在 \d+ ?ms 内/i.test(source)) return 'timeout'
  if (/unable to attach|attach failed|handshake|connection refused|jdwp|vm not responding|not listening|附加失败|无法附加/i.test(source)) return 'attach'
  return ''
}

/**
 * Read the first pid out of `pidof` output, or out of a `ps` table.
 *
 * `pidof com.x` prints one or more pids (an app with several processes prints
 * several) and `ps -A` prints a table whose second column is the pid. When a
 * package is given, only a `ps` row that names it is accepted — the first bare
 * integer in a table belongs to some other process.
 *
 * @param {unknown} text
 * @param {string} [packageName]
 * @returns {number} The pid, or 0 when nothing matched.
 */
export function parsePidOutput(text, packageName = '') {
  const source = String(text ?? '')
  const wanted = String(packageName ?? '').trim()
  if (wanted !== '') {
    // A table: only a row that names the package counts. Falling back to "the
    // first integer" here would answer with init's pid, which is worse than
    // answering nothing.
    for (const raw of source.split(/\r?\n/)) {
      const line = raw.trim()
      if (line === '' || !line.includes(wanted)) continue
      const columns = line.split(/\s+/)
      const pid = Number(columns[1])
      if (Number.isInteger(pid) && pid > 0) return pid
    }
    return 0
  }
  for (const token of source.split(/\s+/)) {
    if (!/^\d{1,7}$/.test(token)) continue
    const pid = Number(token)
    // 0 and 1 are never a debuggable app process; skip obvious noise.
    if (pid > 1) return pid
  }
  return 0
}

/**
 * Validate one jdb command without running it.
 *
 * @param {unknown} input
 * @returns {{ ok: boolean, command: string, message: string }}
 */
export function normalizeJdbCommand(input) {
  const raw = typeof input === 'string' ? input : ''
  const text = raw.trim()
  const usage = '可用命令：stop in <类>:<行>、stop at <类>:<行>、clear <类>:<行>、cont、next、step、'
    + 'locals、where、print <表达式>、threads、up/down、list、suspend/resume、help。'
  if (text === '') return { ok: false, command: '', message: `命令是空的。${usage}` }
  if (/[\r\n]/.test(raw)) {
    return { ok: false, command: '', message: '一次只能发一条 jdb 命令，不能包含换行。要结束调试请让宿主调用 stop。' }
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(raw)) {
    return { ok: false, command: '', message: '命令里不能有控制字符。' }
  }
  if (text.length > MAX_COMMAND_CHARS) {
    return { ok: false, command: '', message: `命令太长了（最多 ${MAX_COMMAND_CHARS} 个字符）。` }
  }
  const verb = text.split(/\s+/)[0]
  if (verb === 'quit' || verb === 'exit') {
    return {
      ok: false,
      command: '',
      message: '不要用 quit/exit 结束调试：那会让 jdb 自己退出，端口映射和进程可能留下来。请调用 stop（会按顺序关 stdin、删 forward、杀 jdb）。',
    }
  }
  if (!JDB_COMMAND_SET.has(verb)) {
    return { ok: false, command: '', message: `不认识的 jdb 命令「${verb}」。${usage}` }
  }
  return { ok: true, command: text, message: '' }
}

/**
 * Find every prompt token in a chunk of jdb output.
 *
 * A prompt is a line-start `>` (no thread selected) or `threadName[frame]`
 * (the VM is suspended on that thread), followed by a space, a newline or the
 * end of the buffer. Verified transcript (JDK 27, Windows, over adb forward):
 *
 * - attach:      `Set uncaught java.lang.Throwable\r\nSet deferred …\r\nInitializing jdb ...\r\n> `
 * - `stop in`:   `Deferring breakpoint …\r\nIt will be set after the class is loaded.\r\n> `
 * - `cont`:      `> ` **then** `Nothing suspended.\r\n`, and later
 *                `Set deferred breakpoint …\r\n\r\nBreakpoint hit: …\r\n\r\nmain[1] `
 * - `where`:     `  [1] com.x.Main.onCreate (Main.java:23)\r\n…\r\nmain[1] `
 *
 * So the prompt is a *ready for input* marker, not an end-of-reply marker: for
 * an asynchronous command it can appear before the command's own message.
 * That is why the reader strips prompt tokens instead of slicing at the last
 * one.
 *
 * @param {string} text
 * @returns {Array<{ start: number, end: number, token: string, thread: string, suspended: boolean }>}
 */
function scanPrompts(text) {
  const source = String(text ?? '')
  const prompts = []
  PROMPT_SCAN.lastIndex = 0
  let match
  while ((match = PROMPT_SCAN.exec(source)) !== null) {
    const token = match[1]
    const leading = match[0].length - match[0].replace(/^\n/, '').length
    const start = match.index + leading
    const thread = /^([A-Za-z_$][\w$<>.\-]*)\[\d+\]$/.exec(token)?.[1] ?? ''
    prompts.push({ start, end: start + token.length, token, thread, suspended: token !== '>' })
    // A zero-length match would spin forever if a future pattern allows it.
    if (PROMPT_SCAN.lastIndex === match.index) PROMPT_SCAN.lastIndex += 1
  }
  return prompts
}

/**
 * Remove every prompt token from a reply, leaving what the debugger said.
 * @param {string} text
 */
function stripPrompts(text) {
  return String(text ?? '')
    .split('\n')
    .map(line => line.replace(PROMPT_PREFIX, ''))
    .join('\n')
}

/**
 * Cap one command's output, keeping the beginning and the end.
 * @param {unknown} text
 * @param {number} [limit]
 */
function clipOutput(text, limit = MAX_OUTPUT_CHARS) {
  const source = String(text ?? '')
  if (source.length <= limit) return source
  const head = Math.max(1, limit - 900)
  const tail = 800
  return `${source.slice(0, head)}\n…（输出过长，已省略 ${source.length - limit} 字符）…\n${source.slice(source.length - tail)}`
}

/** Collapse a multi-line message into one sentence for a tool result. */
function oneLineText(value, limit = 300) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/** Clamp an integer with a fallback. */
function clampInt(value, min, max, fallback) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/** Reject package names that could confuse an argv or a shell. */
function cleanPackage(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '' || text.length > 200) return ''
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.]*$/.test(text) || text.includes('..')) return ''
  return text
}

/** A bounded, trimmed serial (kept as-is: `127.0.0.1:16384` is legal). */
function cleanSerial(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > 200 ? '' : text
}

/** Short opaque session id. */
function sessionId() {
  return `dbg-${randomUUID().replace(/-/g, '').slice(0, 10)}`
}

/** True when a path points at a file. */
function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * Normalise whatever a process runner returned into `{ok, stdout, stderr, code}`.
 *
 * `execImpl` is injectable, so a stub may hand back a string as well as the
 * `runProcess` object; both are accepted instead of forcing every test to
 * imitate the full shape.
 * @param {unknown} value
 */
function normalizeExecResult(value) {
  if (typeof value === 'string') return { ok: true, stdout: value, stderr: '', code: 0 }
  if (value === null || typeof value !== 'object') return { ok: false, stdout: '', stderr: '', code: null }
  const record = /** @type {Record<string, any>} */ (value)
  return {
    ok: record.ok === true,
    stdout: typeof record.stdout === 'string' ? record.stdout : '',
    stderr: typeof record.stderr === 'string' ? record.stderr : '',
    code: Number.isFinite(record.code) ? record.code : null,
  }
}

/* ------------------------------------------------------------ crash output */

/**
 * Parse `logcat -b crash -d` text into entries.
 *
 * The crash buffer is a normal threadtime log whose entries are mostly
 * `E AndroidRuntime` lines, one per line. A Java crash is therefore dozens of
 * separate log records; consecutive records with the same level and tag are
 * merged into one entry so an exception reads as a single block with its whole
 * trace. A `FATAL EXCEPTION` line always starts a new entry, which is what keeps
 * two crashes in the buffer apart.
 *
 * @param {unknown} text
 * @returns {Array<{ level: string, tag: string, message: string }>}
 */
export function parseCrashLog(text) {
  /** @type {Array<{ level: string, tag: string, message: string }>} */
  const entries = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (raw.trim() === '') continue
    if (/^-{2,}\s*beginning of crash/i.test(raw.trim())) {
      entries.push({ level: '-', tag: '', message: raw.trim() })
      continue
    }
    const threadtime = LOGCAT_LINE.exec(raw)
    const brief = threadtime === null ? LOGCAT_BRIEF.exec(raw.trim()) : null
    const level = threadtime?.[5] ?? brief?.[1]
    const tag = (threadtime?.[6] ?? brief?.[2] ?? '').trim()
    const message = threadtime?.[7] ?? brief?.[4] ?? ''
    if (level === undefined || tag === '') {
      // A continuation line: attach it to the previous entry when there is one.
      const previous = entries[entries.length - 1]
      const line = raw.replace(/\r$/, '')
      if (previous !== undefined && previous.tag !== '') {
        previous.message = previous.message === '' ? line : `${previous.message}\n${line}`
      } else {
        entries.push({ level: '', tag: '', message: line })
      }
      continue
    }
    entries.push({ level, tag, message })
  }
  return mergeCrashEntries(entries)
}

/**
 * Merge consecutive records that belong to the same crash.
 * @param {Array<{ level: string, tag: string, message: string }>} entries
 */
function mergeCrashEntries(entries) {
  /** @type {Array<{ level: string, tag: string, message: string }>} */
  const merged = []
  for (const entry of entries) {
    const previous = merged[merged.length - 1]
    const startsCrash = /beginning of crash/i.test(entry.message)
      || /^FATAL EXCEPTION/i.test(entry.message.trim())
    const sameChannel = previous !== undefined
      && previous.tag !== ''
      && previous.tag === entry.tag
      && previous.level === entry.level
      && entry.message.trim() !== ''
    if (!startsCrash && sameChannel) {
      previous.message = `${previous.message}\n${entry.message}`
      continue
    }
    merged.push({ level: entry.level, tag: entry.tag, message: entry.message })
  }
  return merged
}

/**
 * Group crash entries into per-crash blocks.
 *
 * A block starts at a `FATAL EXCEPTION` line (the header Android writes for a
 * Java crash) or at a `beginning of crash` marker; everything between two
 * starts belongs to the same crash, which is what makes "is this crash *our*
 * package's?" answerable even though the stack frames mention classes, not the
 * package alone.
 * @param {Array<{ level: string, tag: string, message: string }>} entries
 */
function groupCrashBlocks(entries) {
  /** @type {Array<Array<{ level: string, tag: string, message: string }>>} */
  const blocks = []
  /** @type {Array<{ level: string, tag: string, message: string }>} */
  let current = []
  const startsNew = entry => /beginning of crash/i.test(entry.message)
    || /^FATAL EXCEPTION/i.test(entry.message.trim())
    || /^Process:\s/.test(entry.message.trim())
  for (const entry of entries) {
    if (startsNew(entry) && current.length > 0) {
      // `Process:` right after `FATAL EXCEPTION` is part of the same block.
      const previous = current[current.length - 1]
      const sameBlock = /^Process:\s/.test(entry.message.trim())
        && /^FATAL EXCEPTION/i.test(previous.message.trim())
      if (!sameBlock) {
        blocks.push(current)
        current = []
      } else if (!/beginning of crash/i.test(entry.message)) {
        // keep it in the block
      }
    }
    current.push(entry)
  }
  if (current.length > 0) blocks.push(current)
  return blocks
}

/**
 * Render entries back to the text a model reads.
 * @param {Array<{ level: string, tag: string, message: string }>} entries
 */
function renderCrashEntries(entries) {
  return entries
    .map(entry => {
      const head = entry.level === '' || entry.tag === ''
        ? ''
        : `${entry.level}/${entry.tag}: `
      return `${head}${entry.message}`
    })
    .join('\n')
}

/* ---------------------------------------------------------------- debugger */

/**
 * Create the debugger facade.
 *
 * Every method returns a plain, JSON-safe object with `ok`; nothing throws for
 * a user mistake (unknown session, app not running, not debuggable), so the
 * tool layer can render the Chinese `message` verbatim.
 *
 * @param {{
 *   adb: ReturnType<import('./adb.js').createAdb>,
 *   settings: { get: () => any },
 *   env?: { get?: () => any, probe?: (options?: any) => Promise<any> },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   execImpl?: (command: string, args: string[], options: any) => Promise<any> | any,
 *   spawnImpl?: (command: string, args: string[], options: any) => any,
 *   now?: () => number,
 *   settleMs?: number,
 *   stopGraceMs?: number,
 *   portBase?: number,
 * }} options
 */
export function createDebugger(options) {
  const adb = options?.adb
  const settings = options?.settings
  const env = options?.env
  const logger = options?.logger ?? {}
  const execImpl = typeof options?.execImpl === 'function' ? options.execImpl : undefined
  const spawnImpl = typeof options?.spawnImpl === 'function' ? options.spawnImpl : spawn
  // An injected spawn means the pid in it is a fake: never hand that to
  // taskkill, terminate it through the child object instead.
  const ownsProcess = typeof options?.spawnImpl !== 'function'
  const now = typeof options?.now === 'function' ? options.now : Date.now
  const settleMs = clampInt(options?.settleMs, 0, 2_000, 60)
  const stopGraceMs = clampInt(options?.stopGraceMs, 0, 10_000, 700)
  const portBase = clampInt(options?.portBase, 1024, 65_000, PORT_BASE)

  /** Live and finished sessions, by id. */
  const sessions = new Map()
  let disposed = false

  /** Current settings snapshot (never throws). */
  function config() {
    try {
      return settings?.get?.() ?? {}
    } catch {
      return {}
    }
  }

  /** Cached environment report, when an env facade was supplied. */
  function envReport() {
    try {
      return env?.get?.() ?? undefined
    } catch {
      return undefined
    }
  }

  /** First existing file among the candidates. */
  function firstFile(candidates) {
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate !== '' && isFile(candidate)) return candidate
    }
    return ''
  }

  /** Locate the `adb` executable used when no facade is available. */
  function adbExecutable() {
    const value = config()
    const report = envReport()
    const fromFacade = (() => {
      try {
        return typeof adb?.executable === 'function' ? adb.executable() : ''
      } catch {
        return ''
      }
    })()
    const found = firstFile([
      value?.debug?.adb,
      value?.paths?.adb,
      fromFacade,
      report?.tools?.adb,
      report?.sdk?.platformTools?.adb,
      report?.sdk?.dir === undefined ? '' : path.join(String(report.sdk.dir), 'platform-tools', 'adb.exe'),
    ])
    if (found !== '') return found
    return resolveExecutable([], ['adb'])
  }

  /** Locate `jdb` next to the JDK the rest of the plugin already uses. */
  function jdbExecutable() {
    const value = config()
    const report = envReport()
    const suffix = process.platform === 'win32' ? 'jdb.exe' : 'jdb'
    const candidates = [value?.debug?.jdb]
    // Every known JDK home, not just the first: a stale `paths.javaHome` must
    // not shadow the JDK the environment probe actually found.
    const homes = [value?.paths?.javaHome, report?.java?.home, process.env.JAVA_HOME]
      .filter(entry => typeof entry === 'string' && entry.trim() !== '')
      .map(entry => entry.trim())
    for (const home of homes) {
      candidates.push(
        path.join(home, 'bin', suffix),
        path.join(home, '..', 'bin', suffix),
        path.join(home, 'jre', '..', 'bin', suffix),
      )
    }
    for (const key of [report?.tools?.javac, report?.tools?.java, report?.java?.javac, report?.java?.java]) {
      if (typeof key !== 'string' || key === '') continue
      candidates.push(path.join(path.dirname(key), suffix))
    }
    const found = firstFile(candidates)
    if (found !== '') return found
    return resolveExecutable([], ['jdb'])
  }

  /**
   * Run one adb invocation.
   *
   * Three ways, in order: an injected `execImpl` (unit tests and hosts that own
   * process execution), the adb facade (the normal path), or `runProcess` with
   * the resolved `adb` path. The returned shape is always the same.
   *
   * @param {string[]} args
   * @param {{ serial?: string, timeoutMs?: number, maxOutputChars?: number }} [spec]
   */
  async function runAdb(args, spec = {}) {
    const argv = (Array.isArray(args) ? args : []).map(String)
    const serial = typeof spec.serial === 'string' ? spec.serial : ''
    const timeoutMs = clampInt(spec.timeoutMs, 1_000, 600_000, ADB_TIMEOUT_MS)
    if (execImpl !== undefined) {
      const executable = adbExecutable() || 'adb'
      const withSerial = serial === '' ? argv : ['-s', serial, ...argv]
      try {
        const result = await execImpl(executable, withSerial, { timeoutMs, maxOutputChars: spec.maxOutputChars })
        return normalizeExecResult(result)
      } catch (error) {
        return { ok: false, stdout: '', stderr: String(error?.message ?? error), code: null }
      }
    }
    if (adb !== undefined && typeof adb.run === 'function') {
      try {
        const result = await adb.run(argv, {
          serial: serial === '' ? undefined : serial,
          timeoutMs,
          maxOutputChars: spec.maxOutputChars,
        })
        return normalizeExecResult(result)
      } catch (error) {
        return { ok: false, stdout: '', stderr: String(error?.message ?? error), code: null }
      }
    }
    const executable = adbExecutable()
    if (executable === '') {
      return { ok: false, stdout: '', stderr: '没有找到 adb：请在「安卓工坊 → 设置」里指定 Android SDK 或 adb 路径。', code: null }
    }
    const withSerial = serial === '' ? argv : ['-s', serial, ...argv]
    const result = await runProcess(executable, withSerial, {
      timeoutMs,
      mustSucceed: false,
      maxOutputChars: spec.maxOutputChars,
    })
    return normalizeExecResult(result)
  }

  /** One `adb shell <argv>` call. */
  async function adbShell(serial, argv, spec = {}) {
    return await runAdb(['shell', ...argv], { serial, ...spec })
  }

  /* ------------------------------------------------------- jdb process glue */

  /** Append decoded text to a session's unread buffer, trimming from the front. */
  function pushBuffer(session, text) {
    if (text === '') return
    session.buffer += text
    if (session.buffer.length <= MAX_BUFFER) return
    session.dropped = true
    session.buffer = session.buffer.slice(session.buffer.length - MAX_BUFFER)
  }

  /** Remember an unsolicited reply (a breakpoint hit) for `status()`. */
  function recordEvent(session, text, thread) {
    const clean = clipOutput(parseJdbPrompt(text), 1_500)
    session.suspended = thread !== ''
    session.thread = thread
    session.lastPromptAt = now()
    if (clean === '') return
    const event = {
      at: now(),
      text: clean,
      thread,
      suspended: thread !== '',
      breakpoint: /Breakpoint hit/i.test(clean),
    }
    session.events.push(event)
    if (session.events.length > MAX_EVENTS) session.events.shift()
    session.lastEvent = event
  }

  /**
   * Hand the buffered reply to the oldest waiter.
   *
   * The prompt is a ready-for-input marker that can sit anywhere in the reply
   * (see {@link scanPrompts}), so the reply is "everything received since the
   * last dispatch, with prompt tokens removed". `suspended` comes from the last
   * prompt token, which is the state jdb ended up in.
   */
  function dispatch(session) {
    const prompts = scanPrompts(session.buffer)
    if (prompts.length === 0) return
    const last = prompts[prompts.length - 1]
    const text = stripPrompts(session.buffer)
    session.buffer = ''
    session.suspended = last.suspended
    session.thread = last.thread
    session.lastPromptAt = now()
    const waiter = session.waiters.shift()
    if (waiter === undefined) {
      recordEvent(session, text, last.thread)
      return
    }
    if (waiter.kind === 'discard') return
    if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    waiter.resolve({ ok: true, text })
  }

  /** Schedule a dispatch, restarting the settle timer as more data arrives. */
  function pump(session) {
    if (session.settleTimer !== null) {
      clearTimeout(session.settleTimer)
      session.settleTimer = null
    }
    if (scanPrompts(session.buffer).length === 0) return
    session.settleTimer = setTimeout(() => {
      session.settleTimer = null
      dispatch(session)
    }, settleMs)
    // Deliberately *not* unref'd: dropping a pending dispatch would lose the
    // reply that is already in the buffer (and the host stays alive through the
    // jdb child anyway).
  }

  /**
   * Dispatch anything already buffered before a new command is written.
   *
   * Without this, a breakpoint hit that arrived while the agent was reading the
   * previous result would be handed to the *next* command as its reply. It is
   * recorded as an event instead.
   */
  function flushPending(session) {
    if (session.settleTimer !== null) {
      clearTimeout(session.settleTimer)
      session.settleTimer = null
    }
    if (scanPrompts(session.buffer).length > 0) dispatch(session)
  }

  /** Resolve every waiter (and every exit waiter) when jdb goes away. */
  function finishSession(session, reason, code) {
    if (session.state === 'exited') return
    session.state = 'exited'
    session.exit = { reason, code: Number.isFinite(code) ? code : null, at: now() }
    if (session.settleTimer !== null) {
      clearTimeout(session.settleTimer)
      session.settleTimer = null
    }
    const waiters = session.waiters.splice(0, session.waiters.length)
    for (const waiter of waiters) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      if (waiter.kind !== 'discard') waiter.resolve({ ok: false, failed: 'exited', text: '' })
    }
    for (const waiter of [...session.exitWaiters]) waiter.resolve()
    session.exitWaiters.clear()
    // A dead jdb means the port mapping now points at nothing: drop it.
    if (session.forwardActive) {
      void removeForward(session).catch(() => {})
    }
    logger.debug?.(`android-forge: jdb for ${session.package} exited (${reason}${code === undefined ? '' : ` ${code}`})`)
  }

  /** Wire the pipes of a freshly spawned jdb. */
  function attachReader(session) {
    const child = session.child
    const decoder = new StringDecoder('utf8')
    child.stdout?.on?.('data', chunk => {
      pushBuffer(session, Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk))
      pump(session)
    })
    child.stderr?.on?.('data', chunk => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      session.stderr = `${session.stderr}${text}`.slice(-MAX_STDERR)
    })
    child.on?.('error', error => {
      session.stderr = `${session.stderr}${String(error?.message ?? error)}`.slice(-MAX_STDERR)
      finishSession(session, 'error')
    })
    child.on?.('exit', code => finishSession(session, 'exit', code))
  }

  /** Wait for the next reply, or fail on timeout / process exit. */
  function waitForPrompt(session, timeoutMs) {
    if (session.state === 'exited') return Promise.resolve({ ok: false, failed: 'exited', text: '' })
    return new Promise(resolve => {
      const waiter = {
        kind: 'command',
        resolve: value => resolve(value),
        startedAt: now(),
        timer: setTimeout(() => {
          // Keep the position in the queue: the late reply must be swallowed,
          // not handed to the next command as its own reply.
          waiter.kind = 'discard'
          waiter.resolve = () => {}
          resolve({ ok: false, failed: 'timeout', text: '' })
        }, Math.max(50, clampInt(timeoutMs, 50, 600_000, DEFAULT_COMMAND_TIMEOUT_MS))),
      }
      session.waiters.push(waiter)
      pump(session)
    })
  }
  /** Write one line to jdb's stdin. */
  function writeToJdb(session, text) {
    try {
      const stdin = session.child?.stdin
      if (stdin === undefined || stdin === null) return false
      if (stdin.writable === false) return false
      stdin.write(text)
      return true
    } catch {
      return false
    }
  }

  /** Close jdb's stdin so it detaches and exits on its own. */
  function closeStdin(session) {
    try {
      session.child?.stdin?.end?.()
    } catch {
      /* the process may already be gone */
    }
  }

  /** Terminate jdb, preferring the child handle over a raw pid. */
  function killJdb(session) {
    const child = session.child
    if (child === undefined || child === null) return
    if (!ownsProcess) {
      // Injected spawn: the pid is synthetic, so only the handle may be used.
      try {
        child.kill?.()
      } catch {
        /* ignore */
      }
      return
    }
    const pid = child.pid
    if (typeof pid === 'number' && Number.isFinite(pid) && pid > 0) {
      killTree(pid)
      return
    }
    try {
      child.kill?.()
    } catch {
      /* ignore */
    }
  }

  /** Resolve when jdb exits, or after `timeoutMs` (false). */
  function waitExit(session, timeoutMs) {
    if (session.state === 'exited') return Promise.resolve(true)
    return new Promise(resolve => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer)
          session.exitWaiters.delete(waiter)
          resolve(true)
        },
      }
      const timer = setTimeout(() => {
        session.exitWaiters.delete(waiter)
        resolve(false)
      }, Math.max(0, timeoutMs))
      session.exitWaiters.add(waiter)
    })
  }

  /** Serialise commands per session: jdb has exactly one prompt to answer. */
  function enqueue(session, task) {
    const run = session.chain.then(task, task)
    session.chain = run.then(() => undefined, () => undefined)
    return run
  }

  /* ------------------------------------------------------------ adb plumbing */

  /** The package's current pid, or 0. */
  async function findPid(serial, packageName) {
    const direct = await adbShell(serial, ['pidof', packageName], { timeoutMs: 15_000 })
    const fromPidof = direct.ok ? parsePidOutput(direct.stdout) : 0
    if (fromPidof > 0) return { pid: fromPidof, via: 'pidof', detail: '' }
    // Android images without `pidof` (and a shell that prints "not found" with
    // exit 0) land here; the ps table is the documented fallback.
    const ps = await adbShell(serial, ['ps', '-A'], { timeoutMs: 20_000, maxOutputChars: 400_000 })
    const fromPs = ps.ok ? parsePidOutput(ps.stdout, packageName) : 0
    if (fromPs > 0) return { pid: fromPs, via: 'ps', detail: '' }
    return {
      pid: 0,
      via: 'none',
      detail: oneLineText(`${direct.stdout} ${direct.stderr} ${ps.stdout}`.trim(), 200),
    }
  }

  /**
   * Is this package debuggable?
   *
   * Two independent pieces of evidence, as the platform offers them: `run-as`
   * succeeds (the shell can act as the app, which the platform only allows for
   * a debuggable package), or the package dump carries the DEBUGGABLE flag.
   */
  async function checkDebuggable(serial, packageName) {
    const runAs = await adbShell(serial, ['run-as', packageName, 'true'], { timeoutMs: 20_000 })
    const runAsText = `${runAs.stdout}\n${runAs.stderr}`.trim()
    if (runAs.ok) return { debuggable: true, via: 'run-as', detail: '' }
    const dump = await adbShell(serial, ['dumpsys', 'package', packageName], {
      timeoutMs: DUMP_TIMEOUT_MS,
      maxOutputChars: 400_000,
    })
    if (dump.ok && /(^|\s)DEBUGGABLE(\s|$)/m.test(dump.stdout)) {
      return { debuggable: true, via: 'dumpsys', detail: '' }
    }
    return {
      debuggable: false,
      via: 'run-as+dumpsys',
      detail: oneLineText(runAsText === '' ? `${dump.stderr}\n${dump.stdout}` : runAsText, 240),
    }
  }

  /** Ports already owned by a live session. */
  function usedPorts() {
    const ports = new Set()
    for (const session of sessions.values()) {
      if (session.state === 'exited') continue
      ports.add(session.port)
    }
    return ports
  }

  /** Candidate host ports for a new forward, skipping this module's own. */
  function portCandidates() {
    const used = usedPorts()
    const list = []
    for (let offset = 0; offset < PORT_TRIES; offset += 1) {
      const port = portBase + offset
      if (used.has(port)) continue
      list.push(port)
    }
    return list
  }

  /**
   * Create the `jdwp:<pid>` forward.
   *
   * The port is verified by adb itself: a host process may already own the
   * candidate, and `adb forward` then fails with "cannot bind listener". Each
   * failed attempt is removed again so nothing stale is left behind.
   */
  async function openForward(serial, pid, wantedPort) {
    const used = usedPorts()
    const candidates = wantedPort > 0 ? [wantedPort] : portCandidates()
    let detail = ''
    for (const port of candidates) {
      if (used.has(port)) {
        detail = `端口 ${port} 已经被另一个调试会话占用。`
        break
      }
      const result = await runAdb(['forward', `tcp:${port}`, `jdwp:${pid}`], { serial, timeoutMs: 20_000 })
      const text = `${result.stdout}\n${result.stderr}`.trim()
      const failed = !result.ok || /error|cannot|failed|busy|already in use/i.test(text)
      if (!failed) return { ok: true, port, detail: '' }
      detail = oneLineText(text, 240)
      await runAdb(['forward', '--remove', `tcp:${port}`], { serial, timeoutMs: 15_000 })
    }
    return { ok: false, port: 0, detail }
  }

  /** Remove the forward that belongs to a session (idempotent). */
  async function removeForward(session) {
    if (session.forwardActive !== true) return { ok: true, removed: false, detail: '已经移除' }
    session.forwardActive = false
    const result = await runAdb(['forward', '--remove', `tcp:${session.port}`], {
      serial: session.serial,
      timeoutMs: 15_000,
    })
    const text = `${result.stdout}\n${result.stderr}`.trim()
    const gone = result.ok || /no such|not found|does not exist/i.test(text)
    return { ok: gone, removed: true, detail: oneLineText(text, 200) }
  }

  /** True when `adb forward --list` still shows the session's port. */
  async function forwardStillListed(session) {
    const result = await runAdb(['forward', '--list'], { serial: session.serial, timeoutMs: 10_000 })
    if (!result.ok) return false
    for (const raw of result.stdout.split(/\r?\n/)) {
      const columns = raw.trim().split(/\s+/)
      if (columns.includes(`tcp:${session.port}`)) return true
    }
    return false
  }

  /**
   * Drop a lingering `am set-debug-app -w` flag for this device.
   *
   * A launch that waits for a debugger shows the 「Waiting For Debugger」 dialog
   * until *some* debugger attaches. A run that crashed before attaching leaves
   * that flag behind, and every later launch of the app then hangs on the
   * dialog. Clearing it is best effort: the setting is device-wide, so if it
   * cannot be cleared the session still works.
   */
  async function clearDebugApp(serial) {
    const result = await adbShell(serial, ['am', 'clear-debug-app'], { timeoutMs: 15_000 })
    const ok = result.ok || /Success/i.test(`${result.stdout}${result.stderr}`)
    logger.debug?.(`android-forge: clear-debug-app on ${serial}: ${ok ? 'ok' : 'failed'}`)
    return ok
  }

  /* -------------------------------------------------------------- sessions */

  /** True when a session can still answer. */
  function isLive(session) {
    if (session === undefined) return false
    if (session.state === 'exited' || session.stopping === true) return false
    return true
  }

  /** Look a session up by id, or by "the only live one" when the id is empty. */
  function resolveSession(requested) {
    const id = typeof requested === 'string' ? requested.trim() : ''
    if (id !== '') {
      const session = sessions.get(id)
      return session === undefined ? { session: undefined, message: `没有这个调试会话：${id}。先列出调试会话看现在有哪些。` } : { session }
    }
    const live = [...sessions.values()].filter(session => isLive(session))
    if (live.length === 1) return { session: live[0] }
    if (live.length === 0) return { session: undefined, message: '现在没有调试会话。先附加（start）一个可调试的应用。' }
    return {
      session: undefined,
      message: `现在有 ${live.length} 个调试会话（${live.map(session => session.id).join('、')}），请指定 sessionId。`,
    }
  }

  /** Spawn jdb, attach, and return once it is at its first prompt. */
  async function attachJdb(session, timeoutMs) {
    const executable = jdbExecutable()
    if (executable === '') {
      return {
        ok: false,
        code: 'attach',
        message: '没有找到 jdb。它和 javac 一起装在 JDK 里；请在「安卓工坊 → 设置」里指定 javaHome（例如 C:\\Program Files\\Java\\latest\\jdk-27），'
          + '或把 jdk 的 bin 目录加进 PATH。',
        output: '',
      }
    }
    session.jdbPath = executable
    let child
    try {
      // `-attach host:port` picks the *default* connector, and on Windows that
      // is the shared-memory one: it fails with "shmemBase_attach failed".
      // The socket connector has to be named explicitly.
      child = spawnImpl(executable, ['-connect', `${SOCKET_CONNECTOR}:hostname=localhost,port=${session.port}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...JDB_ENV },
      })
    } catch (error) {
      return { ok: false, code: 'attach', message: `启动 jdb 失败：${oneLineText(error?.message ?? error, 200)}。`, output: '' }
    }
    session.child = child
    session.startedAt = now()
    session.lastUsedAt = session.startedAt
    attachReader(session)
    // A jdb that cannot connect prints to stderr and exits; waiting for the
    // prompt then fails with the process' own words in the message.
    const outcome = await waitForPrompt(session, timeoutMs)
    if (outcome.ok !== true) {
      const stderr = session.stderr.trim()
      const reason = outcome.failed === 'exited'
        ? `jdb 还没附加就退出了（退出码 ${session.exit?.code ?? '未知'}）`
        : `jdb 在 ${timeoutMs}ms 内没有出现提示符`
      return {
        ok: false,
        code: outcome.failed === 'exited' ? 'attach' : 'timeout',
        message: `${reason}。先确认应用还在运行（pid ${session.pid}）、端口映射 ${session.port} 还在，再重试；`
          + `进程重启后 pid 会变，需要重新 start。${stderr === '' ? '' : ` jdb 输出：${oneLineText(stderr, 240)}`}`,
        output: clipOutput(stderr),
        attachOutput: '',
      }
    }
    const attached = parseJdbPrompt(outcome.text)
    session.state = 'attached'
    session.attachOutput = clipOutput(attached, 600)
    return { ok: true, code: '', message: '', output: '', attachOutput: session.attachOutput }
  }

  /**
   * Attach to a debuggable app.
   *
   * @param {{
   *   serial: string,
   *   package: string,
   *   port?: number,
   *   timeoutMs?: number,
   * }} input
   */
  async function start(input = {}) {
    if (disposed) return { ok: false, sessionId: '', pid: 0, port: 0, code: 'disposed', message: '调试模块已经释放，请重启插件后再试。' }
    const serial = cleanSerial(input.serial)
    if (serial === '') {
      return {
        ok: false, sessionId: '', pid: 0, port: 0, code: 'serial',
        message: '没有指定设备。请传入 serial（例如 emulator-5554 或 127.0.0.1:16384），或在「安卓工坊」里先选中一台在线设备。',
      }
    }
    const packageName = cleanPackage(input.package)
    if (packageName === '') {
      return {
        ok: false, sessionId: '', pid: 0, port: 0, code: 'package',
        message: '包名不合法。只能包含字母、数字、下划线和点，例如 com.example.app；先把应用装上再调试。',
      }
    }
    const timeoutMs = clampInt(input.timeoutMs, 3_000, 180_000, DEFAULT_ATTACH_TIMEOUT_MS)
    const wantedPort = Number.isFinite(Number(input.port)) && Number(input.port) > 0
      ? clampInt(input.port, 1024, 65_535, 0)
      : 0
    const startedAt = now()

    // 1. Reuse: attaching twice to the same process would fight over the socket.
    for (const session of sessions.values()) {
      if (session.serial !== serial || session.package !== packageName) continue
      if (!isLive(session)) continue
      session.lastUsedAt = now()
      return {
        ok: true,
        sessionId: session.id,
        pid: session.pid,
        port: session.port,
        reused: true,
        message: `已经附加在 ${packageName} 上（pid ${session.pid}，端口 ${session.port}），继续用这个会话即可。`,
        elapsedMs: now() - startedAt,
      }
    }

    // 2. Cap: each session owns one jdb process and one forward.
    const liveCount = [...sessions.values()].filter(session => isLive(session)).length
    if (liveCount >= MAX_SESSIONS) {
      const active = [...sessions.values()].filter(session => isLive(session)).map(session => `${session.package}(${session.id})`)
      return {
        ok: false, sessionId: '', pid: 0, port: 0, code: 'limit',
        message: `最多同时 ${MAX_SESSIONS} 个调试会话，现在有 ${active.join('、')}。先 stop 掉一个再附加新的。`,
      }
    }
    if (wantedPort > 0 && usedPorts().has(wantedPort)) {
      return {
        ok: false, sessionId: '', pid: 0, port: wantedPort, code: 'forward',
        message: `端口 ${wantedPort} 已经被另一个调试会话占用，换一个端口，或者不指定 port 让工具自己挑。`,
      }
    }

    // 3. The app must be running and debuggable; each check has its own sentence.
    const found = await findPid(serial, packageName)
    if (found.pid <= 0) {
      return {
        ok: false, sessionId: '', pid: 0, port: 0, code: 'no-pid',
        message: `应用 ${packageName} 没有在运行（pidof 没有输出）。先在设备上启动它：android_app action=launch，或者用 `
          + `adb shell am set-debug-app -w ${packageName} 再启动，这样启动时会等调试器附加。`,
      }
    }
    const debuggable = await checkDebuggable(serial, packageName)
    if (debuggable.debuggable !== true) {
      // A failed attempt still owns the `-w` flag it may have left behind.
      await clearDebugApp(serial)
      return {
        ok: false, sessionId: '', pid: found.pid, port: 0, code: 'not-debuggable',
        message: `${packageName} 不是可调试的应用（run-as 失败，dumpsys 里也没有 DEBUGGABLE）。请装一个 debug 构建：`
          + 'Gradle 的 assembleDebug，或者本插件 android_build 的 debug 产物，然后再试。'
          + `${debuggable.detail === '' ? '' : ` 系统输出：${debuggable.detail}`}`,
      }
    }

    // 4. Forward first, so jdb has something to attach to.
    const forward = await openForward(serial, found.pid, wantedPort)
    if (forward.ok !== true) {
      await clearDebugApp(serial)
      return {
        ok: false, sessionId: '', pid: found.pid, port: 0, code: 'forward',
        message: `端口映射失败（adb forward tcp:<port> jdwp:${found.pid}）：${forward.detail === '' ? 'adb 没有返回原因' : forward.detail}。`
          + '换一个 port，或者先 adb forward --list 看看有没有残留的映射。',
      }
    }

    // 5. Attach.
    const session = {
      id: sessionId(),
      serial,
      package: packageName,
      pid: found.pid,
      port: forward.port,
      pidVia: found.via,
      debuggableVia: debuggable.via,
      jdbPath: '',
      child: undefined,
      startedAt: startedAt,
      lastUsedAt: startedAt,
      lastPromptAt: 0,
      state: 'attaching',
      suspended: false,
      thread: '',
      forwardActive: true,
      stopping: false,
      commands: 0,
      lastCommand: '',
      buffer: '',
      waiters: [],
      exitWaiters: new Set(),
      settleTimer: null,
      events: [],
      lastEvent: undefined,
      stderr: '',
      exit: undefined,
      dropped: false,
      attachOutput: '',
      chain: Promise.resolve(),
    }
    sessions.set(session.id, session)
    const attached = await attachJdb(session, timeoutMs)
    if (attached.ok !== true) {
      // Roll back everything this attempt created, including the forward and
      // any wait-for-debugger flag left on the device.
      await removeForward(session).catch(() => {})
      killJdb(session)
      sessions.delete(session.id)
      await clearDebugApp(serial)
      return {
        ok: false, sessionId: '', pid: found.pid, port: forward.port, code: attached.code, message: attached.message,
        output: attached.output ?? '',
      }
    }

    // The app is attached now, so the `-w` flag has done its job: clearing it
    // here is what keeps a crashed/aborted run from leaving the device on the
    // 「Waiting For Debugger」 dialog for the *next* launch.
    await clearDebugApp(serial)

    const elapsedMs = now() - startedAt
    logger.debug?.(`android-forge: attached jdb to ${packageName} (pid ${found.pid}, port ${forward.port}) in ${elapsedMs}ms`)
    return {
      ok: true,
      sessionId: session.id,
      pid: found.pid,
      port: forward.port,
      serial,
      package: packageName,
      jdbPath: session.jdbPath,
      debuggableVia: debuggable.via,
      pidVia: found.via,
      attachOutput: session.attachOutput,
      elapsedMs,
      message: `已附加到 ${packageName}（pid ${found.pid}，端口 ${forward.port}）。`
        + `下一步：breakAt("${session.id}", "${packageName}.MainActivity:42") 设断点，然后 resume 让应用跑起来。`,
    }
  }

  /**
   * Send one jdb command and return the text up to the next prompt.
   *
   * @param {{ sessionId?: string, command: string, timeoutMs?: number }} input
   */
  async function command(input = {}) {
    if (disposed) return { ok: false, output: '', code: 'disposed', message: '调试模块已经释放。' }
    const resolved = resolveSession(input.sessionId)
    if (resolved.session === undefined) {
      return { ok: false, output: '', code: 'no-session', message: resolved.message }
    }
    const session = resolved.session
    const normalized = normalizeJdbCommand(input.command)
    if (normalized.ok !== true) {
      return { ok: false, output: '', code: 'bad-command', sessionId: session.id, message: normalized.message }
    }
    if (session.state === 'exited') {
      return {
        ok: false, output: '', code: 'exited', sessionId: session.id,
        message: `jdb 已经退出了（${session.exit?.reason ?? '未知原因'} ${session.exit?.code ?? ''}）。应用可能崩溃或重启了，重新附加（start）一个新的会话。`,
      }
    }
    const timeoutMs = clampInt(input.timeoutMs, 50, 300_000, DEFAULT_COMMAND_TIMEOUT_MS)
    return await enqueue(session, async () => {
      const startedAt = now()
      session.commands += 1
      session.lastUsedAt = startedAt
      session.lastCommand = normalized.command
      // Anything that arrived between calls (a breakpoint hit) belongs to
      // `status()`, not to this command's reply.
      flushPending(session)
      if (writeToJdb(session, `${normalized.command}\n`) !== true) {
        finishSession(session, 'stdin-closed')
        return {
          ok: false, output: '', code: 'exited', sessionId: session.id,
          message: '写不进 jdb 的 stdin：进程已经退出了，重新附加（start）一个新的会话。',
        }
      }
      const outcome = await waitForPrompt(session, timeoutMs)
      const elapsedMs = now() - startedAt
      if (outcome.ok !== true && outcome.failed === 'timeout') {
        // The late reply is swallowed by the discard sentinel; hand back what
        // had arrived so the agent can see whether jdb was merely slow.
        const partial = clipOutput(parseJdbPrompt(stripPrompts(session.buffer), normalized.command))
        return {
          ok: false,
          output: partial,
          code: 'timeout',
          sessionId: session.id,
          command: normalized.command,
          elapsedMs,
          message: `${normalized.command} 在 ${timeoutMs}ms 内没有回到提示符。`
            + '应用可能还在跑（例如 cont 之后没有命中断点），或者 jdb 卡住了；'
            + `可以先看会话状态（status），或调大 timeoutMs；再不行就 stop 掉重新附加。`
            + `${partial === '' ? '' : ` 已经收到的输出：${oneLineText(partial, 200)}`}`,
        }
      }
      if (outcome.ok !== true) {
        return {
          ok: false, output: clipOutput(session.stderr), code: 'exited', sessionId: session.id,
          command: normalized.command, elapsedMs,
          message: `jdb 在命令执行中退出了（${session.exit?.reason ?? '未知'}）。应用可能崩溃了；先看 crash 日志（crashReport），再重新附加（start）。`,
        }
      }
      const cleaned = parseJdbPrompt(outcome.text, normalized.command)
      const output = clipOutput(cleaned)
      const error = classifyJdbError(output)
      const lines = output === '' ? 0 : output.split('\n').length
      const suspended = session.suspended
      return {
        ok: true,
        output,
        sessionId: session.id,
        command: normalized.command,
        elapsedMs,
        lines,
        truncated: cleaned.length > MAX_OUTPUT_CHARS,
        suspended,
        thread: suspended ? session.thread ?? '' : '',
        error,
        message: output === ''
          ? `已执行 ${normalized.command}，没有输出${suspended ? '（应用已暂停）' : '（应用仍在运行）'}。`
          : `已执行 ${normalized.command}：${lines} 行输出${suspended ? '，应用已暂停在一个线程上（可以看 locals / where / print）' : '，应用仍在运行'}。`,
      }
    })
  }

  /* ------------------------------------------------------ convenience layer */

  /** Validate a breakpoint location (`Class:line`, `Class.method`, `Class.method()`). */
  function cleanLocation(location) {
    const text = typeof location === 'string' ? location.trim() : ''
    if (text === '') return { ok: false, location: '', message: '断点位置是空的，写成 com.example.MainActivity:42 或 com.example.MainActivity.onCreate。' }
    if (text.length > 300) return { ok: false, location: '', message: '断点位置太长了。' }
    if (!/^[A-Za-z0-9_.$<>[\]:()\-]+$/.test(text)) {
      return { ok: false, location: '', message: '断点位置只能由字母、数字和 _.$<>:()[]- 组成，例如 com.example.MainActivity:42。' }
    }
    return { ok: true, location: text, message: '' }
  }

  /** `stop in <location>`: break when execution reaches that class/line. */
  async function breakAt(id, location, options = {}) {
    const parsed = cleanLocation(location)
    if (parsed.ok !== true) return { ok: false, output: '', code: 'bad-location', message: parsed.message }
    return await command({ sessionId: id, command: `stop in ${parsed.location}`, timeoutMs: options.timeoutMs })
  }

  /** `cont`: resume every thread. */
  async function resume(id, options = {}) {
    return await command({ sessionId: id, command: 'cont', timeoutMs: options.timeoutMs })
  }

  /** `next`: step over the current line. */
  async function stepOver(id, options = {}) {
    return await command({ sessionId: id, command: 'next', timeoutMs: options.timeoutMs })
  }

  /** `step`: step into the current call. */
  async function stepInto(id, options = {}) {
    return await command({ sessionId: id, command: 'step', timeoutMs: options.timeoutMs })
  }

  /** `step up`: run until the current method returns. */
  async function stepOut(id, options = {}) {
    return await command({ sessionId: id, command: 'step up', timeoutMs: options.timeoutMs })
  }

  /** `locals`: the local variables of the current frame. */
  async function locals(id, options = {}) {
    return await command({ sessionId: id, command: 'locals', timeoutMs: options.timeoutMs })
  }

  /** `where`: the stack of the current thread. */
  async function stack(id, options = {}) {
    return await command({ sessionId: id, command: 'where', timeoutMs: options.timeoutMs })
  }

  /** `where`, spelled like the jdb command it sends. */
  async function where(id, options = {}) {
    return await stack(id, options)
  }

  /** `threads`: every thread with its state, current one marked. */
  async function threads(id, options = {}) {
    return await command({ sessionId: id, command: 'threads', timeoutMs: options.timeoutMs })
  }

  /** `print <expression>`. */
  async function print(id, expression, options = {}) {
    const text = typeof expression === 'string' ? expression.trim() : ''
    if (text === '' || /[\r\n]/.test(text) || text.length > MAX_EXPRESSION_CHARS) {
      return { ok: false, output: '', code: 'bad-expression', message: `表达式不合法（非空、无换行、最多 ${MAX_EXPRESSION_CHARS} 个字符）。` }
    }
    return await command({ sessionId: id, command: `print ${text}`, timeoutMs: options.timeoutMs })
  }

  /** `list [line]`: the source around the current frame (needs -sourcepath). */
  async function listSource(id, line, options = {}) {
    const suffix = Number.isFinite(Number(line)) && Number(line) > 0 ? ` ${Math.trunc(Number(line))}` : ''
    return await command({ sessionId: id, command: `list${suffix}`, timeoutMs: options.timeoutMs })
  }

  /** Session snapshot, including the last unsolicited event (breakpoint hit). */
  async function status(input = {}) {
    const resolved = resolveSession(input.sessionId)
    if (resolved.session === undefined) {
      return { ok: false, sessionId: '', state: 'missing', message: resolved.message }
    }
    const session = resolved.session
    return {
      ok: true,
      sessionId: session.id,
      serial: session.serial,
      package: session.package,
      pid: session.pid,
      port: session.port,
      state: session.state,
      suspended: session.suspended,
      stopped: session.suspended,
      thread: session.thread ?? '',
      commands: session.commands,
      lastCommand: session.lastCommand,
      startedAt: session.startedAt,
      uptimeMs: Math.max(0, now() - session.startedAt),
      idleMs: Math.max(0, now() - session.lastUsedAt),
      attachOutput: session.attachOutput,
      lastEvent: session.lastEvent,
      events: session.events.length,
      jdbPath: session.jdbPath,
      forwardActive: session.forwardActive,
      dropped: session.dropped,
      message: session.suspended
        ? `${session.package} 已暂停${session.thread ? `在线程 ${session.thread}` : ''}，可以看 locals / where / print。`
        : `${session.package} 在运行（pid ${session.pid}），jdb 已附加在端口 ${session.port}。`,
    }
  }

  /** Every session this module holds, live or exited. */
  async function list() {
    const rows = [...sessions.values()].map(session => ({
      sessionId: session.id,
      serial: session.serial,
      package: session.package,
      pid: session.pid,
      port: session.port,
      state: session.state,
      suspended: session.suspended,
      commands: session.commands,
      startedAt: session.startedAt,
      uptimeMs: Math.max(0, now() - session.startedAt),
      lastEvent: session.lastEvent,
    }))
    return {
      ok: true,
      count: rows.length,
      max: MAX_SESSIONS,
      sessions: rows,
      message: rows.length === 0
        ? '现在没有调试会话。先附加（start）一个可调试的应用。'
        : `${rows.length}/${MAX_SESSIONS} 个调试会话：${rows.map(row => `${row.package}@${row.port}`).join('、')}。`,
    }
  }

  /**
   * End one session: close stdin, remove the forward, then make sure jdb is gone.
   *
   * The order matters. Closing stdin lets jdb detach and resume the debuggee on
   * its own; removing the forward right after guarantees no stale mapping
   * survives even if the JVM hangs; the kill is the backstop and runs last.
   */
  async function stop(input = {}) {
    const resolved = resolveSession(input.sessionId)
    if (resolved.session === undefined) {
      return { ok: false, code: 'no-session', cleanup: [], message: resolved.message }
    }
    const session = resolved.session
    if (session.stopping === true) {
      return { ok: true, sessionId: session.id, cleanup: [], alreadyStopping: true, message: '这个会话正在结束。' }
    }
    session.stopping = true
    const cleanup = []
    closeStdin(session)
    cleanup.push('stdin')
    const forward = await removeForward(session).catch(() => ({ ok: false, detail: '' }))
    cleanup.push('forward')
    const exited = await waitExit(session, stopGraceMs)
    if (!exited) {
      killJdb(session)
      cleanup.push('kill')
      await waitExit(session, 1_000)
    }
    // Last: a session started from `am set-debug-app -w` must not leave the
    // device showing 「Waiting For Debugger」 for the app's next launch.
    const debugAppCleared = await clearDebugApp(session.serial).catch(() => false)
    if (debugAppCleared) cleanup.push('debug-app')
    const stillPresent = await forwardStillListed(session)
    sessions.delete(session.id)
    const jdbGone = session.state === 'exited'
    logger.debug?.(`android-forge: stopped debug session ${session.id} (${cleanup.join(' → ')}), forward present: ${stillPresent}`)
    return {
      ok: true,
      sessionId: session.id,
      package: session.package,
      pid: session.pid,
      port: session.port,
      cleanup,
      jdbExited: jdbGone,
      debugAppCleared,
      forwardRemoved: stillPresent !== true,
      forwardStillPresent: stillPresent === true,
      message: `已结束 ${session.package} 的调试会话：${cleanup.join(' → ')}`
        + `${stillPresent === true ? `，但端口 ${session.port} 的映射还在（adb forward --remove tcp:${session.port} 可手动清理）` : '，端口映射已清理'}`
        + `${debugAppCleared ? '，并清掉了 set-debug-app 状态' : ''}。`,
    }
  }

  /**
   * Crash-buffer report.
   *
   * Reads `logcat -b crash -d` and keeps only the blocks that belong to
   * `package` when one is given. Native symbolication is deliberately not
   * attempted (it needs the unstripped `.so` files and `ndk-stack`); the raw
   * addresses are reported as-is.
   */
  async function crashReport(input = {}) {
    const serial = cleanSerial(input.serial)
    if (serial === '') {
      return { ok: false, text: '', entries: [], code: 'serial', message: '没有指定设备。请传入 serial（例如 emulator-5554）。' }
    }
    const packageName = String(input.package ?? '').trim() === '' ? '' : cleanPackage(input.package)
    if (String(input.package ?? '').trim() !== '' && packageName === '') {
      return { ok: false, text: '', entries: [], code: 'package', message: '包名不合法（只能包含字母、数字、下划线和点）。' }
    }
    const lines = clampInt(input.lines, 10, 2_000, DEFAULT_CRASH_LINES)
    let result = await adbShell(serial, ['logcat', '-b', 'crash', '-d', '-t', String(lines)], {
      timeoutMs: LOGCAT_TIMEOUT_MS,
      maxOutputChars: 600_000,
    })
    if (!result.ok) {
      // `-t` is not understood by some old logcat builds; the whole buffer with
      // a tail cut is the same answer for a crash log.
      result = await adbShell(serial, ['logcat', '-b', 'crash', '-d'], {
        timeoutMs: LOGCAT_TIMEOUT_MS,
        maxOutputChars: 600_000,
      })
    }
    if (!result.ok) {
      const error = oneLineText(`${result.stderr}\n${result.stdout}`, 300)
      return {
        ok: false, text: '', entries: [], code: 'logcat',
        message: `读不到 crash 日志：${error === '' ? 'adb 没有返回内容' : error}。确认设备在线（android_devices），或者先用 adb logcat -b crash -d 手动看一眼。`,
      }
    }
    const raw = result.stdout
    const trimmed = raw.split(/\r?\n/).slice(-Math.max(lines, 10)).join('\n')
    let entries = parseCrashLog(trimmed)
    if (packageName !== '') {
      const blocks = groupCrashBlocks(entries)
      const kept = blocks.filter(block => block.some(entry =>
        entry.message.includes(packageName) || entry.tag.includes(packageName)))
      entries = kept.flat()
    }
    // Drop the `beginning of crash` markers: they carry no information.
    entries = entries.filter(entry => !/beginning of crash/i.test(entry.message))
    const text = clipOutput(renderCrashEntries(entries), MAX_CRASH_TEXT)
    const native = /Fatal signal|signal \d+ \(SIG|SIGSEGV|SIGABRT|\/libc\.so|>>> \S+ <</.test(text)
    const subject = packageName === '' ? '设备' : packageName
    let message
    if (text === '') {
      message = packageName === ''
        ? `crash 缓冲区是空的（最近 ${lines} 行里没有崩溃记录）。应用还没崩溃过，或者缓冲区已经被清掉。`
        : `crash 缓冲区里没有 ${packageName} 的崩溃记录（最近 ${lines} 行）。可能崩溃发生在更早的日志里，调大 lines 再试。`
    } else {
      message = `从 crash 缓冲区读到 ${subject} 的 ${entries.length} 条记录（最近 ${lines} 行）。`
        + `${native ? '这是 native 崩溃，地址没有符号化（需要未剥离的 .so 和 ndk-stack）；排查时看 lib 名和信号类型。' : '第一条通常是 FATAL EXCEPTION 和异常栈。'}`
    }
    return {
      ok: true,
      text,
      entries,
      level: native ? 'native' : 'java',
      lines,
      package: packageName,
      message,
    }
  }

  /** Release every session. Safe to call twice. */
  async function dispose() {
    if (disposed) return
    disposed = true
    // Stop *before* clearing the map: `stop` looks the session up by id, and a
    // cleared map would silently skip every forward and process.
    const open = [...sessions.values()]
    await Promise.allSettled(open.map(session => stop({ sessionId: session.id })))
    sessions.clear()
  }

  return {
    start,
    status,
    list,
    command,
    stop,
    dispose,
    crashReport,
    breakAt,
    resume,
    stepOver,
    stepInto,
    stepOut,
    locals,
    stack,
    where,
    threads,
    print,
    listSource,
    /** jdb executable this facade would use (diagnostics for the page/routes). */
    jdbPath: jdbExecutable,
    /** Internal view for tests and the routes: the raw session objects. */
    __sessions: () => [...sessions.values()],
  }
}

/**
 * Module-level crash report helper.
 *
 * `createDebugger(...).crashReport(...)` is the usual entry point (it already
 * holds the adb facade). This export exists for callers that only need the
 * crash-buffer reader: pass `adb` in the options (or as the first positional
 * argument) and it behaves identically.
 *
 * @param {{
 *   serial: string,
 *   package?: string,
 *   lines?: number,
 *   adb?: any,
 *   settings?: any,
 *   env?: any,
 *   logger?: any,
 *   execImpl?: Function,
 *   now?: Function,
 * }} options
 * @param {{ adb?: any, settings?: any, env?: any, logger?: any, execImpl?: Function }} [extra]
 */
export async function crashReport(options, extra = {}) {
  const looksLikeAdb = options !== null && typeof options === 'object'
    && (typeof options.shell === 'function' || typeof options.run === 'function')
  const input = looksLikeAdb ? { ...extra, adb: options } : { ...(options ?? {}) }
  if (input.adb === undefined || input.adb === null) {
    return {
      ok: false,
      text: '',
      entries: [],
      code: 'no-adb',
      message: '这个导出的 crashReport 需要 adb 门面：传 { adb }，或改用 createDebugger(...).crashReport({ serial, package, lines })。',
    }
  }
  const debuggerFacade = createDebugger({
    adb: input.adb,
    settings: input.settings,
    env: input.env,
    logger: input.logger,
    execImpl: input.execImpl,
    now: input.now,
  })
  try {
    return await debuggerFacade.crashReport({
      serial: input.serial,
      package: input.package,
      lines: input.lines,
    })
  } finally {
    await debuggerFacade.dispose()
  }
}
