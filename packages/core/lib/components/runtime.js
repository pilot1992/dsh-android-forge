/**
 * Shared module-level bridges between the bundle's loader components.
 *
 * The main component owns the long-lived services (`env`, `settings`, `tasks`,
 * `logger`). Sibling components receive them here instead of re-creating their
 * own settings/adb wiring; the main component resolves the sibling's service
 * through the same module, so load order does not matter.
 *
 * @module dsh-android-forge/lib/components/runtime
 */

/** @type {any} */
let hostServices
/** @type {Set<(host: any) => void>} */
const hostListeners = new Set()

/** @type {any} */
let toolchainService
/** @type {Set<(service: any) => void>} */
const toolchainListeners = new Set()

/** Named services owned by sibling components (`avd`, `build`, ...). */
const componentServices = new Map()

/** Publish the main component's shared services. */
export function setHostServices(services) {
  hostServices = services
  for (const listener of hostListeners) {
    try { listener(services) } catch { /* a broken listener must not break the host */ }
  }
}

/** Current shared services, or undefined before the main component applies. */
export function getHostServices() {
  return hostServices
}

/** Main component unloaded: stop new siblings from building on dead services. */
export function clearHostServices() {
  hostServices = undefined
}

/** Run whenever host services are available, including after a plugin reload. */
export function onHostReady(listener) {
  hostListeners.add(listener)
  if (hostServices !== undefined) {
    try { listener(hostServices) } catch { /* a broken listener must not break the host */ }
  }
  return () => { hostListeners.delete(listener) }
}

/** Publish the toolchain component's service. */
export function setToolchainService(service) {
  toolchainService = service
  for (const listener of toolchainListeners) {
    try { listener(service) } catch { /* ignore */ }
  }
}

/** Current toolchain service, or undefined while its component is absent. */
export function getToolchainService() {
  return toolchainService
}

/** Remove the toolchain service if it is still the instance this fiber owns. */
export function clearToolchainService(service) {
  if (service === undefined || toolchainService === service) {
    toolchainService = undefined
    for (const listener of toolchainListeners) {
      try { listener(undefined) } catch { /* ignore */ }
    }
  }
}

/** Publish a named service owned by another component. */
export function setComponentService(name, service) {
  componentServices.set(name, service)
}

/** Current named component service, or undefined while its component is absent. */
export function getComponentService(name) {
  return componentServices.get(name)
}

/** Remove a named component service (component disabled). Pass the service
 * instance to avoid clearing a newer component that registered the same name. */
export function clearComponentService(name, service) {
  if (service === undefined || componentServices.get(name) === service) componentServices.delete(name)
}

/** Notify when the toolchain service appears/disappears. */
export function onToolchainService(listener) {
  toolchainListeners.add(listener)
  return () => { toolchainListeners.delete(listener) }
}
