/**
 * Live touch injection over one persistent `adb shell` per device.
 *
 * `input motionevent` is a Java command with ~20 ms of startup cost, so one
 * `adb shell` round trip per move feels like a slideshow. Keeping a shell open
 * and writing one command per line removes adb/process startup from every
 * event: on a MuMu instance a DOWN+MOVE+UP sequence costs ~23 ms per command
 * instead of ~80 ms per round trip. The browser streams the pointer while the
 * finger is down (coalescing to the newest point), so the device follows the
 * mouse instead of replaying the path after the release.
 *
 * This is deliberately a single-pointer channel: Android's `input` command has
 * no multi-touch. The public API hides the pipe so a future backend (scrcpy's
 * control socket, which injects real MotionEvents) can replace the transport.
 *
 * @module dsh-android-forge/lib/touch
 */

import { spawn } from 'node:child_process'

/** Close an idle channel after this long; a new touch starts a fresh one.
 * Long enough for an agent to call begin → move* → end as separate tool calls
 * without the shell disappearing between them. */
const IDLE_CLOSE_MS = 30_000

/** After UP, keep the shell alive long enough for the command to reach the device. */
const END_CLOSE_MS = 700

/** Stale commands are dropped rather than queued forever. */
const MAX_MOVES_PER_BATCH = 8

/** One touch channel per serial. */
export function createTouchChannel(options) {
  const logger = options?.logger ?? {}
  const spawnProcess = typeof options?.spawnProcess === 'function' ? options.spawnProcess : spawn
  const scrcpy = options?.scrcpy
  /** Which transport each serial's current gesture uses. */
  const backends = new Map()
  /** @type {Map<string, any>} */
  const sessions = new Map()

  function executable() {
    try {
      return String(options?.adbPath?.() ?? '')
    } catch {
      return ''
    }
  }

  function clearIdle(session) {
    if (session.idle !== null) {
      clearTimeout(session.idle)
      session.idle = null
    }
  }

  function close(session, release = false) {
    if (session.closed === true) return
    session.closed = true
    clearIdle(session)
    if (sessions.get(session.serial) === session) sessions.delete(session.serial)
    // An idle/plugin-unload close can happen while a finger is still down.
    // Send the UP before ending the pipe, otherwise Android keeps a pressed
    // pointer and the next DOWN may be dropped.
    if (release === true && session.down === true && session.last !== null) {
      try {
        session.child.stdin.write(`input motionevent UP ${session.last.x} ${session.last.y}\n`)
      } catch {
        /* already gone */
      }
      session.down = false
    }
    try {
      session.child.stdin.end()
    } catch {
      /* already gone */
    }
    if (release === true) {
      // Give the UP a moment to reach adb before killing the shell.
      const timer = setTimeout(() => {
        try { session.child.kill() } catch { /* already gone */ }
      }, 150)
      timer.unref?.()
    } else {
      try {
        session.child.kill()
      } catch {
        /* already gone */
      }
    }
  }

  function scheduleIdle(session, delay) {
    clearIdle(session)
    session.idle = setTimeout(() => { close(session, true) }, delay)
    session.idle.unref?.()
  }

  /** Open a shell and write the DOWN that starts the session. */
  function startChannel(serial) {
    const exe = executable()
    if (exe === '') return undefined
    let child
    try {
      child = spawnProcess(exe, ['-s', serial, 'shell'], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      })
    } catch (error) {
      logger.warn?.(`touch: 启动 adb shell 失败: ${error?.message ?? error}`)
      return undefined
    }
    const session = {
      serial,
      child,
      closed: false,
      idle: null,
      stderr: '',
      last: null,
      down: false,
    }
    child.on('error', error => {
      logger.warn?.(`touch: adb shell 错误: ${error?.message ?? error}`)
      close(session)
    })
    child.on('exit', () => { close(session) })
    child.stdin.on('error', () => { close(session) })
    child.stderr?.on('data', chunk => {
      session.stderr = `${session.stderr}${chunk.toString('utf8')}`.slice(-2_000)
    })
    if (child.pid === undefined) {
      close(session)
      return undefined
    }
    sessions.set(serial, session)
    return session
  }

  function write(session, command) {
    if (session === undefined || session.closed === true) return false
    try {
      session.child.stdin.write(`${command}\n`)
      return true
    } catch {
      close(session)
      return false
    }
  }

  function pointOf(input) {
    const x = Math.round(Number(input?.x))
    const y = Math.round(Number(input?.y))
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
    return { x, y }
  }

  /** Begin a gesture and press down at `point`. */
  async function begin(serial, point, dimensions, pointerId) {
    const start = pointOf(point)
    if (start === undefined) return false
    // scrcpy is the better transport once warm: real MotionEvents and
    // multi-touch. The first gesture uses adb while it boots in background.
    if (scrcpy !== undefined && scrcpy.active?.(serial) === true) {
      const ok = await scrcpy.touch(serial, 'begin', start, dimensions, pointerId).catch(() => false)
      if (ok) { backends.set(serial, 'scrcpy'); return true }
    }
    if (scrcpy !== undefined) scrcpy.warm?.(serial, dimensions)
    // Reuse an open adb shell: a quick double tap must not kill the first UP,
    // and the next DOWN is already ordered behind it on the same pipe.
    let session = sessions.get(serial)
    if (session !== undefined) {
      clearIdle(session)
      if (session.down === true && session.last !== null) {
        write(session, `input motionevent UP ${session.last.x} ${session.last.y}`)
      }
    } else {
      session = startChannel(serial)
    }
    if (session === undefined) return false
    session.last = start
    session.down = true
    if (!write(session, `input motionevent DOWN ${start.x} ${start.y}`)) return false
    backends.set(serial, 'adb')
    scheduleIdle(session, IDLE_CLOSE_MS)
    return true
  }

  /** Stream one or more MOVE points; only the newest few matter. */
  async function move(serial, points, dimensions, pointerId) {
    if (backends.get(serial) === 'scrcpy') {
      const point = Array.isArray(points) ? points[points.length - 1] : points
      return await scrcpy.touch(serial, 'move', pointOf(point) ?? { x: 0, y: 0 }, dimensions, pointerId).catch(() => false)
    }
    const session = sessions.get(serial)
    if (session === undefined) return false
    const list = (Array.isArray(points) ? points : [points])
      .map(pointOf)
      .filter(point => point !== undefined)
      .slice(-MAX_MOVES_PER_BATCH)
    if (list.length === 0) return false
    let written = false
    for (const point of list) {
      written = write(session, `input motionevent MOVE ${point.x} ${point.y}`) || written
      session.last = point
    }
    scheduleIdle(session, IDLE_CLOSE_MS)
    return written
  }

  /** Release at `point` (or the last known point). */
  async function end(serial, point, dimensions, pointerId) {
    if (backends.get(serial) === 'scrcpy') {
      backends.delete(serial)
      return await scrcpy.touch(serial, 'end', pointOf(point) ?? { x: 0, y: 0 }, dimensions, pointerId).catch(() => false)
    }
    const session = sessions.get(serial)
    if (session === undefined) return false
    const last = pointOf(point) ?? session.last ?? { x: 0, y: 0 }
    const written = write(session, `input motionevent UP ${last.x} ${last.y}`)
    session.down = false
    session.last = last
    scheduleIdle(session, END_CLOSE_MS)
    return written
  }

  /** Abort a gesture: release where the finger was last seen. */
  async function cancel(serial, dimensions, pointerId) {
    if (backends.get(serial) === 'scrcpy') {
      backends.delete(serial)
      const ok = await scrcpy.touch(serial, 'cancel', sessionLastPoint(serial), dimensions, pointerId).catch(() => false)
      // scrcpy's PointersState does not clear on ACTION_CANCEL; an explicit UP
      // for the same pointer id is what actually releases it.
      await scrcpy.touch(serial, 'end', sessionLastPoint(serial), dimensions, pointerId).catch(() => false)
      return ok
    }
    const session = sessions.get(serial)
    if (session === undefined) return false
    const last = session.last ?? { x: 0, y: 0 }
    const written = write(session, `input motionevent UP ${last.x} ${last.y}`)
    session.down = false
    scheduleIdle(session, END_CLOSE_MS)
    return written
  }

  /** Last point for the scrcpy cancel/up pair; the bridge does not keep one. */
  function sessionLastPoint(serial) {
    const session = sessions.get(serial)
    return session?.last ?? { x: 0, y: 0 }
  }

  /** Mouse-wheel scroll through scrcpy when it is running. */
  async function scroll(serial, direction, amount, center, dimensions) {
    if (scrcpy === undefined || scrcpy.active?.(serial) !== true) return false
    const units = Math.max(1, Math.round((Number(amount) || 0.1) * 8))
    // direction is where the CONTENT moves. On Android AXIS_VSCROLL/AXIS_HSCROLL
    // positive values move the content down/right (the wheel notch direction),
    // verified against a real Settings list: +1 reveals the next row at the top.
    const h = direction === 'right' ? units : direction === 'left' ? -units : 0
    const v = direction === 'down' ? units : direction === 'up' ? -units : 0
    return await scrcpy.scroll(serial, {
      x: center?.x ?? 0,
      y: center?.y ?? 0,
      h,
      v,
    }, dimensions).catch(() => false)
  }

  /** Two-finger pinch through scrcpy; adb has no multi-touch. Warms first. */
  async function pinch(serial, center, scale, dimensions, durationMs) {
    if (scrcpy === undefined) return false
    if (scrcpy.active?.(serial) !== true) {
      scrcpy.warm?.(serial, dimensions)
      // Starting the server/pushing the jar takes a few seconds; wait for it
      // instead of failing the first agent request after a cold start.
      for (let attempt = 0; attempt < 80 && scrcpy.active?.(serial) !== true; attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 250) })
      }
    }
    if (scrcpy.active?.(serial) !== true) return false
    return await scrcpy.pinch(serial, {
      x: center?.x ?? 0,
      y: center?.y ?? 0,
      scale,
      durationMs,
    }, dimensions).catch(() => false)
  }

  /** Warm the scrcpy backend before the first gesture (viewer open). */
  function warm(serial, dimensions) {
    scrcpy?.warm?.(serial, dimensions)
  }

  /** Close one channel now. */
  function stop(serial) {
    backends.delete(serial)
    const session = sessions.get(serial)
    if (session !== undefined) close(session, true)
  }

  /** True when a channel is open (used by diagnostics and tests). */
  function active(serial) {
    return sessions.has(serial)
  }

  function dispose() {
    for (const session of [...sessions.values()]) close(session, true)
    sessions.clear()
    backends.clear()
    scrcpy?.dispose?.()
  }

  return { begin, move, end, cancel, scroll, pinch, warm, stop, active, dispose }
}

