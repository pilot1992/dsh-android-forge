/**
 * Live screen streaming for the browser control panel.
 *
 * A screenshot per HTTP request is not a control panel: it needs one tap per
 * frame and hundreds of milliseconds of lag. This module keeps **one long-lived
 * adb connection per watched device** and asks the guest to produce PNG frames in
 * a loop:
 *
 *   adb -s <serial> exec-out sh -c 'while true; do screencap -p; sleep 0.06; done'
 *
 * The bytes of consecutive PNGs arrive concatenated, so an incremental splitter
 * turns the stream back into frames (PNG signature → IEND+CRC). On this machine
 * that yields ~6–10 fps at ~100 ms intervals, which is enough to read a screen and
 * tap accurately.
 *
 * Raw frames are not always cheap: a busy 1080p screen encodes to ~2.3 MB, which
 * no browser should hold at several frames per second. When ffmpeg is available
 * and a frame is larger than {@link TRANSCODE_THRESHOLD}, the pump runs the frame
 * through ffmpeg (scale to {@link DEFAULT_MAX_WIDTH}, JPEG q5 → ~45 KB measured).
 * ffmpeg's PNG demuxer only flushes at EOF, so one process per frame is the
 * honest approach; frames that arrive while an encode is running are coalesced
 * to the newest one instead of queueing. Small frames stay lossless PNG.
 *
 * The pump is refcounted by watchers (MJPEG connections) with an idle grace so a
 * page reload does not kill and restart the device-side loop. Frames stay in
 * memory only; nothing is written to disk.
 *
 * @module dsh-android-forge/lib/streamer
 */

import { resolveExecutable, runProcess } from './process.js'
import { isPngBuffer, pngSize, sleep } from './util.js'

/** Largest frame accepted by the splitter (a 4K PNG can be several MB). */
const MAX_FRAME_BYTES = 12 * 1024 * 1024

/** How long a pump stays alive after its last watcher leaves. */
const IDLE_STOP_MS = 20_000

/** Retry delay after a pump's adb stream dies unexpectedly. */
const RETRY_DELAY_MS = 1_500

/** Retries before the pump gives up and reports an error. */
const MAX_RETRIES = 3

/** The device-side loop; `sleep` keeps the guest's CPU use reasonable. */
const LOOP_COMMAND = 'while true; do screencap -p; sleep 0.06; done'

/** Declared default cadence (the device loop is the real limiter). */
const DEFAULT_FPS = 8

/** Default width the transcoder scales down to. */
const DEFAULT_MAX_WIDTH = 720

/** Raw frames above this size are worth scaling/compressing. */
const TRANSCODE_THRESHOLD = 200_000

/** A single frame encode may not take longer than this. */
const TRANSCODE_TIMEOUT_MS = 8_000

/** Give up transcoding after this many failures in a row. */
const TRANSCODE_MAX_FAILURES = 3

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_IEND = Buffer.from('IEND', 'latin1')
const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff])
const JPEG_EOI = Buffer.from([0xff, 0xd9])

/**
 * Incremental PNG splitter.
 *
 * Feed it raw bytes in any sizes; it returns every complete PNG it can see and
 * keeps the partial tail for the next call. A frame that never finds its IEND
 * within {@link MAX_FRAME_BYTES} is dropped so a corrupted stream cannot grow the
 * buffer without bound.
 *
 * @returns {{ push: (chunk: Buffer) => Buffer[], pending: () => number }}
 */
export function createPngSplitter() {
  let buffer = Buffer.alloc(0)
  return {
    push(chunk) {
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) return []
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      /** @type {Buffer[]} */
      const frames = []
      for (;;) {
        const start = buffer.indexOf(PNG_SIGNATURE)
        if (start === -1) {
          // Keep the last 7 bytes: a signature may straddle two chunks.
          buffer = buffer.subarray(Math.max(0, buffer.length - 7))
          break
        }
        if (start > 0) buffer = buffer.subarray(start)
        const end = buffer.indexOf(PNG_IEND)
        if (end === -1) break
        const frameEnd = end + 8 // 'IEND' + 4-byte CRC
        if (frameEnd > buffer.length) break
        const frame = buffer.subarray(0, frameEnd)
        buffer = buffer.subarray(frameEnd)
        if (frame.length > MAX_FRAME_BYTES) continue
        frames.push(Buffer.from(frame))
      }
      if (buffer.length > MAX_FRAME_BYTES) buffer = buffer.subarray(buffer.length - MAX_FRAME_BYTES)
      return frames
    },
    pending() {
      return buffer.length
    },
  }
}

/**
 * Incremental JPEG splitter (SOI … EOI); used by the tests and by any caller that
 * consumes an MJPEG byte stream.
 * @returns {{ push: (chunk: Buffer) => Buffer[], pending: () => number }}
 */
export function createJpegSplitter() {
  let buffer = Buffer.alloc(0)
  return {
    push(chunk) {
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) return []
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      /** @type {Buffer[]} */
      const frames = []
      for (;;) {
        const start = buffer.indexOf(JPEG_SOI)
        if (start === -1) {
          buffer = buffer.subarray(Math.max(0, buffer.length - 2))
          break
        }
        if (start > 0) buffer = buffer.subarray(start)
        const end = buffer.indexOf(JPEG_EOI, 2)
        if (end === -1) break
        const frame = buffer.subarray(0, end + 2)
        buffer = buffer.subarray(end + 2)
        if (frame.length > MAX_FRAME_BYTES) continue
        frames.push(Buffer.from(frame))
      }
      if (buffer.length > MAX_FRAME_BYTES) buffer = buffer.subarray(buffer.length - MAX_FRAME_BYTES)
      return frames
    },
    pending() {
      return buffer.length
    },
  }
}

/**
 * @param {{
 *   adb: any,
 *   settings?: any,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} services
 */
export function createStreamer(services) {
  const { adb } = services
  const settings = services.settings
  const logger = services.logger ?? {}
  /** @type {Map<string, any>} */
  const pumps = new Map()
  /** Resolved once: the live panel degrades to raw PNG when ffmpeg is missing. */
  const ffmpegPath = resolveExecutable([], ['ffmpeg'])

  /** Configured cadence, idle grace, and transcode width. */
  function config() {
    const stream = settings?.get?.()?.stream ?? {}
    return {
      fps: Number.isFinite(stream.fps) ? Math.min(15, Math.max(2, Math.trunc(stream.fps))) : DEFAULT_FPS,
      idleMs: Number.isFinite(stream.idleSeconds)
        ? Math.min(300, Math.max(5, Math.trunc(stream.idleSeconds))) * 1000
        : IDLE_STOP_MS,
      maxWidth: Number.isFinite(stream.maxWidth)
        ? Math.min(2_400, Math.max(240, Math.trunc(stream.maxWidth)))
        : DEFAULT_MAX_WIDTH,
    }
  }

  /** Compute the recent frame rate from the pump's timestamps. */
  function fpsOf(pump) {
    const now = Date.now()
    const recent = pump.timestamps.filter(at => now - at < 2_500)
    const span = recent.length > 1 ? (recent[recent.length - 1] - recent[0]) / 1000 : 0
    return span > 0 ? Math.round((recent.length - 1) / span) : 0
  }

  /** Record one finished frame (raw PNG or transcoded JPEG). */
  function publish(pump, buffer, mediaType) {
    pump.latest = {
      buffer,
      mediaType,
      at: Date.now(),
      width: pump.deviceWidth,
      height: pump.deviceHeight,
    }
    pump.timestamps.push(Date.now())
    if (pump.timestamps.length > 300) pump.timestamps.splice(0, pump.timestamps.length - 300)
    if (pump.retries !== 0) pump.retries = 0
    if (pump.error !== '') pump.error = ''
  }

  /** One PNG frame → JPEG buffer (or undefined when ffmpeg fails). */
  async function transcodeFrame(frame) {
    const { maxWidth } = config()
    const chunks = []
    try {
      const result = await runProcess(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'png_pipe', '-i', 'pipe:0',
        '-vf', `scale=${maxWidth}:-2`,
        '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '5',
        '-an', 'pipe:1',
      ], {
        input: frame,
        timeoutMs: TRANSCODE_TIMEOUT_MS,
        mustSucceed: false,
        maxOutputChars: 64,
        onStdoutBuffer: chunk => chunks.push(chunk),
      })
      if (result.ok !== true) return undefined
      const jpeg = Buffer.concat(chunks)
      if (jpeg.length < 500 || jpeg.indexOf(JPEG_SOI) !== 0) return undefined
      return jpeg
    } catch {
      return undefined
    }
  }

  /**
   * Encode pending frames one at a time; newest wins while busy.
   * @param {any} pump
   */
  async function drainTranscode(pump) {
    if (pump.transcoding === true) return
    pump.transcoding = true
    try {
      while (pump.pendingTranscode !== undefined && pump.stopped !== true) {
        const frame = pump.pendingTranscode
        pump.pendingTranscode = undefined
        const jpeg = await transcodeFrame(frame)
        if (pump.stopped === true) return
        if (jpeg === undefined) {
          pump.transcodeFailures += 1
          publish(pump, frame, 'image/png')
          if (pump.transcodeFailures >= TRANSCODE_MAX_FAILURES) {
            pump.transcodeOff = true
            logger.warn?.('android-forge: screen frame encoding keeps failing; streaming raw PNG frames')
            break
          }
          continue
        }
        pump.transcodeFailures = 0
        publish(pump, jpeg, 'image/jpeg')
      }
    } finally {
      pump.transcoding = false
    }
  }

  /** Handle one raw device frame. */
  function acceptFrame(pump, frame) {
    const size = pngSize(frame)
    if (size !== undefined) {
      pump.deviceWidth = size.width
      pump.deviceHeight = size.height
    }
    const wantTranscode = ffmpegPath !== '' && pump.transcodeOff !== true && frame.length > TRANSCODE_THRESHOLD
    if (!wantTranscode) {
      publish(pump, frame, 'image/png')
      return
    }
    // Keep only the newest frame while an encode runs; stale frames are useless
    // for a control panel and each one costs a process.
    pump.pendingTranscode = frame
    void drainTranscode(pump)
  }

  /** Start the adb stream for one serial. */
  async function launch(serial, pump) {
    // One pump must never have two adb loops: a new watcher and a pending retry
    // can race here, and the orphan would keep screencapping until the device
    // disconnects.
    if (pump.controller !== undefined || pump.stopped) return
    if (adb.available() !== true) {
      pump.error = '没有可用的 adb，无法取画面。'
      return
    }
    const controller = new AbortController()
    pump.controller = controller
    pump.error = ''
    const splitter = createPngSplitter()
    Promise.resolve()
      .then(() => runProcess(adb.executable(), ['-s', serial, 'exec-out', 'sh', '-c', LOOP_COMMAND], {
        timeoutMs: 0,
        maxOutputChars: 1024,
        signal: controller.signal,
        mustSucceed: false,
        onStdoutBuffer: chunk => {
          let frames
          try {
            frames = splitter.push(chunk)
          } catch (error) {
            pump.error = `画面流解析失败：${String(/** @type {any} */ (error)?.message ?? error)}`
            return
          }
          for (const frame of frames) {
            if (isPngBuffer(frame)) acceptFrame(pump, frame)
          }
        },
      }))
      .then(result => {
        if (controller.signal.aborted) return
        pump.error = pump.error || `画面流结束（${result.timedOut ? '超时' : `退出码 ${result.code ?? '未知'}`}）。`
      })
      .catch(error => {
        if (controller.signal.aborted) return
        pump.error = pump.error || `画面流中断：${String(/** @type {any} */ (error)?.message ?? error)}`
      })
      .finally(() => {
        pump.pendingTranscode = undefined
        pump.latest = undefined
        pump.timestamps = []
        if (controller.signal.aborted) {
          pump.controller = undefined
          return
        }
        // Unexpected death: keep the pump record and retry while watched.
        pump.controller = undefined
        if (!pump.stopped && pump.watchers > 0 && pump.retries < MAX_RETRIES) {
          pump.retries += 1
          logger.debug?.(`android-forge: screen stream for ${serial} died, retry ${pump.retries}`)
          void sleep(RETRY_DELAY_MS).then(() => {
            // Another watcher may have started a new pump during the delay.
            if (!pump.stopped && pump.watchers > 0 && pump.controller === undefined) void launch(serial, pump)
          })
        }
      })
  }

  /** Make sure a pump exists for the serial. */
  function ensure(serial) {
    const key = String(serial ?? '')
    if (key === '') return undefined
    let pump = pumps.get(key)
    if (pump !== undefined) return pump
    pump = {
      serial: key,
      watchers: 0,
      timestamps: [],
      latest: undefined,
      deviceWidth: 0,
      deviceHeight: 0,
      pendingTranscode: undefined,
      transcoding: false,
      transcodeFailures: 0,
      transcodeOff: false,
      error: '',
      retries: 0,
      stopped: false,
      startedAt: Date.now(),
      controller: undefined,
      idleTimer: undefined,
    }
    pumps.set(key, pump)
    void launch(key, pump)
    return pump
  }

  /** Cancel an idle-stop timer. */
  function touch(pump) {
    if (pump.idleTimer !== undefined) {
      clearTimeout(pump.idleTimer)
      pump.idleTimer = undefined
    }
  }

  /** Stop a pump and forget it. */
  function teardown(serial) {
    const pump = pumps.get(serial)
    if (pump === undefined) return false
    pump.stopped = true
    pump.pendingTranscode = undefined
    touch(pump)
    try {
      pump.controller?.abort()
    } catch {
      /* ignore */
    }
    pumps.delete(serial)
    return true
  }

  return {
    /** One browser stream connection started watching this device. */
    watch(serial) {
      const pump = ensure(serial)
      if (pump === undefined) return undefined
      pump.watchers += 1
      touch(pump)
      // A pump that gave up retrying gets a fresh chance when someone is watching.
      if (pump.controller === undefined && pump.latest === undefined) {
        pump.retries = 0
        void launch(pump.serial, pump)
      }
      return pump.serial
    },
    /** A browser stream connection closed. */
    unwatch(serial) {
      const pump = pumps.get(String(serial ?? ''))
      if (pump === undefined) return
      pump.watchers = Math.max(0, pump.watchers - 1)
      if (pump.watchers > 0) return
      const { idleMs } = config()
      touch(pump)
      pump.idleTimer = setTimeout(() => {
        pump.idleTimer = undefined
        if (pump.watchers === 0) teardown(pump.serial)
      }, idleMs)
      pump.idleTimer?.unref?.()
    },
    /** Explicitly start a pump even with no viewer yet (optional). */
    start(serial) {
      const pump = ensure(String(serial ?? ''))
      return pump === undefined
        ? { ok: false, message: '需要给出设备 serial。' }
        : { ok: true, serial: pump.serial, message: '画面流已启动。' }
    },
    /** Explicitly stop a pump. */
    stop(serial) {
      const stopped = teardown(String(serial ?? ''))
      return { ok: stopped, message: stopped ? '画面流已停止。' : '这个设备没有在推画面。' }
    },
    /** Latest frame for one serial, if any. */
    frame(serial) {
      return pumps.get(String(serial ?? ''))?.latest
    },
    /** Whether this host can stream at all (adb present). */
    supported() {
      try {
        return adb.available() === true
      } catch {
        return false
      }
    },
    /** Whether large frames are compressed on this host (ffmpeg present). */
    transcoding() {
      return ffmpegPath !== ''
    },
    /** Status used by the page and by `/state`. */
    status(serial) {
      const pump = pumps.get(String(serial ?? ''))
      if (pump === undefined) return { active: false, fps: 0, at: 0, width: 0, height: 0, watchers: 0, error: '', mediaType: '' }
      const now = Date.now()
      const stale = pump.latest !== undefined && now - pump.latest.at > 5_000
      const error = pump.error !== ''
        ? pump.error
        : stale
          ? '画面超过 5 秒没有更新，设备可能卡住了；可以点重试重新连接。'
          : ''
      return {
        active: pump.latest !== undefined && !stale,
        fps: fpsOf(pump),
        at: pump.latest?.at ?? 0,
        width: pump.latest?.width ?? pump.deviceWidth ?? 0,
        height: pump.latest?.height ?? pump.deviceHeight ?? 0,
        watchers: pump.watchers,
        mediaType: pump.latest?.mediaType ?? '',
        error,
      }
    },
    /** Every running pump (state frame convenience). */
    list() {
      return [...pumps.values()].map(pump => ({
        serial: pump.serial,
        watchers: pump.watchers,
        fps: fpsOf(pump),
        at: pump.latest?.at ?? 0,
        width: pump.latest?.width ?? pump.deviceWidth ?? 0,
        height: pump.latest?.height ?? pump.deviceHeight ?? 0,
        mediaType: pump.latest?.mediaType ?? '',
        error: pump.error,
      }))
    },
    /** Plugin unload: stop every device-side loop. */
    dispose() {
      for (const serial of [...pumps.keys()]) teardown(serial)
    },
    /** Test seam: current pump count. */
    __count() {
      return pumps.size
    },
  }
}
