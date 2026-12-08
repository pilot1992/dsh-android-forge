/**
 * Detection-only support for LDPlayer, BlueStacks, Nox, Genymotion and WSA.
 *
 * Install `dsh-android-forge` first, then install this package as a local
 * bundle. It registers connect-only families; the core owns adb and the device
 * list. MuMu has its own package because its manager CLI is documented.
 *
 * @module dsh-android-forge-external
 */

import { registerExternalComponent } from 'dsh-android-forge/extension'
import { GENERIC_FAMILIES, createGenericExternalComponent } from './external-emulators.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-android-forge-external'

/** Register the detection-only families. */
export function apply(ctx) {
  ctx.effect(() => {
    const removers = Object.keys(GENERIC_FAMILIES).map(kind => registerExternalComponent({
      kind,
      family: GENERIC_FAMILIES[kind],
      factory: deps => createGenericExternalComponent(kind, deps),
    }))
    return () => { for (const remove of removers) remove() }
  }, 'android-forge-external: component registration')
}
