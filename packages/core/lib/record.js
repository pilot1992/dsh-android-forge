/**
 * Screen recording for the workshop.
 *
 * `screenrecord` runs on the device, writes an MP4 under /sdcard, and the file
 * is pulled back into the session's shots directory. The device-side file is
 * always removed, including on failure, so a cancelled recording cannot fill
 * the emulator's storage.
 *
 * @module dsh-android-forge/lib/record
 */

import { mkdir, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { oneLine } from './util.js'

/** Android's `screenrecord` accepts 3 minutes at most. */
export const MAX_RECORD_SECONDS = 180

/** Bit rates offered in the UI; screenrecord accepts 1–100 Mbps. */
export const BIT_RATES = Object.freeze([2_000_000, 4_000_000, 8_000_000, 16_000_000])

/** Default: keep recordings small enough to move quickly over adb. */
const DEFAULT_BIT_RATE = 8_000_000

/**
 * Build the argv for the device-side call.
 * @param {{ remotePath: string, seconds: number, bitRate: number, size?: string }} options
 */
export function buildScreenrecordArgs(options) {
  const args = ['screenrecord', '--time-limit', String(options.seconds), '--bit-rate', String(options.bitRate)]
  if (typeof options.size === 'string' && options.size !== '') args.push('--size', options.size)
  args.push(options.remotePath)
  return args
}

/** Remote path must be a plain file name under /sdcard. */
export function remotePathFor(name) {
  const safe = String(name ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return `/sdcard/${safe === '' ? 'forge-record.mp4' : safe}`
}

/**
 * @param {{
 *   adb: any,
 *   settings?: any,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   saveDir?: string,
 * }} services
 */
export function createRecorder(services) {
  const { adb } = services
  const logger = services.logger ?? {}
  /** Resolve the output directory once; callers may override. */
  function outputDir() {
    if (typeof services.saveDir === 'string' && services.saveDir !== '') return services.saveDir
    const configured = services.settings?.get?.().screenshots?.dir ?? ''
    if (configured !== '') return configured
    // The HTTP route has no session cwd; keep recordings where the settings
    // file lives so the user can find them (tools pass an explicit directory).
    const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
    return path.join(home, 'android-forge', 'shots')
  }

  /**
   * Record the device screen and pull the MP4 back.
   * @param {{ serial: string, seconds?: number, bitRate?: number, name?: string, saveDir?: string, signal?: AbortSignal }} input
   */
  async function record(input = {}) {
    const serial = String(input.serial ?? '').trim()
    if (serial === '') return { ok: false, message: '需要指定设备 serial。' }
    const seconds = Math.min(MAX_RECORD_SECONDS, Math.max(3, Math.trunc(Number(input.seconds) || 10)))
    const bitRate = BIT_RATES.includes(Number(input.bitRate)) ? Number(input.bitRate) : DEFAULT_BIT_RATE
    const remote = remotePathFor(input.name ?? `forge-record-${Date.now()}.mp4`)
    const saveDir = typeof input.saveDir === 'string' && input.saveDir !== '' ? input.saveDir : outputDir()
    const local = path.join(saveDir, path.basename(remote))
    await mkdir(saveDir, { recursive: true })

    // A previous run may have left the same name behind.
    await adb.shell(serial, ['rm', '-f', remote], { timeoutMs: 10_000 }).catch(() => undefined)
    const started = Date.now()
    // `screenrecord` blocks for the whole duration; the time limit is enforced
    // by the device, so the timeout only needs headroom for startup.
    const result = await adb.shell(serial, buildScreenrecordArgs({ remotePath: remote, seconds, bitRate }), {
      timeoutMs: (seconds + 20) * 1_000,
      signal: input.signal,
    })
    let pulled = { ok: false, message: '' }
    try {
      if (result.ok !== true) {
        const text = oneLine(`${result.stderr}\n${result.stdout}`, 300)
        return { ok: false, message: `设备录制失败：${text === '' ? `退出码 ${result.code ?? '未知'}` : text}` }
      }
      pulled = await adb.run(['pull', remote, local], { serial, timeoutMs: 120_000 })
      if (pulled.ok !== true) {
        return { ok: false, message: `录制完成但拉回失败：${oneLine(pulled.stderr || pulled.stdout, 300) || `退出码 ${pulled.code ?? '未知'}`}` }
      }
      const info = await stat(local).catch(() => undefined)
      if (info === undefined || info.size === 0) return { ok: false, message: '拉回的录像文件是空的。' }
      logger.debug?.(`android-forge: recorded ${seconds}s from ${serial} → ${local}`)
      return {
        ok: true,
        path: local,
        bytes: info.size,
        seconds,
        bitRate,
        durationMs: Date.now() - started,
        message: `已录制 ${seconds} 秒：${local}`,
      }
    } finally {
      // Always clean the device copy: an emulator's /sdcard is small.
      await adb.shell(serial, ['rm', '-f', remote], { timeoutMs: 10_000 }).catch(() => undefined)
    }
  }

  /** Remove a local recording (used by the route when a download is abandoned). */
  async function removeLocal(filePath) {
    await unlink(filePath).catch(() => undefined)
  }

  return { record, removeLocal, outputDir }
}
