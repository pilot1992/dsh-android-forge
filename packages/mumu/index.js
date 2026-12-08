/**
 * MuMu emulator support for the Android workshop.
 *
 * Install `dsh-android-forge` first, then install this package as a local
 * bundle. It registers MuMu's detection/lifecycle factory with the core; the
 * core owns adb, settings and the device list.
 *
 * @module dsh-android-forge-mumu
 */

import { registerExternalComponent } from 'dsh-android-forge/extension'
import { MUMU_FAMILY, createMuMuComponent } from './mumu.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-android-forge-mumu'

/** Register the MuMu component with the running core. */
export function apply(ctx) {
  ctx.effect(
    () => registerExternalComponent({
      kind: 'mumu',
      family: MUMU_FAMILY,
      factory: createMuMuComponent,
    }),
    'android-forge-mumu: component registration',
  )
}
