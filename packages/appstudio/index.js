/**
 * App Studio backend component.
 *
 * Install `dsh-android-forge` first and `dsh-android-forge-build` for builds.
 * This package owns the project registry, candidate builds, native debug-scene
 * files and comment drafts. The visual page is a later client layer; the tools
 * work on any adb device, including the optional WSL2 runtime.
 *
 * @module dsh-android-forge-appstudio
 */

import { clearComponentService, getComponentService, onHostReady, setComponentService } from 'dsh-android-forge/extension'
import { createAppStudio } from './appstudio.js'
import { createAppStudioRoutes } from './routes.js'
import { createAppStudioTools } from './tools.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-android-forge-appstudio'

/** Register the backend service and its tools. */
export function apply(ctx) {
  let service

  ctx.effect(() => {
    let active
    const off = onHostReady(host => {
      active?.dispose?.()
      active = createAppStudio({
        host,
        logger: host.logger,
        getBuildService: () => getComponentService('build'),
      })
      service = active
      setComponentService('appstudio', active)
    })
    return () => {
      off()
      if (active !== undefined) {
        clearComponentService('appstudio', active)
        active.dispose?.()
        active = undefined
        service = undefined
      }
    }
  }, 'android-forge-appstudio: backend service')

  ctx.inject(['tools'], toolsCtx => {
    for (const tool of createAppStudioTools({ getService: () => service })) {
      toolsCtx.effect(() => toolsCtx.tools.register(tool), `android-forge-appstudio: tool ${tool.name}`)
    }
  })

  ctx.inject(['webServer'], webCtx => {
    for (const route of createAppStudioRoutes({ getService: () => service })) {
      webCtx.effect(() => webCtx.webServer.register(route), `android-forge-appstudio: route ${route.path}`)
    }
  })
}
