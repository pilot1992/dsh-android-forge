/**
 * The one place that starts external processes.
 *
 * Android's toolchain is a pile of `.exe`, `.bat` and `.cmd` entry points
 * (adb, emulator, avdmanager, sdkmanager, the new `android` CLI, gradle,
 * aapt2, d8, apksigner) whose behaviour differs in three ways that hurt if each
 * caller improvises:
 *
 * - `.bat`/`.cmd` files cannot be spawned directly on Windows, and passing an
 *   argument array through a shell re-quotes spaces incorrectly;
 * - a build or an emulator boot can hang forever, so every call needs a timeout
 *   that also kills the *tree* (gradle and java spawn children of their own);
 * - output arrives as UTF-8 but interleaved with progress bars, ANSI escapes,
 *   and occasionally a console-code-page error message.
 *
 * `runProcess` normalises all three and never throws unless `mustSucceed` is
 * set, so callers can translate a failure into a readable diagnostic.
 *
 * @module dsh-android-forge/lib/process
 */

import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, statSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { squashProgress } from './util.js'

/** Default deadline for a short tool invocation. */
export const DEFAULT_TIMEOUT_MS = 60_000

/** Default per-stream capture ceiling (characters, not bytes). */
export const DEFAULT_MAX_OUTPUT_CHARS = 1_500_000

/** Env patch that makes JVM tools speak English and UTF-8 on a Chinese Windows. */
export const JAVA_ENV = Object.freeze({
  JAVA_TOOL_OPTIONS: '-Duser.language=en -Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8',
})

/** A failed process invocation, carrying what the caller needs to explain it. */
export class ProcessError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   code?: string,
   *   exitCode?: number | null,
   *   signal?: string | null,
   *   stdout?: string,
   *   stderr?: string,
   *   command?: string,
   *   args?: readonly string[],
   *   timedOut?: boolean,
   *   cancelled?: boolean,
   *   durationMs?: number,
   * }} detail
   */
  constructor(message, detail = {}) {
    super(message)
    this.name = 'ProcessError'
    this.code = detail.code ?? 'process/failed'
    this.exitCode = detail.exitCode ?? null
    this.signal = detail.signal ?? null
    this.stdout = detail.stdout ?? ''
    this.stderr = detail.stderr ?? ''
    this.command = detail.command ?? ''
    this.args = detail.args ?? []
    this.timedOut = detail.timedOut === true
    this.cancelled = detail.cancelled === true
    this.durationMs = detail.durationMs ?? 0
  }
}

/** True when the path should be launched through `cmd.exe` on Windows. */
export function isBatchFile(command) {
  return /\.(bat|cmd)$/i.test(String(command ?? ''))
}

/**
 * Quote one argument for a `cmd.exe` command line.
 * @param {string} value
 */
export function quoteWindowsArg(value) {
  const text = String(value ?? '')
  if (text === '') return '""'
  // Inside quotes cmd treats & | < > ^ ( ) as literal; only " needs escaping,
  // and a trailing backslash would otherwise escape the closing quote.
  if (!/[\s"&|<>^()]/.test(text)) return text
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/** Build the `cmd.exe /d /s /c` line for a batch file invocation. */
function batchCommandLine(command, args) {
  const line = [quoteWindowsArg(command), ...args.map(quoteWindowsArg)].join(' ')
  return `"${line}"`
}

/** Cap an accumulated string, keeping the beginning and the end. */
function pushCapped(state, chunk) {
  if (chunk === '') return
  state.total += chunk.length
  if (state.text.length + chunk.length <= state.limit) {
    state.text += chunk
    return
  }
  state.truncated = true
  const head = Math.floor(state.limit * 0.6)
  const tail = state.limit - head
  const combined = state.text + chunk
  if (combined.length <= state.limit) {
    state.text = combined
    return
  }
  state.text = `${combined.slice(0, head)}\n…（输出过长，已省略 ${Math.max(0, combined.length - state.limit)} 字符）…\n${combined.slice(combined.length - tail)}`
}

/**
 * Run one process to completion.
 *
 * @param {string} command Absolute path or PATH-resolvable name.
 * @param {readonly string[]} [args]
 * @param {{
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   input?: string | Buffer,
 *   timeoutMs?: number,
 *   maxOutputChars?: number,
 *   signal?: AbortSignal,
 *   shell?: boolean,
 *   windowsHide?: boolean,
 *   mustSucceed?: boolean,
 *   errorMessage?: string,
 *   onStdout?: (chunk: string) => void,
 *   onStderr?: (chunk: string) => void,
 *   onStdoutBuffer?: (chunk: Buffer) => void,
 *   raw?: boolean,
 *   decodeAs?: 'utf8' | 'gbk',
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   command: string,
 *   args: string[],
 *   code: number | null,
 *   signal: string | null,
 *   stdout: string,
 *   stderr: string,
 *   durationMs: number,
 *   timedOut: boolean,
 *   cancelled: boolean,
 *   truncated: boolean,
 *   pid: number | undefined,
 * }>}
 */
export async function runProcess(command, args = [], options = {}) {
  const argv = (Array.isArray(args) ? args : []).map(value => String(value ?? ''))
  // `timeoutMs: 0` means "no deadline" — used by long-lived streaming calls.
  const timeoutMs = options.timeoutMs === 0
    ? 0
    : Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS
  const limit = Number.isFinite(options.maxOutputChars) && options.maxOutputChars > 0
    ? Math.floor(options.maxOutputChars)
    : DEFAULT_MAX_OUTPUT_CHARS
  const startedAt = Date.now()

  /** @type {import('node:child_process').ChildProcessWithoutNullStreams | undefined} */
  let child
  let timedOut = false
  let cancelled = false
  let spawnError

  // A Windows batch file can never be spawned directly, and it must not be
  // handed to a shell together with an argument array (quotes would be lost).
  const viaCmd = process.platform === 'win32' && isBatchFile(command)
  const spawnCommand = viaCmd ? (process.env.ComSpec || 'cmd.exe') : command
  const spawnArgs = viaCmd
    ? ['/d', '/s', '/c', batchCommandLine(command, argv)]
    : argv
  const useShell = !viaCmd && options.shell === true

  try {
    child = spawn(spawnCommand, spawnArgs, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: options.windowsHide !== false,
      shell: useShell,
      detached: false,
      // Node escapes quotes inside argv for the CRT, but cmd.exe parses its own
      // command line; without verbatim mode every `"` in a batch invocation
      // reaches cmd as `\"` and the script path is "not found".
      windowsVerbatimArguments: viaCmd,
    })
  } catch (error) {
    spawnError = error
  }

  if (spawnError !== undefined) {
    if (options.mustSucceed === true) {
      throw new ProcessError(options.errorMessage ?? `无法启动 ${command}：${spawnError.message}`, {
        code: 'process/spawn',
        command,
        args: argv,
        durationMs: Date.now() - startedAt,
      })
    }
    return {
      ok: false,
      command,
      args: argv,
      code: null,
      signal: null,
      stdout: '',
      stderr: String(spawnError.message ?? spawnError),
      durationMs: Date.now() - startedAt,
      timedOut: false,
      cancelled: false,
      truncated: false,
      pid: undefined,
    }
  }

  const out = { text: '', total: 0, truncated: false, limit }
  const err = { text: '', total: 0, truncated: false, limit }
  // Google's `android` CLI writes its Windows console output in the active code
  // page (936 on a Chinese install), so a UTF-8-only decoder mojibakes every
  // Chinese label in a layout dump. `decodeAs: 'gbk'` is the escape hatch.
  const useGbk = options.decodeAs === 'gbk'
  const gbkDecoder = useGbk ? new TextDecoder('gbk') : undefined
  const outDecoder = new StringDecoder('utf8')
  const errDecoder = new StringDecoder('utf8')
  /** Decode one chunk for a stream. */
  const decodeChunk = (decoder, chunk) => useGbk && gbkDecoder !== undefined
    ? gbkDecoder.decode(chunk, { stream: true })
    : decoder.write(chunk)
  /** Flush a stream's decoder. */
  const flushDecoder = (decoder) => useGbk && gbkDecoder !== undefined ? gbkDecoder.decode() : decoder.end()

  child.stdout.on('data', chunk => {
    const text = decodeChunk(outDecoder, chunk)
    pushCapped(out, text)
    options.onStdout?.(text)
    options.onStdoutBuffer?.(chunk)
  })
  child.stderr.on('data', chunk => {
    const text = decodeChunk(errDecoder, chunk)
    pushCapped(err, text)
    options.onStderr?.(text)
  })

  let timer
  /** @type {(() => void) | undefined} */
  let onAbort
  const finish = () => {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) options.signal?.removeEventListener?.('abort', onAbort)
  }

  const settled = new Promise(resolve => {
    child.once('error', () => resolve())
    child.once('close', (code, signal) => {
      resolve({ code, signal })
    })
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killTree(child.pid)
      }, timeoutMs)
    }
    if (options.signal !== undefined) {
      onAbort = () => {
        cancelled = true
        killTree(child.pid)
      }
      if (options.signal.aborted) {
        cancelled = true
        killTree(child.pid)
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    if (options.input !== undefined) {
      try {
        child.stdin.end(options.input)
      } catch {
        /* the child may have exited already */
      }
    } else {
      try {
        child.stdin.end()
      } catch {
        /* ignore */
      }
    }
  })

  const outcome = /** @type {{ code?: number | null, signal?: string | null }} */ (await settled)
  finish()

  const stdoutRaw = out.text + flushDecoder(outDecoder)
  const stderrRaw = err.text + flushDecoder(errDecoder)
  const stdout = options.raw === true ? stdoutRaw : squashProgress(stdoutRaw)
  const stderr = stripNoise(options.raw === true ? stderrRaw : squashProgress(stderrRaw))
  const durationMs = Date.now() - startedAt
  const code = typeof outcome === 'object' && outcome !== null && 'code' in outcome
    ? /** @type {number | null} */ (outcome.code ?? null)
    : null
  const signal = typeof outcome === 'object' && outcome !== null && 'signal' in outcome
    ? /** @type {string | null} */ (outcome.signal ?? null)
    : null
  const ok = code === 0 && !timedOut && !cancelled

  if (ok || options.mustSucceed !== true) {
    return {
      ok,
      command,
      args: argv,
      code,
      signal,
      stdout,
      stderr,
      durationMs,
      timedOut,
      cancelled,
      truncated: out.truncated || err.truncated,
      pid: child.pid,
    }
  }

  const reason = timedOut
    ? `超时（${timeoutMs}ms）`
    : cancelled
      ? '被取消'
      : `退出码 ${code ?? signal ?? '未知'}`
  const detail = oneLineOrEmpty(stderr) || oneLineOrEmpty(stdout)
  throw new ProcessError(
    options.errorMessage ?? `${command} 执行失败：${reason}${detail === '' ? '' : ` — ${detail}`}`,
    {
      code: timedOut ? 'process/timeout' : cancelled ? 'process/cancelled' : 'process/exit',
      exitCode: code,
      signal,
      stdout,
      stderr,
      command,
      args: argv,
      timedOut,
      cancelled,
      durationMs,
    },
  )
}

/** Drop the JVM's `Picked up JAVA_TOOL_OPTIONS` banner and duplicate blanks. */
export function stripNoise(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter(line => !/^Picked up JAVA_TOOL_OPTIONS:/.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}

/** First non-empty line of a block, clipped. */
export function oneLineOrEmpty(text, limit = 240) {
  const line = String(text ?? '').split(/\r?\n/).map(part => part.trim()).find(part => part !== '')
  if (line === undefined) return ''
  return line.length <= limit ? line : `${line.slice(0, limit)}…`
}

/**
 * Kill a process and every child it started.
 *
 * Windows uses `taskkill /T /F` because `child.kill()` leaves gradle's JVM and
 * git-style helpers behind; POSIX kills the process group when possible.
 * @param {number | undefined} pid
 */
export function killTree(pid) {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        detached: false,
      })
      killer.on('error', () => {})
      killer.unref?.()
      return
    }
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      /* not a group leader */
    }
    process.kill(pid, 'SIGKILL')
  } catch {
    /* the process is already gone */
  }
}

/** True when a pid currently exists. */
export function isProcessAlive(pid) {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {any} */ (error)?.code === 'EPERM'
  }
}

/**
 * Start a long-lived process (an emulator) that must outlive the call.
 *
 * Its stdout/stderr are redirected to `logFile` and the child is detached, so a
 * tool returning immediately does not take the emulator down with it.
 *
 * @param {{
 *   command: string,
 *   args?: readonly string[],
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   logFile: string,
 * }} options
 * @returns {{ pid: number | undefined, logFile: string, error?: string }}
 */
export function startDetached(options) {
  const argv = (options.args ?? []).map(String)
  const useBatch = process.platform === 'win32' && isBatchFile(options.command)
  const spawnCommand = useBatch ? (process.env.ComSpec || 'cmd.exe') : options.command
  const spawnArgs = useBatch
    ? ['/d', '/s', '/c', batchCommandLine(options.command, argv)]
    : argv
  let fd
  try {
    fd = openSync(options.logFile, 'a')
  } catch (error) {
    return { pid: undefined, logFile: options.logFile, error: String(/** @type {any} */ (error)?.message ?? error) }
  }
  try {
    const child = spawn(spawnCommand, spawnArgs, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['ignore', fd, fd],
      detached: true,
      windowsHide: true,
      windowsVerbatimArguments: useBatch,
    })
    const pid = child.pid
    child.unref()
    return { pid, logFile: options.logFile }
  } catch (error) {
    return { pid: undefined, logFile: options.logFile, error: String(/** @type {any} */ (error)?.message ?? error) }
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* ignore */
    }
  }
}

/**
 * Start a long-lived child that talks bytes over stdin/stdout (ffmpeg, for the
 * live screen stream). `runProcess` is the wrong tool here: it buffers output
 * per call and enforces a deadline, while this pipe must stay open for minutes
 * and hand every chunk straight to a parser.
 *
 * @param {{
 *   command: string,
 *   args?: string[],
 *   env?: Record<string, string | undefined>,
 *   onStdout?: (chunk: Buffer) => void,
 *   onStderr?: (text: string) => void,
 *   onExit?: (code: number | null) => void,
 *   readyTimeoutMs?: number,
 * }} options
 * @returns {{ pid?: number, write: (buffer: Buffer) => boolean, end: () => void, kill: () => void, alive: () => boolean }}
 */
export function startPipe(options) {
  const argv = (options.args ?? []).map(String)
  let child
  try {
    child = spawn(options.command, argv, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(options.env ?? {}) },
      windowsHide: true,
    })
  } catch {
    return { write: () => false, end: () => {}, kill: () => {}, alive: () => false }
  }
  let dead = false
  child.stdout?.on('data', chunk => {
    if (dead) return
    try {
      options.onStdout?.(chunk)
    } catch {
      /* a parser bug must not kill the host */
    }
  })
  let stderrText = ''
  child.stderr?.on('data', chunk => {
    stderrText = `${stderrText}${chunk.toString('utf8')}`.slice(-4_000)
    try {
      options.onStderr?.(stderrText)
    } catch {
      /* ignore */
    }
  })
  const finish = code => {
    if (dead) return
    dead = true
    try {
      options.onExit?.(code ?? null)
    } catch {
      /* ignore */
    }
  }
  child.on('error', () => finish(null))
  child.on('exit', code => finish(code))
  child.stdin?.on('error', () => finish(null))
  return {
    pid: child.pid,
    write(buffer) {
      if (dead || !child.stdin?.writable) return false
      try {
        return child.stdin.write(buffer)
      } catch {
        finish(null)
        return false
      }
    },
    end() {
      if (dead) return
      try {
        child.stdin?.end()
      } catch {
        /* ignore */
      }
    },
    kill() {
      if (dead) return
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish(null)
    },
    alive() {
      return !dead
    },
  }
}

/**
 * Locate an executable by absolute candidates and then by name on PATH.
 * @param {readonly string[]} candidates Absolute paths to test first.
 * @param {readonly string[]} [names] Bare names to search on PATH.
 * @returns {string} Absolute path, or an empty string when nothing matched.
 */
export function resolveExecutable(candidates, names = []) {  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      /* keep looking */
    }
  }
  const pathEntries = String(process.env.PATH ?? process.env.Path ?? '').split(process.platform === 'win32' ? ';' : ':')
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const name of names) {
    if (typeof name !== 'string' || name.trim() === '') continue
    for (const entry of pathEntries) {
      const dir = entry.trim().replace(/^"(.*)"$/, '$1')
      if (dir === '') continue
      for (const extension of extensions) {
        const candidate = path.join(dir, `${name}${extension}`)
        try {
          if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
        } catch {
          /* ignore unreadable entries */
        }
      }
    }
  }
  return ''
}
