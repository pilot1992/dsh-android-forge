/**
 * JDK/Gradle toolchain for the Android workshop.
 *
 * Install `dsh-android-forge` first. The core publishes host services and keeps
 * an async proxy for `android_toolchain`; this package builds the real service
 * once the host is ready.
 *
 * @module dsh-android-forge-toolchain
 */

import { clearToolchainService, onHostReady, setToolchainService } from 'dsh-android-forge/extension'
import { createToolchain } from './toolchain.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-android-forge-toolchain'

/** Build the toolchain service once the core publishes its services. */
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
