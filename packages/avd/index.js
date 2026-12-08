/**
 * Google AVD and emulator lifecycle for the Android workshop.
 *
 * Install `dsh-android-forge` first. This package owns AVD definitions,
 * emulator processes and snapshots; the core keeps only async proxies and
 * degrades to a readable "package not loaded" error when this plugin is absent.
 *
 * @module dsh-android-forge-avd
 */

import { clearComponentService, onHostReady, setComponentService } from 'dsh-android-forge/extension'
import { createAvdManager } from './avd.js'
import { createEmulator } from './emulator.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-android-forge-avd'

/** Console reports `emulator-5554`; only those answer `adb emu avd name`. */
const CONSOLE_SERIAL = /^emulator-\d+$/

/** Google AVDs expose this model; third-party emulators borrow emulator-* too. */
function looksLikeGoogleAvd(row) {
  return /sdk_gphone|emu64|ranchu/i.test(`${row?.model ?? ''} ${row?.device ?? ''} ${row?.product ?? ''}`)
}

/**
 * Is this AVD running?
 *
 * Destructive operations (delete/wipe) call this as their only guard, so the
 * failure direction matters: when the emulator state or adb list cannot be
 * read, answer "possibly running" instead of "stopped". A false positive just
 * asks the user to stop it first; a false negative deletes a live AVD.
 */
async function isAvdRunning(emulator, adb, name) {
  const wanted = String(name).toLowerCase()
  let state
  try {
    state = await emulator.state()
  } catch {
    return true
  }
  if ((state?.emulators ?? []).some(entry => String(entry.avd).toLowerCase() === wanted)) return true
  let listed
  try {
    listed = await adb.devices()
  } catch {
    return true
  }
  if (listed?.ok !== true) return true
  for (const row of listed.rows ?? []) {
    if (!CONSOLE_SERIAL.test(String(row.serial))) continue
    // A booting emulator is `offline` for a while; its model may not be known
    // yet, but the AVD behind it is definitely not safe to delete.
    if (row.state !== 'device') return true
    if (!looksLikeGoogleAvd(row)) continue
    let result
    try {
      result = await adb.run(['-s', row.serial, 'emu', 'avd', 'name'], { timeoutMs: 8_000, mustSucceed: false })
    } catch {
      return true
    }
    const first = String(result.stdout ?? '').split(/\r?\n/).map(line => line.trim()).find(line => line !== '')
    if (first !== undefined && first !== '' && first.toLowerCase() === wanted) return true
  }
  return false
}

/** Build AVD/emulator services once the core publishes its services. */
export function apply(ctx) {
  ctx.effect(() => {
    let avd
    let emulator
    const off = onHostReady(host => {
      const builtEmulator = createEmulator({
        env: host.env,
        settings: host.settings,
        adb: host.adb,
        tasks: host.tasks,
        logger: host.logger,
      })
      const builtAvd = createAvdManager({
        env: host.env,
        settings: host.settings,
        tasks: host.tasks,
        logger: host.logger,
        // Capture the created emulator by value: the cleanup path must never
        // turn the guard into a TypeError, which would read as "not running".
        isRunning: name => isAvdRunning(builtEmulator, host.adb, name),
      })
      setComponentService('avd', builtAvd)
      setComponentService('emulator', builtEmulator)
      avd = builtAvd
      emulator = builtEmulator
    })
    return () => {
      off()
      clearComponentService('avd', avd)
      clearComponentService('emulator', emulator)
      avd = undefined
      emulator = undefined
    }
  }, 'android-forge-avd: service registration')
}
