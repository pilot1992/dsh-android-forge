/**
 * Gradle, quick build, scaffolding and release signing for the Android
 * workshop.
 *
 * Install `dsh-android-forge` first. The core exposes async proxies for these
 * services; without this package the build/signing tools answer with a readable
 * "package not loaded" error while devices, screen and adb keep working.
 *
 * @module dsh-android-forge-build
 */

import { clearComponentService, onHostReady, setComponentService } from 'dsh-android-forge/extension'
import { createGradleBuilder } from './gradle.js'
import { createQuickBuilder } from './quick.js'
import { createScaffold } from './scaffold.js'
import { createSigning } from './signing.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-android-forge-build'

/** Build the build services once the core publishes its services. */
export function apply(ctx) {
  ctx.effect(() => {
    let services
    const off = onHostReady(host => {
      services = {
        gradle: createGradleBuilder({ env: host.env, settings: host.settings, tasks: host.tasks, logger: host.logger }),
        quick: createQuickBuilder({ env: host.env, settings: host.settings, tasks: host.tasks, logger: host.logger }),
        scaffold: createScaffold({ logger: host.logger }),
        signing: createSigning({ env: host.env, settings: host.settings, logger: host.logger }),
      }
      setComponentService('build', services)
    })
    return () => {
      off()
      clearComponentService('build', services)
      services = undefined
    }
  }, 'android-forge-build: service registration')
}
