/**
 * The one list of Android devices the plugin believes exists.
 *
 * Three sources describe the same machine and must be merged without
 * double-counting:
 *
 * - **AVD definitions** on disk (`env.avds`): devices that *can* run;
 * - **connected adb devices**: devices that *are* running (including an AVD
 *   somebody started outside this plugin, a physical phone, or a third-party
 *   emulator's adb endpoint);
 * - **our own emulator state** and the **detected external emulators**: which
 *   connected serial belongs to which named instance.
 *
 * Identity is the hard part: MuMu reports itself as `emulator-5554` at first,
 * then as `127.0.0.1:16384` after an `adb connect`, and a physical phone is just
 * `R58M...`. `android_id` (stable per device image) is the dedupe key when it
 * can be read, with the serial kept as an alias so either spelling resolves.
 *
 * @module dsh-android-forge/lib/devices
 */

import { runProcess } from './process.js'

/** How long a merged snapshot stays fresh. Kept above the page's 5 s poll so a
 * poll every other tick hits the cache; actions call `refresh()` explicitly. */
const SNAPSHOT_TTL_MS = 8_000

/** How long one device's enriched properties stay fresh. */
const ENRICH_TTL_MS = 15_000

/** How many shell enrichments run at once. */
const ENRICH_CONCURRENCY = 4

/**
 * Run an array of async jobs with a small concurrency limit.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} worker
 * @param {number} limit
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, worker, limit) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/** Name of the provider behind a connected device, judged from its properties. */
function guessProvider(info, externalMatch) {
  if (externalMatch !== undefined) return externalMatch.kind
  if (info.isEmulator) return 'emulator'
  if (/^emulator-\d+$/.test(String(info.serialNo ?? ''))) return 'emulator'
  return 'usb'
}

/** A stable id for a connected device that is not an AVD or a known external. */
function adbDeviceId(serial, info) {
  if (info.androidId !== '' && info.androidId !== undefined) return `adb:${info.androidId}`
  return `adb:${serial}`
}

/**
 * Create the device registry.
 *
 * @param {{
 *   env: ReturnType<import('./env.js').createEnvironment>,
 *   adb: ReturnType<import('./adb.js').createAdb>,
 *   settings: ReturnType<import('./settings.js').createSettings>,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   runningEmulators?: () => Promise<Array<{ avd: string, serial: string, port: number, pid: number, startedAt: number, logPath: string }>>,
 *   externalInstances?: () => Promise<Array<any>>,
 * }} options
 */
export function createDevices(options) {
  const { env, adb, settings } = options
  const logger = options.logger ?? {}
  /** @type {any} */
  let cached
  let cachedAt = 0
  let inFlight

  /** Running emulators reported by the emulator module, tolerating its absence. */
  async function loadRunning() {
    if (typeof options.runningEmulators !== 'function') return []
    try {
      const value = await options.runningEmulators()
      const rows = Array.isArray(value) ? value : Array.isArray(value?.emulators) ? value.emulators : []
      return rows.filter(entry => entry !== null && typeof entry === 'object')
    } catch (error) {
      logger.warn?.(`android-forge: running emulator state unavailable: ${String(error)}`)
      return []
    }
  }

  /** External emulator instances reported by the external module. */
  async function loadExternal() {
    if (typeof options.externalInstances !== 'function') return []
    try {
      const value = await options.externalInstances()
      const rows = Array.isArray(value) ? value : Array.isArray(value?.instances) ? value.instances : []
      return rows.filter(entry => entry !== null && typeof entry === 'object')
    } catch (error) {
      logger.warn?.(`android-forge: external emulator list unavailable: ${String(error)}`)
      return []
    }
  }

  /**
   * Extra properties one connected device needs: identity, AVD name, screen.
   * Failures degrade to empty fields instead of dropping the device, and the
   * result is cached per serial because the page polls every few seconds while
   * `wm size`/`settings get` cost a shell round-trip each.
   */
  const enrichCache = new Map()

  async function enrich(row) {
    if (row.state !== 'device') return { androidId: '', avdName: '', emulatorName: '', serialNo: row.serial }
    const cachedEntry = enrichCache.get(row.serial)
    if (cachedEntry !== undefined && Date.now() - cachedEntry.at < ENRICH_TTL_MS) return cachedEntry.info
    /** @type {any} */
    const info = { androidId: '', avdName: '', emulatorName: '' }
    try {
      const detail = await adb.deviceInfo(row.serial)
      Object.assign(info, detail)
    } catch {
      /* keep the raw row */
    }
    if (/^emulator-\d+$/.test(row.serial)) {
      // `adb emu avd name` answers only for the Google emulator; MuMu errors out,
      // which is exactly how the two are told apart.
      try {
        const nameResult = await adb.run(['-s', row.serial, 'emu', 'avd', 'name'], { timeoutMs: 8_000, mustSucceed: false })
        const text = `${nameResult.stdout}\n${nameResult.stderr}`.trim()
        if (nameResult.ok && !/unknown|error|KO/i.test(text)) {
          const name = text.split(/\r?\n/).map(line => line.trim()).find(line => line !== '' && line !== 'OK')
          if (name !== undefined && !/^KO/.test(name)) info.emulatorName = name
        }
      } catch {
        /* not a console emulator */
      }
    }
    try {
      const androidId = await adb.shell(row.serial, ['settings', 'get', 'secure', 'android_id'], { timeoutMs: 8_000, mustSucceed: false })
      const value = String(androidId.stdout ?? '').trim()
      if (/^[0-9a-f]{8,32}$/i.test(value)) info.androidId = value
    } catch {
      /* keep empty */
    }
    info.serialNo = row.serial
    enrichCache.set(row.serial, { at: Date.now(), info })
    // Bound the cache: a machine with several phones should not grow it forever.
    if (enrichCache.size > 24) {
      const oldest = [...enrichCache.entries()].sort((left, right) => left[1].at - right[1].at)[0]
      if (oldest !== undefined) enrichCache.delete(oldest[0])
    }
    return info
  }

  /** Merge everything into device views. */
  async function build(refresh) {
    const report = await env.probe({ refresh })
    const [adbResult, running, external] = await Promise.all([
      adb.devices().catch(error => ({ ok: false, rows: [], error: String(error) })),
      loadRunning(),
      loadExternal(),
    ])
    const rows = Array.isArray(adbResult.rows) ? adbResult.rows : []
    const infos = await mapLimit(rows, enrich, ENRICH_CONCURRENCY)
    /** @type {Array<any>} */
    const devices = []
    const consumedSerials = new Set()

    /** The AVD name for a serial, from our own state or from the emulator console. */
    function avdForSerial(serial, info) {
      const tracked = running.find(entry => entry.serial === serial)
      if (tracked !== undefined && tracked.avd !== '') return tracked.avd
      if (info.emulatorName !== '') return info.emulatorName
      return ''
    }

    // 1. Running AVDs (started by us or by anyone else), matched by serial/AVD.
    for (const row of rows) {
      const info = infos[rows.indexOf(row)]
      const avdName = avdForSerial(row.serial, info)
      if (avdName === '') continue
      const definition = report.avds.find(record => record.name === avdName)
      const tracked = running.find(entry => entry.serial === row.serial || entry.avd === avdName)
      consumedSerials.add(row.serial)
      devices.push({
        id: `avd:${avdName}`,
        kind: 'avd',
        provider: 'sdk',
        name: definition?.displayName ?? avdName,
        serial: row.serial,
        aliases: [row.serial, ...(info.androidId === '' ? [] : [info.androidId])],
        status: info.bootCompleted === true ? 'running' : row.state === 'device' ? 'booting' : row.state === 'unauthorized' ? 'unauthorized' : 'offline',
        model: info.model ?? '',
        manufacturer: info.manufacturer ?? '',
        androidVersion: info.androidVersion ?? '',
        sdkInt: info.sdkInt ?? 0,
        abi: info.abi ?? definition?.abi ?? '',
        resolution: info.resolution ?? definition?.resolution ?? '',
        density: info.density ?? definition?.density ?? 0,
        apiLevel: info.sdkInt || definition?.apiLevel || 0,
        avdName,
        image: definition?.packageId ?? '',
        androidId: info.androidId ?? '',
        startable: false,
        stoppable: true,
        removable: false,
        wipeable: false,
        actionsDisabledReason: '',
        taskId: '',
        pid: tracked?.pid ?? 0,
        port: tracked?.port ?? Number(/^emulator-(\d+)$/.exec(row.serial)?.[1] ?? 0),
        logPath: tracked?.logPath ?? '',
        externalId: '',
        lastSeenAt: Date.now(),
        bootCompleted: info.bootCompleted === true,
        isEmulator: true,
      })
    }

    // 2. External emulator instances (running or not).
    for (const instance of external) {
      if (instance.enabled === false) {
        // A disabled record is still listed when its guest is actually running —
        // hiding a live device would be worse than showing it as off-limits.
        const address = String(instance.adbAddress ?? '')
        const live = rows.some(row => row.serial === address)
        if (!live) continue
      }
      const address = String(instance.adbAddress ?? '')
      const bySerial = rows.find(row => row.serial === address)
      const byAndroidId = instance.androidId === undefined
        ? undefined
        : rows.find((row, index) => infos[index]?.androidId === instance.androidId)
      // MuMu publishes each guest twice: its own `127.0.0.1:<port>` transport and
      // a shim adb happens to name `emulator-(5554+2*index)`. That namespace is
      // shared with SDK AVDs, so only claim the shim when the manager says this
      // instance is running *and* the reported model matches its configured one.
      let shim = undefined
      if (instance.kind === 'mumu' && instance.running === true && instance.instanceIndex >= 0) {
        const expected = `emulator-${5554 + 2 * Number(instance.instanceIndex)}`
        const candidate = rows.find(row => row.serial === expected)
        if (candidate !== undefined) {
          const candidateInfo = infos[rows.indexOf(candidate)]
          const wantedModel = String(instance.model ?? '')
          if (wantedModel === '' || String(candidateInfo?.model ?? '') === wantedModel) shim = candidate
        }
      }
      const matched = bySerial ?? byAndroidId ?? shim
      const matchedIndex = matched === undefined ? -1 : rows.indexOf(matched)
      const info = matchedIndex >= 0 ? infos[matchedIndex] : undefined
      if (matched !== undefined) consumedSerials.add(matched.serial)
      const runningNow = instance.running === true || matched !== undefined
      devices.push({
        id: `ext:${instance.id}`,
        kind: 'external',
        provider: instance.kind,
        name: instance.name,
        serial: matched?.serial ?? address,
        aliases: [address, ...(matched === undefined ? [] : [matched.serial]), ...(info?.androidId ? [info.androidId] : [])],
        status: !runningNow
          ? 'stopped'
          : info?.bootCompleted === true || matched?.state === 'device'
            ? 'running'
            : matched === undefined
              ? 'running'
              : matched?.state === 'offline'
                ? 'offline'
                : 'booting',
        model: info?.model ?? '',
        manufacturer: info?.manufacturer ?? '',
        androidVersion: info?.androidVersion ?? instance.androidVersion ?? '',
        sdkInt: info?.sdkInt ?? 0,
        abi: info?.abi ?? '',
        resolution: info?.resolution ?? '',
        density: info?.density ?? 0,
        apiLevel: info?.sdkInt ?? 0,
        avdName: '',
        image: '',
        androidId: info?.androidId ?? instance.androidId ?? '',
        startable: instance.enabled !== false && instance.startable !== false && !runningNow,
        stoppable: instance.stoppable !== false,
        removable: false,
        wipeable: false,
        actionsDisabledReason: instance.enabled === false
          ? '这个模拟器在设置里被停用了。'
          : runningNow && matched === undefined
            ? `这台模拟器在运行，但 adb 还没连上（${address}）；点「连接」或在工具里用 android_adb connect ${address}。`
            : (instance.controlNote ?? ''),
        taskId: '',
        pid: instance.pid ?? 0,
        port: Number(String(address).split(':').pop() ?? 0) || 0,
        logPath: instance.logPath ?? '',
        externalId: instance.id,
        lastSeenAt: Date.now(),
        bootCompleted: info?.bootCompleted === true,
        isEmulator: true,
      })
    }

    // 3. AVD definitions that are not running.
    // An `emulator-*` transport that is not ready yet may belong to a booting
    // AVD we could not name. Treat stopped AVDs as "booting" while such a
    // transport exists so the delete/wipe buttons cannot target a live guest.
    const pendingEmulator = rows.some(row => /^emulator-\d+$/.test(String(row.serial))
      && row.state !== 'device'
      && !consumedSerials.has(row.serial))
    for (const record of report.avds) {
      if (devices.some(device => device.kind === 'avd' && device.avdName === record.name)) continue
      devices.push({
        id: `avd:${record.name}`,
        kind: 'avd',
        provider: 'sdk',
        name: record.displayName,
        serial: '',
        aliases: [record.name],
        status: pendingEmulator ? 'booting' : 'stopped',
        model: record.device,
        manufacturer: record.manufacturer,
        androidVersion: '',
        sdkInt: 0,
        abi: record.abi,
        resolution: record.resolution,
        density: record.density,
        apiLevel: record.apiLevel,
        avdName: record.name,
        image: record.packageId,
        androidId: '',
        startable: !record.imageMissing && !pendingEmulator,
        stoppable: false,
        removable: !pendingEmulator,
        wipeable: !pendingEmulator,
        actionsDisabledReason: record.imageMissing
          ? `系统镜像不在了（${record.imageSysdir || '未配置'}），先安装对应镜像。`
          : pendingEmulator ? '检测到未就绪的模拟器传输，暂时无法确认它是否在运行；等它连上或断开后再操作。' : '',
        taskId: '',
        pid: 0,
        port: 0,
        logPath: '',
        externalId: '',
        lastSeenAt: Date.now(),
        bootCompleted: false,
        isEmulator: true,
      })
    }

    // 4. Anything else that is connected: a phone, a network endpoint, or an
    // emulator this plugin cannot name.
    for (const row of rows) {
      if (consumedSerials.has(row.serial)) continue
      const info = infos[rows.indexOf(row)] ?? {}
      devices.push({
        id: adbDeviceId(row.serial, info),
        kind: 'adb',
        provider: guessProvider(info, undefined),
        name: info.model !== undefined && info.model !== '' ? info.model : row.model || row.serial,
        serial: row.serial,
        aliases: [row.serial, ...(info.androidId ? [info.androidId] : [])],
        status: row.state === 'device'
          ? info.bootCompleted === false ? 'booting' : 'running'
          : row.state === 'unauthorized'
            ? 'unauthorized'
            : 'offline',
        model: info.model ?? row.model ?? '',
        manufacturer: info.manufacturer ?? '',
        androidVersion: info.androidVersion ?? '',
        sdkInt: info.sdkInt ?? 0,
        abi: info.abi ?? '',
        resolution: info.resolution ?? '',
        density: info.density ?? 0,
        apiLevel: info.sdkInt ?? 0,
        avdName: '',
        image: '',
        androidId: info.androidId ?? '',
        startable: false,
        stoppable: false,
        removable: false,
        wipeable: false,
        actionsDisabledReason: '这是设备上的 adb 端点，不是安卓工坊能启动的模拟器。',
        taskId: '',
        pid: 0,
        port: Number(String(row.serial).split(':').pop() ?? 0) || 0,
        logPath: '',
        externalId: '',
        lastSeenAt: Date.now(),
        bootCompleted: info.bootCompleted === true,
        isEmulator: info.isEmulator === true,
      })
    }

    // 5. Merge duplicates that share an android_id. MuMu is the important case:
    // the same guest shows up as `emulator-5554` and as `127.0.0.1:16384`, so the
    // bare adb row is folded into the named record and kept as an alias.
    /** @type {Map<string, any>} */
    const byAndroidId = new Map()
    /** @type {any[]} */
    const merged = []
    for (const device of devices) {
      const key = device.androidId === '' ? '' : device.androidId
      if (key === '') {
        merged.push(device)
        continue
      }
      const primary = byAndroidId.get(key)
      if (primary === undefined) {
        byAndroidId.set(key, device)
        merged.push(device)
        continue
      }
      // A nameless adb row never replaces a named record; it only enriches it.
      if (device.kind === 'adb') {
        primary.aliases = [...new Set([...primary.aliases, device.serial, ...device.aliases])]
        if (primary.serial === '') primary.serial = device.serial
        if (primary.status === 'stopped' && device.status === 'running') primary.status = device.status
        continue
      }
      // A named record replaces an adb row that got there first.
      if (primary.kind === 'adb') {
        const index = merged.indexOf(primary)
        const replaced = { ...device, aliases: [...new Set([...device.aliases, primary.serial, ...primary.aliases])] }
        if (index >= 0) merged[index] = replaced
        else merged.push(replaced)
        byAndroidId.set(key, replaced)
        continue
      }
      // Two named records with the same guest: keep both identities, share aliases.
      primary.aliases = [...new Set([...primary.aliases, device.serial, ...device.aliases])]
      merged.push(device)
    }

    const order = { running: 0, booting: 1, unauthorized: 2, offline: 3, stopped: 4, error: 5 }
    merged.sort((left, right) => {
      const byStatus = (order[left.status] ?? 9) - (order[right.status] ?? 9)
      if (byStatus !== 0) return byStatus
      return String(left.name).localeCompare(String(right.name))
    })

    return {
      at: Date.now(),
      devices: merged,
      avds: report.avds,
      external,
      adbError: adbResult.ok === false ? String(adbResult.error ?? '') : '',
      report,
    }
  }

  return {
    /** Last snapshot without triggering a probe. */
    get() {
      return cached
    },
    /** Force the next snapshot to recompute. */
    refresh() {
      cachedAt = 0
      env.invalidate()
    },
    /**
     * Merge the environment, adb, emulator, and external views.
     * @param {{ refresh?: boolean }} [snapshotOptions]
     */
    async snapshot(snapshotOptions = {}) {
      const now = Date.now()
      if (snapshotOptions.refresh !== true && cached !== undefined && now - cachedAt < SNAPSHOT_TTL_MS) return cached
      if (inFlight !== undefined) return await inFlight
      inFlight = (async () => {
        try {
          cached = await build(snapshotOptions.refresh === true)
          cachedAt = Date.now()
          return cached
        } finally {
          inFlight = undefined
        }
      })()
      return await inFlight
    },
    /**
     * Find one device from an id, serial, or AVD name.
     *
     * The result carries `candidates` when the reference is ambiguous so a tool
     * can tell the model exactly what to choose from.
     *
     * @param {{ id?: string, serial?: string, avd?: string, allowStopped?: boolean, refresh?: boolean }} query
     */
    async resolve(query = {}) {
      const snapshot = await this.snapshot({ refresh: query.refresh === true })
      const devices = snapshot.devices
      const wanted = [
        { value: query.id, match: device => device.id === query.id },
        { value: query.serial, match: device => device.serial === query.serial || device.aliases.includes(query.serial) },
        { value: query.avd, match: device => device.kind === 'avd' && device.avdName.toLowerCase() === String(query.avd).toLowerCase() },
      ].find(entry => typeof entry.value === 'string' && entry.value.trim() !== '')
      if (wanted !== undefined) {
        const found = devices.filter(wanted.match)
        if (found.length === 0) {
          return {
            ok: false,
            error: `没有找到设备「${wanted.value}」。`,
            candidates: devices.map(briefCandidate),
          }
        }
        return { ok: true, device: found[0], candidates: devices.map(briefCandidate) }
      }
      const configured = settings.get().defaults.serial
      if (configured !== '') {
        const found = devices.find(device => device.serial === configured || device.aliases.includes(configured))
        if (found !== undefined) return { ok: true, device: found, candidates: devices.map(briefCandidate) }
      }
      const live = devices.filter(device => device.status === 'running' || device.status === 'booting')
      if (live.length === 1) return { ok: true, device: live[0], candidates: devices.map(briefCandidate) }
      if (live.length === 0) {
        return {
          ok: false,
          error: '现在没有正在运行的安卓设备。先启动一个模拟器（android_emulator action=start），或者连接外部模拟器。',
          candidates: devices.map(briefCandidate),
        }
      }
      return {
        ok: false,
        error: `有 ${live.length} 个设备在运行，请用 serial 指定一个。`,
        candidates: live.map(briefCandidate),
      }
    },
    /** Resolve and require a booted device, for actions that need a live shell. */
    async resolveRunning(query = {}) {
      const result = await this.resolve(query)
      if (result.ok !== true) return result
      if (result.device.status === 'booting') {
        return { ok: false, error: `设备 ${result.device.serial} 还在启动中，稍等或用 android_emulator action=wait 等它启动完成。`, device: result.device }
      }
      if (result.device.status !== 'running') {
        return {
          ok: false,
          error: `设备「${result.device.name}」现在是 ${result.device.status}，不能执行这个操作。`,
          device: result.device,
          candidates: result.candidates,
        }
      }
      return result
    },
  }
}

/** Compact device description used in "which device did you mean" lists. */
export function briefCandidate(device) {
  return `${device.id}${device.serial === '' ? '' : ` (${device.serial})`} — ${device.name} · ${device.status}`
}

/** One-line summary used by tool renderers. */
export function describeDevice(device) {
  const parts = [device.name]
  if (device.serial !== '') parts.push(device.serial)
  parts.push(device.status)
  if (device.androidVersion !== '') parts.push(`Android ${device.androidVersion}`)
  if (device.resolution !== '') parts.push(device.resolution)
  return parts.join(' · ')
}

/**
 * Cheap helper used by tools that only need the adb serial of a running device.
 * Exported here so the tool layer does not reinvent the resolution rules.
 * @param {ReturnType<typeof createDevices>} devices
 * @param {string | undefined} reference
 */
export async function requireSerial(devices, reference) {
  const result = await devices.resolveRunning(reference === undefined || reference === '' ? {} : { serial: reference })
  if (result.ok !== true) {
    const error = new Error(result.error)
    error.code = 'device/unresolved'
    error.candidates = result.candidates ?? []
    throw error
  }
  return result.device.serial
}

/** Best-effort check that a path looks like an APK. */
export function looksLikeApk(target) {
  return typeof target === 'string' && /\.apk$/i.test(target.trim())
}

/** Re-exported so tool code has one import for process smells. */
export { runProcess }
