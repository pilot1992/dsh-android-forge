/**
 * WSL2 Android runtime component.
 *
 * Install `dsh-android-forge` first, then install this package as a local
 * bundle. It registers the `wsl` service and the `android_wsl` tool; the core
 * keeps owning adb, devices and the live screen.
 *
 * @module dsh-android-forge-wsl
 */

import { clearComponentService, onHostReady, setComponentService } from 'dsh-android-forge/extension'
import { createWslRuntime } from './wsl.js'
import { createWslTools } from './tools.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-android-forge-wsl'

/** Register the runtime service and its tool. */
export function apply(ctx) {
  let runtime

  ctx.effect(() => {
    let active
    const off = onHostReady(host => {
      active?.dispose?.()
      active = createWslRuntime({ host, logger: host.logger })
      runtime = active
      setComponentService('wsl', active)
    })
    return () => {
      off()
      if (active !== undefined) {
        clearComponentService('wsl', active)
        active.dispose?.()
        active = undefined
        runtime = undefined
      }
    }
  }, 'android-forge-wsl: runtime service')

  ctx.inject(['tools'], toolsCtx => {
    for (const tool of createWslTools({ getRuntime: () => runtime })) {
      toolsCtx.effect(() => toolsCtx.tools.register(tool), `android-forge-wsl: tool ${tool.name}`)
    }
  })
}
