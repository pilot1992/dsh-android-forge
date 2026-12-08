/**
 * The JDK/Gradle toolchain component.
 *
 * Owns `createToolchain` (detection, one-click JDK/Gradle install, switching
 * Java Home) but stays out of the main workshop component: the main component
 * exposes only a small proxy in actions, so this component can be removed
 * without taking adb/devices/builds down with it.
 *
 * @module dsh-android-forge/lib/components/toolchain-plugin
 */

import { createToolchain } from '../toolchain.js'
import { clearToolchainService, onHostReady, setToolchainService } from './runtime.js'

/** Stable Cordis plugin name. */
export const name = 'android-forge-toolchain'

/** Build the toolchain service once the main component publishes its services. */
export function apply(ctx) {
  ctx.effect(() => {
    let service
    const off = onHostReady(host => {
      service = createToolchain(host)
      setToolchainService(service)
    })
    return () => {
      off()
      if (service !== undefined) {
        clearToolchainService(service)
        service = undefined
      }
    }
  }, 'android-forge-toolchain: service registration')
}
