/**
 * Third-party Android emulators that are already on this machine.
 *
 * The workshop owns Google's emulator, but a user often has MuMu, LDPlayer,
 * BlueStacks, Nox, Genymotion, or Windows Subsystem for Android installed. This
 * module finds them, resolves their adb endpoints, and drives the ones whose
 * command line is documented well enough to be safe (MuMu). Everything else is
 * offered as "connect only": guessing a start command for a commercial emulator
 * is how a plugin deletes somebody's save data.
 *
 * Three facts learned the hard way, each one encoded below:
 *
 * - `emulator-5554` is *not* an identity. MuMu publishes each instance on
 *   `127.0.0.1:(5555+2*index)` and adb happens to name that transport
 *   `emulator-(5554+2*index)` — the same namespace an SDK AVD uses, so a stopped
 *   MuMu instance leaves its name for the next AVD that boots. Identity comes
 *   from `remote_target_uuid`, which the manager reports even while the guest is
 *   stopped and which survives restarts.
 * - `adb_port` only appears in `info` while the instance runs. The durable copy
 *   lives in `vms/<instance>/configs/vm_config.json` at
 *   `vm.nat.port_forward.adb.host_port`.
 * - MuMu's lifecycle commands return immediately (launch ~0.3 s, ready ~12 s), so
 *   the plugin polls `player_state` instead of trusting the exit code.
 *
 * @module dsh-android-forge/lib/external
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { runProcess } from './process.js'
import { sleep } from './util.js'
import { mumuId, parseMuMuInfo, readMumuVmConfigs } from './components/mumu.js'

export { mumuId, parseMuMuInfo, readMumuVmConfigs }

/** How long a detection result stays fresh while the page polls. */
const DETECT_TTL_MS = 8_000

/** `tasklist` answers in milliseconds. */
const TASKLIST_TIMEOUT_MS = 15_000

/**
 * Emulator families known to this module.
 *
 * This object is filled by the component registry at plugin load: the MuMu
 * component adds `mumu`, the external component adds LDPlayer/BlueStacks/Nox/
 * Genymotion/WSA. Keeping it dynamic means a disabled component leaves no
 * half-supported family behind.
 */
export const EXTERNAL_FAMILIES = {}

/** Default adb port for an instance of a family. */
export function defaultAdbPort(kind, index = 0) {
  const family = EXTERNAL_FAMILIES[kind]
  if (family === undefined) return 0
  return family.adbPortBase + family.adbPortStep * index
}

/** Parse `tasklist /FO CSV /NH` into lower-cased image names. */
export function parseTasklist(text) {
  const names = new Set()
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || !line.startsWith('"')) continue
    const match = /^"([^"]+)"/.exec(line)
    if (match !== null) names.add(match[1].toLowerCase())
  }
  return names
}

/** `127.0.0.1:16384` → `{ host, port }`. */
export function parseAddress(address) {
  const text = String(address ?? '').trim()
  const index = text.lastIndexOf(':')
  if (index <= 0) return { host: text, port: 0 }
  const port = Number(text.slice(index + 1))
  return { host: text.slice(0, index), port: Number.isFinite(port) ? port : 0 }
}

/** Search a directory tree (shallow) for one of the hint file names. */
function findUnder(root, hints, depth = 3) {
  if (!existsSync(root) || depth < 0) return ''
  for (const hint of hints) {
    const candidate = path.join(root, hint)
    if (existsSync(candidate)) return candidate
  }
  if (depth === 0) return ''
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).slice(0, 40)
  } catch {
    return ''
  }
  for (const entry of entries) {
    const found = findUnder(path.join(root, entry.name), hints, depth - 1)
    if (found !== '') return found
  }
  return ''
}

/**
 * @param {{
 *   env: any,
 *   settings: any,
 *   adb: any,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   componentRegistrations?: Map<string, { kind: string, family?: any, factory: Function }>,
 * }} services
 */
export function createExternal(services) {
  const { env, settings, adb } = services
  const logger = services.logger ?? {}
  /** @type {any[]} */
  let cached = []
  let cachedAt = 0
  let inFlight

  /** Image names of every process currently running (lower-cased). */
  async function runningProcesses() {
    const result = await runProcess('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      timeoutMs: TASKLIST_TIMEOUT_MS,
      mustSucceed: false,
      maxOutputChars: 400_000,
    })
    return result.ok ? parseTasklist(result.stdout) : new Set()
  }

  /** Registry lookups are slow; one per label per process lifetime. */
  /** @type {Map<string, string>} */
  const registryCache = new Map()

  /** Find an install directory through the uninstall registry keys. */
  function registryLookup(label) {
    if (registryCache.has(label)) return registryCache.get(label) ?? ''
    let result = ''
    try {
      const roots = [
        'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      ]
      for (const root of roots) {
        // Search values, not key names: the key is "MuMuPlayer" but the value
        // that holds the path is InstallLocation.
        let text = ''
        try {
          text = String(execFileSync('reg.exe', ['query', root, '/s', '/f', label, '/d'], {
            encoding: 'utf8',
            timeout: 10_000,
            windowsHide: true,
          }))
        } catch (error) {
          text = String(/** @type {any} */ (error)?.stdout ?? '')
        }
        const match = /InstallLocation\s+REG_SZ\s+(.+)/i.exec(text)
        if (match !== null) {
          const candidate = match[1].trim()
          if (candidate !== '' && existsSync(path.join(candidate, 'nx_main'))) {
            result = candidate
            break
          }
        }
      }
    } catch {
      result = ''
    }
    registryCache.set(label, result)
    return result
  }

  /** Locate one family's install from saved records, known roots, then registry. */
  function locate(family, processes, kind) {
    const saved = settings.get().external.find(record => record.kind === kind && record.installDir !== '')
    if (saved !== undefined && existsSync(saved.installDir)) {
      const found = findUnder(saved.installDir, family.managerHints, 2)
      return { installDir: saved.installDir, managerPath: found, exePath: found }
    }
    for (const root of family.roots) {
      if (!existsSync(root)) continue
      const found = findUnder(root, family.managerHints, 2)
      if (found !== '') return { installDir: root, managerPath: found, exePath: found }
    }
    const alive = family.processes.some(process => processes.has(process.toLowerCase()))
    if (!alive) return undefined
    const fromRegistry = registryLookup(family.label)
    if (fromRegistry === '') return undefined
    const found = findUnder(fromRegistry, family.managerHints, 2)
    return { installDir: fromRegistry, managerPath: found, exePath: found }
  }

  /** True when the path looks like a real file. */
  function isFileLike(target) {
    if (typeof target !== 'string' || target === '') return false
    try {
      return existsSync(target)
    } catch {
      return false
    }
  }

  /**
   * Drivable third-party emulator components, keyed by `kind`. The component
   * plugin registers a factory through the `androidForge` service; this
   * registry lazily builds it with the shared host services.
   * @type {Map<string, any>}
   */
  const components = new Map()
  const registrations = services.componentRegistrations ?? new Map()

  /** Factory for a kind from the shared component registry. */
  function factoryFor(kind) {
    const entry = registrations.get(kind)
    return entry?.factory
  }

  /** Build (once) and return the component for a record/family kind. */
  function componentFor(kind) {
    if (components.has(kind)) return components.get(kind)
    const factory = factoryFor(kind)
    if (typeof factory !== 'function') return undefined
    let component
    try {
      component = factory({
        runProcess,
        adb,
        settings,
        logger,
        locate,
        isFileLike,
        invalidate: () => { cachedAt = 0 },
      })
    } catch (error) {
      // A broken optional component must not take all external detection with
      // it: log once per detection pass and behave as if the family is absent.
      logger.warn?.(`android-forge: external component "${kind}" failed to start: ${String(error)}`)
      return undefined
    }
    components.set(kind, component)
    return component
  }

  /** Detect every family and merge with the user's saved records. */
  async function detectAll() {
    const processes = await runningProcesses()
    const config = settings.get()
    /** @type {any[]} */
    const records = []
    for (const kind of Object.keys(EXTERNAL_FAMILIES)) {
      const family = EXTERNAL_FAMILIES[kind]
      const found = kind === 'wsa' ? undefined : locate(family, processes, kind)
      const component = componentFor(kind)
      if (component === undefined) continue
      records.push(...await component.records(found, processes))
    }
    // A user record with the same id wins over a detected one.
    const byId = new Map(records.map(record => [record.id, record]))
    for (const record of config.external) {
      const id = record.id
      if (id === '') continue
      const savedComponent = componentFor(record.kind)
      const existing = byId.get(id)
      if (existing === undefined) {
        byId.set(id, {
          id,
          kind: record.kind,
          name: record.name,
          installDir: record.installDir,
          managerPath: record.managerPath,
          exePath: record.exePath,
          instanceIndex: record.instanceIndex,
          adbAddress: record.adbAddress || (defaultAdbPort(record.kind, record.instanceIndex) > 0
            ? `127.0.0.1:${defaultAdbPort(record.kind, record.instanceIndex)}`
            : ''),
          running: false,
          startable: savedComponent?.canStart === true,
          stoppable: false,
          control: savedComponent?.control ?? 'external',
          androidVersion: '',
          model: '',
          pid: 0,
          uuid: '',
          detail: '手动添加的记录',
        })
        continue
      }
      byId.set(id, {
        ...existing,
        name: record.name || existing.name,
        adbAddress: record.adbAddress || existing.adbAddress,
        installDir: record.installDir || existing.installDir,
        managerPath: record.managerPath || existing.managerPath,
        instanceIndex: record.instanceIndex ?? existing.instanceIndex,
      })
    }
    const disabled = new Set(config.disabledExternal ?? [])
    const list = [...byId.values()].map(record => {
      // Compute the effective flag first: `record.enabled` here is the detected
      // value (or a saved record's), and the note must describe the result.
      const enabled = record.enabled === false ? false : !disabled.has(record.id)
      return {
        ...record,
        enabled,
        controlNote: !enabled
          ? '已在设置里停用；安卓工坊不会操作它。'
          : (componentFor(record.kind)?.canStart === true ? '' : '只能连接；启动/停止请在这个模拟器自己的界面里操作。'),
      }
    })
    list.sort((left, right) => left.kind.localeCompare(right.kind) || left.instanceIndex - right.instanceIndex)
    return list
  }

  /** Last auto-connect attempt per address, to avoid hammering a dead endpoint. */
  const lastConnect = new Map()

  /**
   * Attach a running instance's adb endpoint when it is not connected.
   *
   * MuMu's `127.0.0.1:<port>` transport does not always survive a host reboot,
   * an `adb kill-server`, or a spike that disconnected it — but the guest keeps
   * running. Detecting it and leaving it unusable would be a bad page, so the
   * detection pass re-attaches it, at most once every 30 s per address.
   */
  async function ensureConnections(records) {
    const candidates = records.filter(record => record.enabled !== false
      && record.running === true
      && componentFor(record.kind)?.autoConnect === true
      && record.adbAddress !== '')
    if (candidates.length === 0) return
    const devices = await adb.devices()
    for (const record of candidates) {
      const present = devices.rows.some(row => row.serial === record.adbAddress && row.state === 'device')
      if (present) {
        lastConnect.delete(record.adbAddress)
        continue
      }
      const previous = lastConnect.get(record.adbAddress)
      if (previous !== undefined && Date.now() - previous < 30_000) continue
      const result = await adb.connect(record.adbAddress).catch(() => ({ ok: false }))
      lastConnect.set(record.adbAddress, Date.now())
      if (result.ok === true) logger.debug?.(`android-forge: re-attached ${record.adbAddress}`)
    }
  }

  /** Cached detection. */
  async function instances(detectOptions = {}) {
    const now = Date.now()
    if (detectOptions.refresh !== true && cachedAt !== 0 && now - cachedAt < DETECT_TTL_MS) return cached
    if (inFlight !== undefined) return await inFlight
    inFlight = (async () => {
      try {
        const records = await detectAll()
        const disabled = new Set(settings.get().disabledExternal ?? [])
        await ensureConnections(records.filter(record => !disabled.has(record.id)))
        cached = records
        cachedAt = Date.now()
        return cached
      } finally {
        inFlight = undefined
      }
    })()
    return await inFlight
  }

  /** Find one record by id. */
  async function find(id, findOptions = {}) {
    const list = await instances(findOptions)
    return list.find(record => record.id === id)
  }

  /** Read one instance's runtime state through its component, if it has one. */
  async function readState(record) {
    const component = componentFor(record?.kind)
    if (component?.readState !== undefined) return await component.readState(record)
    return { running: record?.running === true, state: '', pid: record?.pid ?? 0 }
  }

  /** Shared guard: a disabled record is not acted on, no matter who asks. */
  function disabledFailure(record) {
    if (record?.enabled !== false) return undefined
    return { ok: false, message: `${record.name} 在设置里被停用了；先在「设置 → 安卓工坊」里打开它，或者用它自己的界面。` }
  }

  /** Start one instance through its component, then wait for its adb endpoint. */
  async function start(record) {
    if (record === undefined) return { ok: false, message: '没有这个模拟器记录。' }
    const blocked = disabledFailure(record)
    if (blocked !== undefined) return blocked
    const component = componentFor(record?.kind)
    if (component?.canStart !== true || !isFileLike(record.managerPath)) {
      return { ok: false, message: `${record.name} 不支持由安卓工坊启动；请在它自己的界面里启动，然后用「连接」连上 adb。` }
    }
    return await component.start(record, { connect })
  }

  /** Stop one instance through its component. */
  async function stop(record) {
    if (record === undefined) return { ok: false, message: '没有这个模拟器记录。' }
    const blocked = disabledFailure(record)
    if (blocked !== undefined) return blocked
    const component = componentFor(record?.kind)
    if (component?.canStart !== true || !isFileLike(record.managerPath)) {
      return { ok: false, message: `${record.name} 不支持由安卓工坊停止；请在它自己的界面里关闭。` }
    }
    return await component.stop(record, { invalidate: () => { cachedAt = 0 } })
  }

  /** Connect the adb endpoint and wait until the transport is usable. */
  async function connect(record, connectOptions = {}) {
    if (record === undefined || record.adbAddress === '') {
      return { ok: false, serial: '', message: '这条记录没有 adb 地址。' }
    }
    const blocked = disabledFailure(record)
    if (blocked !== undefined) return { ...blocked, serial: '' }
    const budgetMs = Number.isFinite(connectOptions.budgetMs) ? connectOptions.budgetMs : 25_000
    const connected = await adb.connect(record.adbAddress)
    const deadline = Date.now() + budgetMs
    while (Date.now() < deadline) {
      const devices = await adb.devices()
      const row = devices.rows.find(entry => entry.serial === record.adbAddress && entry.state === 'device')
      if (row !== undefined) {
        cachedAt = 0
        return { ok: true, serial: record.adbAddress, message: '已连接。' }
      }
      if ((await sleep(800)) === false) break
    }
    cachedAt = 0
    return {
      ok: false,
      serial: record.adbAddress,
      message: connected.ok
        ? `adb 连上了 ${record.adbAddress}，但设备没有变成可用状态（可能还在启动）。`
        : `连接 ${record.adbAddress} 失败：${connected.message}`,
    }
  }

  /** Current status for one record: manager state plus adb state. */
  async function status(record) {
    const list = await instances({ refresh: true })
    const fresh = list.find(entry => entry.id === record?.id)
    const devices = await adb.devices()
    const row = devices.rows.find(entry => entry.serial === (record?.adbAddress ?? ''))
    return {
      running: fresh?.running === true || row?.state === 'device',
      adbState: row?.state ?? 'absent',
      serial: row?.serial ?? record?.adbAddress ?? '',
      record: fresh ?? record,
    }
  }

  void env

  return {
    instances,
    detect: instances,
    find,
    start,
    stop,
    connect,
    status,
    readState,
    invalidate() { cachedAt = 0 },
    unregisterComponent(kind) {
      components.delete(kind)
      cachedAt = 0
    },
  }
}

/** True when the record is an emulator this module can drive. */
export function isControllable(record) {
  return record?.control === 'mumu' && typeof record.managerPath === 'string' && record.managerPath !== ''
}

/** The installed families, for the settings page's explanation text. */
export function familyLabels() {
  return Object.entries(EXTERNAL_FAMILIES).map(([kind, family]) => ({ kind, label: family.label }))
}
