/**
 * In-process registry shared by the bundle's loader components.
 *
 * The main component (`android-forge`) and the MuMu component
 * (`android-forge-mumu`) are two Cordis entries of the same package, so they
 * can share one module instance directly. This avoids a service-provide race:
 * whichever component loads first, the registry is ready, and the main
 * component re-reads it on every detection pass.
 *
 * @module dsh-android-forge/lib/components/registry
 */

/** @type {Map<string, { kind: string, family?: any, factory: Function }>} */
const registrations = new Map()

/** @type {Set<(registration: any) => void>} */
const listeners = new Set()

/**
 * Register one drivable emulator component.
 * @param {{ kind: string, family?: any, factory: Function }} registration
 * @returns {() => void} unregister
 */
export function registerExternalComponent(registration) {
  const kind = String(registration?.kind ?? '').trim()
  if (kind === '') throw new Error('外部模拟器组件缺少 kind。')
  if (typeof registration.factory !== 'function') throw new Error(`外部模拟器组件「${kind}」缺少 factory。`)
  const entry = { kind, family: registration.family, factory: registration.factory }
  registrations.set(kind, entry)
  for (const listener of listeners) {
    try { listener(entry) } catch { /* a broken listener must not break loading */ }
  }
  return () => {
    if (registrations.get(kind) !== entry) return
    registrations.delete(kind)
    for (const listener of listeners) {
      try { listener({ kind, family: undefined, factory: undefined }) } catch { /* ignore */ }
    }
  }
}

/** Current registrations, keyed by kind. */
export function componentRegistrations() {
  return registrations
}

/** Notify when a component appears or disappears. */
export function onExternalComponentChange(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
