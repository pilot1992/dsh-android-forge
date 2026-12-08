/**
 * The detection-only third-party emulator component.
 *
 * Registers every family in `GENERIC_FAMILIES` (LDPlayer, BlueStacks, Nox,
 * Genymotion, WSA) with the shared registry. They are connect-only by design;
 * MuMu's lifecycle lives in the separate `android-forge-mumu` component.
 *
 * @module dsh-android-forge/lib/components/external-plugin
 */

import { GENERIC_FAMILIES, createGenericExternalComponent } from './external-emulators.js'
import { registerExternalComponent } from './registry.js'

/** Stable Cordis plugin name. */
export const name = 'android-forge-external'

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
