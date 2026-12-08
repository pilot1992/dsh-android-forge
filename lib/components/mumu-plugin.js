/**
 * The MuMu support component of the Android workshop bundle.
 *
 * This is a *sibling loader entry* of the main `android-forge` component, not a
 * second plugin package: the same bundle installs both rows, and this one only
 * registers MuMu's factory with the main component's `androidForge` service.
 * The shared adb/settings/logger wiring stays in the main component, so MuMu
 * code owns its own detection/lifecycle without duplicating host plumbing.
 *
 * The plugin detail page lists it as `android-forge-mumu`.
 *
 * @module dsh-android-forge/lib/components/mumu-plugin
 */

import { MUMU_FAMILY, createMuMuComponent } from './mumu.js'
import { registerExternalComponent } from './registry.js'

/** Stable Cordis plugin name. */
export const name = 'android-forge-mumu'

/**
 * Register the MuMu component in the bundle-wide registry. This entry is loaded
 * next to the main component and does not need the main component to be active
 * first: the registry is a shared module instance, and detection reads it on
 * every pass.
 * @param {any} ctx - the Cordis plugin context.
 */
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
