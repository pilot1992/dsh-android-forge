/**
 * APK build component: Gradle, the Gradle-free quick builder, scaffolding and
 * release signing.
 *
 * The main component keeps async proxies for these services; disabling this
 * component makes build/signing tools answer "组件未加载" while devices, adb
 * and the UI keep working. The test runner is intentionally still in the main
 * component and reaches Gradle through the same proxy.
 *
 * @module dsh-android-forge/lib/components/build-plugin
 */

import { createGradleBuilder } from '../build/gradle.js'
import { createQuickBuilder } from '../build/quick.js'
import { createScaffold } from '../build/scaffold.js'
import { createSigning } from '../build/signing.js'
import { clearComponentService, onHostReady, setComponentService } from './runtime.js'

/** Stable Cordis plugin name. */
export const name = 'android-forge-build'

/** Build the build services once the main component publishes its services. */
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
