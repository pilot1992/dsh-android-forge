/**
 * Public extension API for the Android workshop.
 *
 * Third-party plugins can add an emulator family without editing the core:
 * install `dsh-android-forge` first, register a component factory here, and
 * the core discovers it on every device scan. Official optional components
 * (`dsh-android-forge-mumu`, `-external`, `-toolchain`, `-avd`, `-build`) use
 * the same runtime services through this entry point.
 *
 * @module dsh-android-forge/extension
 */

export {
  registerExternalComponent,
  componentRegistrations,
  onExternalComponentChange,
} from './lib/components/registry.js'

export {
  onHostReady,
  getHostServices,
  getComponentService,
  setComponentService,
  clearComponentService,
  getToolchainService,
  setToolchainService,
  clearToolchainService,
} from './lib/components/runtime.js'

/** Increment when the extension contract changes incompatibly. */
export const EXTENSION_API_VERSION = 1

/**
 * Describe an external emulator family. The factory receives the core's
 * `{ runProcess, adb, settings, logger, locate, isFileLike, invalidate }`
 * services and returns a component:
 *
 * - `records(found, processes)` -> `Promise<Array<record>>`
 * - `readState(record)` -> `Promise<{ running, state, pid }>`
 * - optional `start(record)` / `stop(record)` when `canStart` is true
 * - `kind`, `family`, `control`, `autoConnect`, `canStart`
 *
 * @param {string} kind stable family id, e.g. `my-emulator`
 * @param {object} family label/process names/roots/adb port rules
 * @param {(deps: object) => object} factory component factory
 */
export function defineExternalComponent(kind, family, factory) {
  return { kind, family, factory }
}
