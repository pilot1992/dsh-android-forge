/**
 * MuMu emulator component.
 *
 * MuMu is the one third-party emulator whose lifecycle command line is
 * documented well enough to drive safely: `MuMuManager.exe control -v <index>
 * launch|shutdown` plus `info -v all`. Everything MuMu-specific lives here —
 * process names, install roots, manager argv, instance config parsing, the
 * `remote_target_uuid` identity, the port rules, and the launch/poll loop — so
 * `lib/external.js` stays a registry of components instead of a pile of
 * emulator-specific branches.
 *
 * A component is a plain object created with the host services it needs. The
 * registry in `external.js` only relies on this interface:
 *
 *   kind, family, control, autoConnect, canStart
 *   records(found, processes) -> records[]
 *   readState(record) -> { running, started, state, pid }
 *   start(record, { connect }) -> { ok, message, serial? }
 *   stop(record, { invalidate }) -> { ok, message }
 *
 * Adding another drivable emulator means adding one file like this one and
 * listing it in `EXTERNAL_COMPONENTS`; no other module changes.
 *
 * @module dsh-android-forge/lib/components/mumu
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { oneLine, sleep } from 'dsh-android-forge/lib/util.js'

/** How long the manager may take to answer `info`. */
const MANAGER_TIMEOUT_MS = 30_000

/** A launch request may not return until the VM is up on some versions. */
const LAUNCH_TIMEOUT_MS = 120_000

/** How long to wait for the guest's adbd after launch. */
const CONNECT_BUDGET_MS = 90_000

/** MuMu's install layout and process names. */
export const MUMU_FAMILY = {
  label: 'MuMu',
  processes: ['MuMuNxMain.exe', 'MuMuNxDevice.exe', 'MuMuPlayer.exe', 'NemuPlayer.exe'],
  managerHints: [path.join('nx_main', 'MuMuManager.exe'), 'MuMuManager.exe'],
  roots: [
    'C:\\mumu\\MuMuPlayer',
    'D:\\mumu\\MuMuPlayer',
    'C:\\Program Files\\Netease\\MuMuPlayer-12.0',
    'C:\\Program Files\\Netease\\MuMuPlayer',
    'D:\\Program Files\\Netease\\MuMuPlayer-12.0',
  ],
  control: 'mumu',
  adbPortBase: 16_384,
  adbPortStep: 32,
}

/** The stable id for one detected MuMu instance. */
export function mumuId(uuid, index) {
  return uuid !== '' ? `mumu:${uuid}` : `mumu:${index}`
}

/** Parse the JSON that `MuMuManager info -v all <-v 0>` prints. */
export function parseMuMuInfo(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return {}
  const start = raw.indexOf('{')
  if (start === -1) return {}
  try {
    const parsed = JSON.parse(raw.slice(start))
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Read `<install>/vms/MuMuPlayer-<ver>-<index>/configs/vm_config.json`.
 * This is the only place the adb port exists while the guest is stopped.
 * @param {string} installDir
 */
export function readMumuVmConfigs(installDir) {
  /** @type {Array<{ index: number, dir: string, version: string, adbPort: number, miit: string, model: string, manufacturer: string }>} */
  const rows = []
  const vms = path.join(installDir, 'vms')
  if (!existsSync(vms)) return rows
  let entries = []
  try {
    entries = readdirSync(vms, { withFileTypes: true }).filter(entry => entry.isDirectory())
  } catch {
    return rows
  }
  for (const entry of entries) {
    const match = /^MuMuPlayer-(\d+(?:\.\d+)*)-(\d+)$/.exec(entry.name)
    if (match === null) continue
    const configPath = path.join(vms, entry.name, 'configs', 'vm_config.json')
    if (!existsSync(configPath)) continue
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      const adbPort = Number(config?.vm?.nat?.port_forward?.adb?.host_port ?? 0)
      rows.push({
        index: Number(match[2]),
        dir: path.join(vms, entry.name),
        version: match[1],
        adbPort: Number.isFinite(adbPort) ? adbPort : 0,
        miit: String(config?.vm?.phone?.miit ?? ''),
        model: String(config?.vm?.phone?.model ?? ''),
        manufacturer: String(config?.vm?.phone?.manufacturer ?? ''),
      })
    } catch {
      /* a half-written config is not an instance */
    }
  }
  return rows.sort((left, right) => left.index - right.index)
}

/**
 * Build the MuMu component with the host services it needs.
 *
 * @param {{
 *   runProcess: Function,
 *   adb: any,
 *   logger?: any,
 *   locate: (family: any, processes: Set<string>, kind: string) => any,
 *   isFileLike: (target: string) => boolean,
 *   invalidate: () => void,
 * }} deps
 */
export function createMuMuComponent(deps) {
  const { runProcess, adb, logger = {}, locate, isFileLike, invalidate } = deps

  /** Last successfully read UUID per install+index, so a failed probe cannot
   * change the identity (and with it the user's disabled list). */
  const knownUuids = new Map()

  /** Last successful detection, so a transient manager timeout cannot make
   * the same guest show up under a different (anonymous adb) identity. */
  let last = { records: [], at: 0 }

  /** Ask the manager for every instance's runtime state. */
  async function info(managerPath) {
    if (managerPath === '') return {}
    const result = await runProcess(managerPath, ['info', '-v', 'all'], {
      timeoutMs: MANAGER_TIMEOUT_MS,
      mustSucceed: false,
      maxOutputChars: 200_000,
    })
    return result.ok ? parseMuMuInfo(result.stdout) : {}
  }

  /** One setting value for one instance (`remote_target_uuid`, `phone_miit`). */
  async function setting(managerPath, index, key) {
    if (managerPath === '') return ''
    const result = await runProcess(managerPath, ['setting', '-v', String(index), '-k', key], {
      timeoutMs: 15_000,
      mustSucceed: false,
      maxOutputChars: 4_000,
    })
    if (!result.ok) return ''
    try {
      const parsed = parseMuMuInfo(result.stdout)
      const value = parsed[key]
      return typeof value === 'string' ? value.trim() : ''
    } catch {
      return ''
    }
  }

  /** Build every MuMu record, running or not. */
  async function recordsFor(found, processes) {
    const managerPath = found?.managerPath ?? ''
    const infoValue = await info(managerPath)
    const vmConfigs = found?.installDir ? readMumuVmConfigs(found.installDir) : []
    /** @type {Map<number, any>} */
    const byIndex = new Map()
    for (const config of vmConfigs) byIndex.set(config.index, config)
    for (const [key, entry] of Object.entries(infoValue)) {
      const index = Number(entry?.index ?? key)
      if (!Number.isFinite(index)) continue
      byIndex.set(index, { ...(byIndex.get(index) ?? {}), ...entry, index })
    }
    // A running guest with no manager answer still deserves a row.
    if (byIndex.size === 0 && (found !== undefined || processes.has('mumunxmain.exe') || processes.has('mumunxdevice.exe'))) {
      byIndex.set(0, { index: 0 })
    }
    /** @type {any[]} */
    const out = []
    for (const index of [...byIndex.keys()].sort((left, right) => left - right)) {
      const entry = byIndex.get(index)
      const config = vmConfigs.find(row => row.index === index)
      const running = entry?.is_android_started === true || entry?.is_process_started === true
      const uuidRaw = await setting(managerPath, index, 'remote_target_uuid')
      const uuidKey = `${found?.installDir ?? ''}#${index}`
      if (uuidRaw !== '') knownUuids.set(uuidKey, uuidRaw)
      const uuid = uuidRaw !== '' ? uuidRaw : (knownUuids.get(uuidKey) ?? '')
      const miit = await setting(managerPath, index, 'phone_miit')
      const port = Number(entry?.adb_port) || config?.adbPort || (MUMU_FAMILY.adbPortBase + MUMU_FAMILY.adbPortStep * index)
      const host = typeof entry?.adb_host_ip === 'string' && entry.adb_host_ip !== '' ? entry.adb_host_ip : '127.0.0.1'
      out.push({
        id: mumuId(uuid, index),
        kind: 'mumu',
        name: String(entry?.name ?? `MuMu 实例 ${index}`),
        installDir: found?.installDir ?? '',
        managerPath,
        exePath: found?.exePath ?? '',
        instanceIndex: index,
        adbAddress: `${host}:${port}`,
        running,
        startable: isFileLike(managerPath),
        stoppable: running && isFileLike(managerPath),
        control: 'mumu',
        androidVersion: String(entry?.android_version ?? config?.version ?? ''),
        model: miit !== '' ? miit : (config?.miit ?? ''),
        pid: Number(entry?.pid ?? 0),
        detail: String(entry?.player_state ?? (running ? 'start_finished' : '')),
        uuid,
      })
    }
    return out
  }

  /** Detect instances; keep the last identity across transient manager timeouts. */
  async function records(found, processes) {
    const fresh = await recordsFor(found, processes)
    if (fresh.length > 0) {
      last = { records: fresh, at: Date.now() }
      return fresh
    }
    if (last.records.length === 0 || Date.now() - last.at >= 300_000) return []
    // Reuse the last known identities, but re-derive "running" from adb so a
    // stopped guest is not reported as live.
    const devices = await adb.devices().catch(() => ({ rows: [] }))
    return last.records.map(record => ({
      ...record,
      running: (devices.rows ?? []).some(row => row.serial === record.adbAddress && row.state === 'device'),
    }))
  }

  /** Read one instance's runtime state straight from the manager. */
  async function readState(record) {
    if (record?.managerPath === '' || record?.managerPath === undefined || !isFileLike(record.managerPath)) {
      return { running: record?.running === true, state: '', pid: record?.pid ?? 0 }
    }
    const result = await runProcess(record.managerPath, ['info', '-v', String(record.instanceIndex)], {
      timeoutMs: MANAGER_TIMEOUT_MS,
      mustSucceed: false,
      maxOutputChars: 20_000,
    })
    const parsed = result.ok ? parseMuMuInfo(result.stdout) : {}
    const entry = parsed[String(record.instanceIndex)] ?? Object.values(parsed)[0] ?? {}
    return {
      running: entry?.is_android_started === true || entry?.is_process_started === true,
      started: entry?.is_android_started === true,
      state: String(entry?.player_state ?? ''),
      pid: Number(entry?.pid ?? 0),
    }
  }

  /** Start one instance, then wait for its adb endpoint. */
  async function start(record, context = {}) {
    if (!isFileLike(record.managerPath)) {
      return { ok: false, message: `${record.name} 的 MuMuManager 路径不存在。` }
    }
    const before = await readState(record)
    if (before.started === true) {
      const connected = await context.connect(record, { budgetMs: 10_000 })
      return {
        ok: true,
        message: `${record.name} 已经在运行${connected.ok ? `，adb 已连接（${connected.serial}）` : `，但 adb 连接失败：${connected.message}`}。`,
        serial: connected.serial ?? '',
      }
    }
    const launched = await runProcess(record.managerPath, ['control', '-v', String(record.instanceIndex), 'launch'], {
      timeoutMs: LAUNCH_TIMEOUT_MS,
      mustSucceed: false,
      maxOutputChars: 100_000,
    })
    invalidate()
    if (!launched.ok) {
      return { ok: false, message: `${record.name} 启动失败：${oneLine(launched.stderr || launched.stdout) || `退出码 ${launched.code}`}` }
    }
    // The manager returns immediately; poll until the guest is actually up.
    const deadline = Date.now() + Math.min(CONNECT_BUDGET_MS, 120_000)
    while (Date.now() < deadline) {
      const state = await readState(record)
      if (state.started === true) break
      if (state.state === 'stopping') {
        return { ok: false, message: `${record.name} 正在关闭，稍等一下再启动。` }
      }
      if ((await sleep(1_200)) === false) break
    }
    const connected = await context.connect(record, { budgetMs: 40_000 })
    return {
      ok: true,
      serial: connected.serial ?? '',
      message: connected.ok
        ? `${record.name} 已启动，adb 已连接（${connected.serial}）。`
        : `${record.name} 已启动，但 adb 还没连上：${connected.message}`,
    }
  }

  /** Stop one instance (shutdown is idempotent on MuMu). */
  async function stop(record) {
    const result = await runProcess(record.managerPath, ['control', '-v', String(record.instanceIndex), 'shutdown'], {
      timeoutMs: 120_000,
      mustSucceed: false,
      maxOutputChars: 100_000,
    })
    invalidate()
    if (!result.ok) {
      return { ok: false, message: `${record.name} 停止失败：${oneLine(result.stderr || result.stdout) || `退出码 ${result.code}`}` }
    }
    // Drop the network transport so the device list does not keep a ghost row.
    if (record.adbAddress !== '') await adb.disconnect(record.adbAddress).catch(() => undefined)
    logger.debug?.(`android-forge: stopped ${record.name}`)
    return { ok: true, message: `${record.name} 已关闭。` }
  }

  return {
    kind: 'mumu',
    family: MUMU_FAMILY,
    control: 'mumu',
    autoConnect: true,
    canStart: true,
    records,
    readState,
    start,
    stop,
  }
}

