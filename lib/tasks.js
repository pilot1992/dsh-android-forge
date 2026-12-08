/**
 * A small registry for long-running work.
 *
 * Installing an SDK package, booting an AVD, and running a Gradle build all take
 * minutes, which is longer than a tool call should block. Every such operation
 * becomes a task here: the tool can wait for it or hand back its id, the browser
 * page can show its progress, and a later tool call can poll or cancel it.
 *
 * Tasks are in-memory on purpose — they describe work happening right now, and
 * a Host restart means the child process is gone too. `android_emulator` keeps
 * its own durable record for emulators that outlive the plugin.
 *
 * @module dsh-android-forge/lib/tasks
 */

import { cleanJson, formatDuration, shortId } from './util.js'

/** How many finished tasks are kept for inspection. */
const DEFAULT_MAX_TASKS = 40

/** How many log lines one task keeps. */
const DEFAULT_MAX_LOG_LINES = 500

/**
 * Create the task registry.
 *
 * @param {{
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   maxTasks?: number,
 *   maxLogLines?: number,
 * }} [options]
 */
export function createTasks(options = {}) {
  const logger = options.logger ?? {}
  const maxTasks = Number.isFinite(options.maxTasks) ? Math.max(4, Math.floor(options.maxTasks)) : DEFAULT_MAX_TASKS
  const maxLogLines = Number.isFinite(options.maxLogLines) ? Math.max(20, Math.floor(options.maxLogLines)) : DEFAULT_MAX_LOG_LINES
  /** @type {Map<string, any>} */
  const tasks = new Map()
  /** @type {Set<(task: any) => void>} */
  const listeners = new Set()

  /** Notify subscribers with a plain view of one task. */
  function emit(task) {
    const view = toView(task, { logLimit: 40 })
    for (const listener of listeners) {
      try {
        listener(view)
      } catch (error) {
        logger.warn?.(`android-forge: task listener failed: ${String(error)}`)
      }
    }
  }

  /** Drop the oldest finished tasks beyond the cap. */
  function prune() {
    if (tasks.size <= maxTasks) return
    const finished = [...tasks.values()]
      .filter(task => task.status !== 'running')
      .sort((left, right) => left.endedAt - right.endedAt)
    while (tasks.size > maxTasks && finished.length > 0) {
      const victim = finished.shift()
      tasks.delete(victim.id)
    }
  }

  /** Settle every waiter of a finished task. */
  function settle(task) {
    const waiters = task.waiters.splice(0)
    for (const waiter of waiters) waiter(task)
  }

  /** Plain JSON view of a task. */
  function toView(task, viewOptions = {}) {
    if (task === undefined) return undefined
    const logLimit = Number.isFinite(viewOptions.logLimit) ? viewOptions.logLimit : maxLogLines
    const logs = logLimit >= task.logs.length ? task.logs : task.logs.slice(task.logs.length - logLimit)
    return cleanJson({
      id: task.id,
      kind: task.kind,
      title: task.title,
      status: task.status,
      percent: task.percent,
      message: task.message,
      error: task.error,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      durationMs: (task.endedAt ?? Date.now()) - task.startedAt,
      running: task.status === 'running',
      logs,
      ...(task.result === undefined ? {} : { result: task.result }),
      ...(viewOptions.detail === true
        ? {
            pid: task.pid ?? 0,
            cancelled: task.status === 'cancelled',
          }
        : {}),
    })
  }

  /**
   * Start a task.
   *
   * `run` receives a controller with `signal`, `log`, `progress`, and `setPid`.
   * It may return a value, which becomes the task's `result`. Throwing marks the
   * task failed with the thrown message.
   *
   * @param {{
   *   kind: string,
   *   title: string,
   *   run: (control: {
   *     signal: AbortSignal,
   *     log: (line: string) => void,
   *     progress: (percent: number, message?: string) => void,
   *     setPid: (pid: number) => void,
   *   }) => Promise<unknown>,
   * }} input
   */
  function start(input) {
    const controller = new AbortController()
    const task = {
      id: shortId(input.kind.slice(0, 8) || 'task'),
      kind: String(input.kind ?? 'task'),
      title: String(input.title ?? ''),
      status: 'running',
      percent: null,
      message: '',
      error: '',
      startedAt: Date.now(),
      endedAt: null,
      result: undefined,
      logs: [],
      pid: 0,
      controller,
      waiters: [],
    }
    tasks.set(task.id, task)
    prune()
    emit(task)

    const control = {
      signal: controller.signal,
      log(line) {
        const text = String(line ?? '')
        if (text === '') return
        for (const part of text.split(/\r?\n/)) {
          const trimmed = part.trimEnd()
          if (trimmed === '') continue
          task.logs.push(trimmed)
        }
        if (task.logs.length > maxLogLines) task.logs.splice(0, task.logs.length - maxLogLines)
        emit(task)
      },
      progress(percent, message) {
        const value = Number(percent)
        if (Number.isFinite(value)) task.percent = Math.max(0, Math.min(100, value))
        if (typeof message === 'string' && message !== '') task.message = message
        emit(task)
      },
      setPid(pid) {
        if (Number.isFinite(pid) && pid > 0) task.pid = pid
      },
    }

    Promise.resolve()
      .then(() => input.run(control))
      .then(
        result => {
          task.result = result === undefined ? undefined : cleanJson(result)
          if (task.status === 'running') task.status = 'succeeded'
          task.endMessage = formatDuration((task.endedAt ?? Date.now()) - task.startedAt)
        },
        error => {
          if (task.status === 'running') {
            task.status = controller.signal.aborted ? 'cancelled' : 'failed'
          }
          task.error = String(/** @type {any} */ (error)?.message ?? error)
          if (task.status === 'failed') control.log(task.error)
        },
      )
      .finally(() => {
        task.endedAt = Date.now()
        task.percent = task.status === 'succeeded' ? 100 : task.percent
        emit(task)
        settle(task)
        logger.debug?.(`android-forge: task ${task.id} (${task.kind}) ${task.status} in ${task.endedAt - task.startedAt}ms`)
      })

    return toView(task)
  }

  /** One task view, or undefined. */
  function get(id, viewOptions = {}) {
    return toView(tasks.get(String(id ?? '')), viewOptions)
  }

  /** Newest-first list of task views. */
  function list(listOptions = {}) {
    const limit = Number.isFinite(listOptions.limit) ? Math.max(1, Math.floor(listOptions.limit)) : 20
    return [...tasks.values()]
      .filter(task => (listOptions.kind === undefined || task.kind === listOptions.kind))
      .filter(task => (listOptions.status === undefined || task.status === listOptions.status))
      .sort((left, right) => right.startedAt - left.startedAt)
      .slice(0, limit)
      .map(task => toView(task, { logLimit: listOptions.logLimit ?? 3 }))
  }

  /** Request cancellation; returns false when the task already finished. */
  function cancel(id) {
    const task = tasks.get(String(id ?? ''))
    if (task === undefined || task.status !== 'running') return false
    task.status = 'cancelled'
    task.message = task.message || '正在取消…'
    try {
      task.controller.abort()
    } catch {
      /* ignore */
    }
    emit(task)
    return true
  }

  /**
   * Wait for a task to finish.
   * @param {string} id
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [waitOptions]
   */
  async function wait(id, waitOptions = {}) {
    const task = tasks.get(String(id ?? ''))
    if (task === undefined) return undefined
    if (task.status !== 'running') return toView(task, { logLimit: waitOptions.logLimit })
    const timeoutMs = Number.isFinite(waitOptions.timeoutMs) ? waitOptions.timeoutMs : 30_000
    return await new Promise(resolve => {
      let timer
      let onAbort
      const done = value => {
        if (timer !== undefined) clearTimeout(timer)
        waitOptions.signal?.removeEventListener?.('abort', onAbort)
        const index = task.waiters.indexOf(handler)
        if (index >= 0) task.waiters.splice(index, 1)
        resolve(value)
      }
      const handler = () => done(toView(task, { logLimit: waitOptions.logLimit }))
      task.waiters.push(handler)
      timer = setTimeout(() => done({ ...toView(task, { logLimit: waitOptions.logLimit }), timedOut: true }), Math.max(1, timeoutMs))
      onAbort = () => done({ ...toView(task, { logLimit: waitOptions.logLimit }), cancelledWaiter: true })
      waitOptions.signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  /** Abort everything (plugin unload). */
  function dispose() {
    for (const task of tasks.values()) {
      if (task.status === 'running') {
        task.status = 'cancelled'
        task.endedAt = Date.now()
        try {
          task.controller.abort()
        } catch {
          /* ignore */
        }
        settle(task)
      }
    }
    listeners.clear()
  }

  /** Observe task state changes (browser page). */
  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return { start, get, list, cancel, wait, dispose, subscribe, toView }
}
