/**
 * The operations layer: one implementation per user-visible action.
 *
 * Agent tools and the browser page are two callers of the same behaviour, so
 * both go through this module rather than reimplementing "start this device" or
 * "install that APK". Everything here returns a plain object with `ok` and a
 * Chinese `message` on failure — never a thrown Node error.
 *
 * Long actions (booting an emulator, installing a large APK, building) return a
 * `taskId` immediately; the caller decides whether to wait.
 *
 * @module dsh-android-forge/lib/actions
 */

import path from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { clip, firstString, formatBytes, formatDuration, oneLine, sleep } from './util.js'

/** Hardware keys the control panel may send, by adb keycode. */
const PAGE_KEYS = {
  back: 4,
  home: 3,
  recents: 187,
  overview: 187,
  enter: 66,
  delete: 67,
  del: 67,
  power: 26,
  volume_up: 24,
  volume_down: 25,
  menu: 82,
  search: 84,
}

/**
 * @param {{
 *   env: any, settings: any, adb: any, devices: any, tasks: any,
 *   avd: any, emulator: any, external: any, apps: any, inspect: any,
 *   streamer?: any, toolchain?: any,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} services
 */
export function createActions(services) {
  const { env, settings, adb, devices, tasks, avd, emulator, external, apps, inspect } = services
  const streamer = services.streamer
  const toolchain = services.toolchain
  const perf = services.perf
  const signing = services.signing
  const testRunner = services.tests
  const debugBridge = services.debug
  const recorder = services.recorder
  const filesService = services.files
  const touchChannel = services.touch
  const logger = services.logger ?? {}
  /** @type {Map<string, { at: number, path: string, png: Buffer, width: number, height: number }>} */
  const shots = new Map()
  /** Cap on cached screenshots kept for the browser. */
  const MAX_SHOTS = 24

  /** Remember one capture so the page can show it without re-capturing. */
  function rememberShot(deviceId, shot) {
    shots.set(deviceId, { at: Date.now(), path: shot.path, png: shot.png, width: shot.width, height: shot.height })
    while (shots.size > MAX_SHOTS) {
      const oldest = [...shots.entries()].sort((left, right) => left[1].at - right[1].at)[0]
      if (oldest === undefined) break
      shots.delete(oldest[0])
    }
  }

  /** The cached capture for one device id, when fresh enough. */
  function cachedShot(deviceId) {
    const entry = shots.get(deviceId)
    if (entry === undefined) return undefined
    return entry
  }

  /** Uniform failure shape. */
  function fail(message, extra = {}) {
    return { ok: false, message, ...extra }
  }

  /** Resolve a connected device or return an actionable failure. */
  async function pickRunning(reference) {
    const result = await devices.resolveRunning(reference ?? {})
    if (result.ok !== true) return { error: result }
    return { device: result.device }
  }

  /** Start one AVD. */
  async function startAvd(input) {
    const config = settings.get()
    const name = firstString(input.avd, input.name)
    if (name === '') return fail('需要给出 AVD 名称（先用 android_avd action=list 查看）。')
    // Launching a second instance of the same AVD would fight the first one for
    // its data files; report the live one instead.
    const [state, snapshot] = await Promise.all([
      emulator.state().catch(() => ({ emulators: [] })),
      devices.snapshot().catch(() => ({ devices: [] })),
    ])
    const tracked = (state.emulators ?? []).find(entry => String(entry.avd).toLowerCase() === name.toLowerCase())
    const visible = (snapshot.devices ?? []).find(device => device.kind === 'avd'
      && String(device.avdName).toLowerCase() === name.toLowerCase()
      && (device.status === 'running' || device.status === 'booting'))
    if (tracked !== undefined || visible !== undefined) {
      const serial = tracked?.serial ?? visible?.serial ?? ''
      return {
        ok: true,
        alreadyRunning: true,
        serial,
        avd: name,
        message: `${name} 已经在运行（${serial || '启动中'}），不用再启动一次。`,
      }
    }
    // The emulator runner already owns the boot task (and reports progress its
    // own way); wrapping it in a second task would list every start twice.
    // The emulator rejects snapshot+coldBoot itself; wipeData would silently
    // overwrite the state a snapshot restores, so refuse that combination too.
    if (firstString(input.snapshot) !== '' && input.wipeData === true) {
      return fail('wipeData 和 snapshot 不能一起用：清用户数据会把快照要恢复的状态覆盖掉。')
    }
    const result = await emulator.start({
      avd: name,
      headless: input.headless ?? config.emulator.headless,
      gpu: firstString(input.gpu, config.emulator.gpu) || 'auto',
      port: Number.isFinite(input.port) ? input.port : undefined,
      coldBoot: input.coldBoot === true || config.emulator.coldBoot === true,
      wipeData: input.wipeData === true || config.emulator.wipeOnStart === true,
      extraArgs: config.emulator.extraArgs,
      timeoutMs: Number.isFinite(input.timeoutMs) ? input.timeoutMs : config.emulator.bootTimeoutMs,
      snapshot: firstString(input.snapshot),
      wait: input.wait !== false,
    })
    if (result.ok !== true) {
      return fail(result.message ?? '模拟器启动失败。', { taskId: result.taskId, serial: result.serial ?? '', avd: name })
    }
    if (result.alreadyRunning === true) {
      return { ok: true, alreadyRunning: true, serial: result.serial ?? '', avd: name, message: result.message }
    }
    if (result.booted === true) {
      return {
        ok: true,
        taskId: result.taskId,
        serial: result.serial ?? '',
        avd: name,
        port: result.port ?? 0,
        booted: true,
        waitedMs: result.waitedMs ?? 0,
        message: `模拟器 ${name} 已启动：${result.serial ?? ''}（${formatDuration(result.waitedMs ?? 0)}）。`,
      }
    }
    return {
      ok: true,
      taskId: result.taskId,
      serial: result.serial ?? '',
      avd: name,
      port: result.port ?? 0,
      pending: true,
      message: `正在启动模拟器 ${name}${result.serial ? `（${result.serial}）` : ''}${result.taskId ? `，用 android_task action=wait id=${result.taskId} 等它完成` : ''}。`,
    }
  }

  /** Stop one device (AVD or external instance). */
  async function stopDevice(input) {
    const snapshot = await devices.snapshot()
    const target = String(input.id ?? input.serial ?? '').trim()
    const device = target === ''
      ? undefined
      : snapshot.devices.find(entry => entry.id === target || entry.serial === target || entry.aliases?.includes(target))
    if (device === undefined) {
      return fail(`没有找到设备「${target || '(空)'}」。`, { candidates: snapshot.devices.map(entry => `${entry.id} — ${entry.name}`) })
    }
    if (device.kind === 'avd') {
      const result = await emulator.stop({ avd: device.avdName, serial: device.serial, mode: input.mode === 'shutdown' ? 'shutdown' : 'kill' })
      devices.refresh()
      return { ok: result.ok, message: result.message, serial: device.serial }
    }
    if (device.kind === 'external' && device.externalId !== '') {
      const record = snapshot.external.find(entry => entry.id === device.externalId)
      if (record === undefined) return fail('这个外部模拟器的记录已经失效，重新检测一次。')
      const result = await external.stop(record)
      devices.refresh()
      return { ok: result.ok, message: result.message, serial: device.serial }
    }
    return fail('这是 adb 上的设备端点，安卓工坊不能停止它（可以用 android_adb 执行 adb -s … emu kill）。')
  }

  /** Start (or connect) one external emulator instance. */
  async function startExternal(input) {
    const snapshot = await devices.snapshot()
    const record = snapshot.external.find(entry => entry.id === input.id)
    if (record === undefined) return fail(`没有找到外部模拟器「${input.id ?? ''}」。`)
    const started = await external.start(record)
    if (started.ok !== true) return { ok: false, message: started.message }
    // `external.start` already waits for the adb endpoint; only reconnect when it
    // could not confirm a serial, so a slow start does not cost a second wait.
    let serial = firstString(started.serial)
    let connected = { ok: serial !== '', serial, message: '' }
    if (serial === '') {
      connected = await external.connect(record)
      serial = connected.serial ?? ''
    }
    devices.refresh()
    return {
      ok: connected.ok,
      serial,
      message: connected.ok
        ? `${record.name} 已启动并连上 adb（${serial}）。`
        : `${record.name} 启动成功，但 adb 连接失败：${connected.message}`,
    }
  }

  /** Device actions coming from the browser page. */
  async function deviceAction(body) {
    const action = String(body?.action ?? '')
    switch (action) {
      case 'start': {
        // An external emulator's start button must drive its own manager, not
        // the AVD runner (whose name space is different).
        const rawId = String(body.id ?? '')
        if (rawId.startsWith('ext:')) return await startExternal({ id: rawId.slice(4) })
        return await startAvd({
          avd: body.avd ?? rawId.replace(/^avd:/, ''),
          coldBoot: body.coldBoot === true,
          wipeData: body.wipeData === true,
          snapshot: typeof body.snapshot === 'string' ? body.snapshot : undefined,
          wait: body.wait === true,
        })
      }
      case 'start-cold': {
        const rawId = String(body.id ?? '')
        if (rawId.startsWith('ext:')) return await startExternal({ id: rawId.slice(4) })
        return await startAvd({ avd: body.avd ?? rawId.replace(/^avd:/, ''), coldBoot: true, wait: body.wait === true })
      }
      case 'stop':
        return await stopDevice({ id: body.id, mode: body.mode })
      case 'wipe': {
        const name = String(body.avd ?? body.id ?? '').replace(/^avd:/, '')
        const result = await avd.wipe({ name })
        devices.refresh()
        return result
      }
      case 'delete': {
        const name = String(body.avd ?? body.id ?? '').replace(/^avd:/, '')
        const result = await avd.delete({ name })
        devices.refresh()
        return result
      }
      case 'screenshot': {
        const picked = await pickRunning({ id: body.id })
        if (picked.error !== undefined) return { ok: false, message: picked.error.error, candidates: picked.error.candidates }
        const index = (await devices.snapshot()).devices.findIndex(entry => entry.id === picked.device.id)
        const shot = await inspect.screenshot({ serial: picked.device.serial, saveDir: undefined })
        if (shot.ok !== true) return { ok: false, message: shot.message ?? '截图失败。' }
        rememberShot(body.id ?? picked.device.id, shot)
        return { ok: true, at: Date.now(), width: shot.width, height: shot.height, path: shot.path, index }
      }
      case 'record': {
        if (recorder === undefined) return { ok: false, message: '录制模块不可用。' }
        const picked = await pickRunning({ id: body.id })
        if (picked.error !== undefined) return { ok: false, message: picked.error.error }
        const result = await recorder.record({
          serial: picked.device.serial,
          seconds: body.seconds,
          bitRate: body.bitRate,
          saveDir: typeof body.saveDir === 'string' && body.saveDir !== '' ? body.saveDir : undefined,
        })
        return result
      }
      case 'install': {
        const picked = await pickRunning({ id: body.id })
        if (picked.error !== undefined) return { ok: false, message: picked.error.error }
        const apkPath = String(body.apk ?? '').trim()
        if (apkPath === '') return fail('需要给出 APK 路径。')
        const task = tasks.start({
          kind: 'install',
          title: `安装 ${path.basename(apkPath)}`,
          run: async control => {
            const result = await apps.install(picked.device.serial, apkPath, {
              reinstall: true,
              grant: settings.get().defaults.grantPermissions,
              signal: control.signal,
              onLog: line => control.log(line),
            })
            if (result.ok !== true) throw new Error(result.message)
            return result
          },
        })
        return { ok: true, taskId: task.id, pending: true, message: `正在安装 ${path.basename(apkPath)}，进度见任务日志。` }
      }
      case 'launch': {
        const picked = await pickRunning({ id: body.id })
        if (picked.error !== undefined) return { ok: false, message: picked.error.error }
        const pkg = String(body.package ?? '').trim()
        if (pkg === '') return fail('需要给出包名。')
        const result = await apps.launch(picked.device.serial, pkg, {})
        return { ok: result.ok, message: result.ok ? `已启动 ${result.component}` : result.message }
      }
      case 'stop-app': {
        const picked = await pickRunning({ id: body.id })
        if (picked.error !== undefined) return { ok: false, message: picked.error.error }
        const pkg = String(body.package ?? '').trim()
        if (pkg === '') return fail('需要给出包名。')
        const result = await apps.stop(picked.device.serial, pkg)
        return { ok: result.ok, message: result.ok ? `已停止 ${pkg}` : result.message }
      }
      case 'current': {
        const picked = await pickRunning({ id: body.id })
        if (picked.error !== undefined) return { ok: false, message: picked.error.error }
        const focus = await adb.currentFocus(picked.device.serial)
        // `focus` is "package/activity" (or empty): pages and tools need the
        // bare package too, otherwise they paste an activity name into package
        // fields that only accept package names.
        const text = String(focus ?? '').trim()
        const pkg = text.split('/')[0]
        return {
          ok: true,
          focus: text,
          package: /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/.test(pkg) ? pkg : '',
          component: text,
        }
      }
      default:
        return fail(`不认识的操作「${action}」。`)
    }
  }

  /** Create an AVD from the browser page. */
  async function createAvd(body) {
    const result = await avd.create({
      name: body?.name,
      image: body?.image,
      device: body?.device,
      ramMb: Number.isFinite(body?.ramMb) ? body.ramMb : undefined,
      cores: Number.isFinite(body?.cores) ? body.cores : undefined,
      force: body?.force === true,
    })
    devices.refresh()
    if (result.ok !== true) return result
    if (body?.start === true) {
      const started = await startAvd({ avd: result.name, wait: false })
      if (started.ok !== true) {
        return {
          ...result,
          ok: false,
          message: `${result.message}，但启动失败：${started.message ?? '未知错误'}`,
          taskId: started.taskId,
          startError: true,
        }
      }
      return { ...result, message: `${result.message} ${started.message ?? ''}`.trim(), taskId: started.taskId }
    }
    return result
  }

  /** Connect (or add) an external emulator endpoint. */
  async function connectExternal(body) {
    const address = String(body?.address ?? '').trim()
    if (address === '') {
      const id = String(body?.id ?? '')
      if (id === '') return fail('需要给出外部模拟器 id，或者一个 adb 地址（host:port）。')
      return await startExternal({ id })
    }
    const connected = await adb.connect(address)
    if (connected.ok !== true) return { ok: false, message: `连接 ${address} 失败：${connected.message}` }
    devices.refresh()
    const snapshot = await devices.snapshot({ refresh: true })
    const device = snapshot.devices.find(entry => entry.serial === address || entry.aliases.includes(address))
    return {
      ok: true,
      serial: device?.serial ?? address,
      message: `已连接 ${address}${device === undefined ? '' : `（${device.name} · ${device.status}）`}`,
    }
  }

  /** Run one adb command from the page. */
  async function adbCommand(body) {
    const serial = String(body?.serial ?? '').trim()
    const args = Array.isArray(body?.args) ? body.args.map(String) : String(body?.args ?? '').trim().split(/\s+/).filter(Boolean)
    if (args.length === 0) return fail('需要给出 adb 参数，例如 devices -l。')
    const result = await adb.run(args, { serial: serial === '' ? undefined : serial, timeoutMs: Number.isFinite(body?.timeoutMs) ? body.timeoutMs : 30_000 })
    return {
      ok: result.ok,
      code: result.code,
      stdout: clip(result.stdout, 20_000),
      stderr: clip(result.stderr, 8_000),
      durationMs: result.durationMs,
    }
  }

  /** The frame both the page and `android_env` render. */
  async function state(input = {}) {
    const [snapshot, report] = await Promise.all([
      devices.snapshot({ refresh: input.refresh === true }),
      env.probe({ refresh: input.refresh === true }),
    ])
    const config = settings.get()
    const deviceViews = snapshot.devices.map(device => ({
      id: device.id,
      kind: device.kind,
      provider: device.provider,
      name: device.name,
      serial: device.serial,
      status: device.status,
      model: device.model,
      androidVersion: device.androidVersion,
      sdkInt: device.sdkInt,
      abi: device.abi,
      resolution: device.resolution,
      apiLevel: device.apiLevel,
      avdName: device.avdName,
      image: device.image,
      startable: device.startable,
      stoppable: device.stoppable,
      wipeable: device.wipeable,
      removable: device.removable,
      actionsDisabledReason: device.actionsDisabledReason,
      externalId: device.externalId,
      taskId: device.taskId,
      bootCompleted: device.bootCompleted,
      aliases: device.aliases,
    }))
    const shotsFrame = {}
    for (const [id, entry] of shots) {
      shotsFrame[id] = { at: entry.at, width: entry.width, height: entry.height }
    }
    // Attach the live-stream status to each device so the page can show the fps
    // badge without a second request.
    if (streamer !== undefined) {
      for (const entry of deviceViews) {
        entry.stream = streamer.status(entry.serial)
      }
    }
    return {
      ok: true,
      at: Date.now(),
      settings: config,
      env: {
        sdkDir: report.sdk.dir,
        sdkValid: report.sdk.valid,
        sdkSource: report.sdk.source,
        emulator: {
          installed: report.sdk.emulator.installed,
          version: report.sdk.emulator.version,
          acceleration: report.sdk.emulator.acceleration,
        },
        java: { valid: report.java.valid, home: report.java.home, version: report.java.version },
        gradle: { available: report.gradle.available, version: report.gradle.version, kind: report.gradle.kind },
        androidCli: { available: report.androidCli.available, version: report.androidCli.version },
        tools: report.tools,
        sdk: {
          systemImages: report.sdk.systemImages,
          platforms: report.sdk.platforms.map(platform => ({ id: platform.id, apiLevel: platform.apiLevel })),
          buildTools: report.sdk.buildTools.map(tool => tool.id),
          ndk: report.sdk.ndk,
        },
        avds: report.avds,
        avdHome: report.avdHome,
        capabilities: report.capabilities,
        health: report.health,
      },
      devices: deviceViews,
      external: snapshot.external,
      tasks: tasks.list({ limit: 12 }),
      shots: shotsFrame,
      streams: streamer === undefined ? [] : streamer.list(),
      storage: {
        settingsPath: settings.filePath,
      },
    }
  }

  /** Resolve a device id (or serial) to one that can be driven right now. */
  async function liveDevice(reference) {
    const wanted = String(reference ?? '').trim()
    if (wanted === '') return { ok: false, message: '需要给出设备 id 或 serial。' }
    const snapshot = await devices.snapshot()
    const device = snapshot.devices.find(entry => entry.id === wanted
      || entry.serial === wanted
      || (Array.isArray(entry.aliases) && entry.aliases.includes(wanted)))
    if (device === undefined) return { ok: false, message: `没有找到设备「${wanted}」。` }
    if (device.status === 'booting') {
      return { ok: false, message: `${device.name} 还在启动，等系统起来再操作。`, device }
    }
    if (device.status !== 'running' || device.serial === '') {
      return { ok: false, message: `${device.name} 现在是 ${device.status}，不能操作。`, device }
    }
    return { ok: true, serial: device.serial, device }
  }

  /** Best-effort selector for the field that currently has focus. */
  async function focusedFieldSelector(serial) {
    try {
      const ui = await inspect.ui({ serial, mode: 'flat', maxNodes: 400 })
      if (ui.ok !== true) return ''
      const nodes = Array.isArray(ui.nodes) ? ui.nodes : []
      const candidates = nodes.filter(node => node !== null && typeof node === 'object' && node.editable === true)
      const chosen = candidates.find(node => node.focused === true) ?? candidates[0]
      if (chosen === undefined) return ''
      if (typeof chosen.id === 'string' && chosen.id.includes(':id/')) return `id=${chosen.id}`
      if (typeof chosen.class === 'string' && chosen.class !== '') return `clz=${chosen.class.replace(/^android\.widget\./, '')}`
      return ''
    } catch {
      return ''
    }
  }

  /**
   * One input event from the control panel.
   *
   * Coordinates are device pixels, already mapped by the browser from the
   * displayed (scaled) image.
   */
  async function input(body) {
    const target = await liveDevice(body?.id)
    if (target.ok !== true) return { ok: false, message: target.message }
    const serial = target.serial
    const action = String(body?.action ?? '')
    const number = value => (Number.isFinite(value) ? Math.round(value) : undefined)
    if (action === 'tap') {
      const x = number(body.x)
      const y = number(body.y)
      if (x === undefined || y === undefined) return fail('tap 需要 x、y。')
      const result = await adb.tap(serial, x, y)
      return { ok: result.ok, message: result.ok ? `已点按 (${x}, ${y})。` : oneLine(result.stderr), x, y }
    }
    if (action === 'touch') {
      // Live single-pointer stream over one persistent adb shell. The browser
      // sends DOWN, coalesced MOVEs while the finger moves, then UP; the device
      // follows the pointer instead of replaying a path after the release.
      if (touchChannel === undefined) return fail('实时触控通道不可用（Host 未启用）。')
      const phase = String(body?.phase ?? '')
      const point = { x: number(body.x), y: number(body.y) }
      const pointerId = Number.isFinite(Number(body?.pointerId)) ? Number(body.pointerId) : undefined
      const screen = await deviceScreenSize(target.device)
      if (screen.width <= 0 || screen.height <= 0) return fail('拿不到屏幕尺寸，没法做实时触控。')
      const dimensions = { width: screen.width, height: screen.height }
      const inBounds = p => Number.isFinite(p?.x) && Number.isFinite(p?.y)
        && p.x >= 0 && p.y >= 0 && p.x < dimensions.width && p.y < dimensions.height
      if (!inBounds(point)) return fail(`触控坐标 (${point.x}, ${point.y}) 超出屏幕范围 ${dimensions.width}x${dimensions.height}。`)
      if (phase === 'warm') {
        touchChannel.warm?.(serial, dimensions)
        return { ok: true, message: '' }
      }
      if (phase === 'begin') {
        if (point.x === undefined || point.y === undefined) return fail('touch begin 需要 x、y。')
        const ok = await touchChannel.begin(serial, point, dimensions, pointerId)
        return { ok, message: ok ? '' : '实时触控通道启动失败。', fallback: !ok }
      }
      if (phase === 'move') {
        const points = Array.isArray(body?.points) ? body.points : [point]
        if (!points.every(inBounds)) return fail('移动坐标超出屏幕范围。')
        const ok = await touchChannel.move(serial, points, dimensions, pointerId)
        return { ok, message: ok ? '' : '实时触控通道已关闭。', fallback: !ok }
      }
      if (phase === 'end') {
        const ok = await touchChannel.end(serial, point, dimensions, pointerId)
        return { ok, message: ok ? '' : '实时触控通道已关闭。', fallback: !ok }
      }
      if (phase === 'cancel') {
        const ok = await touchChannel.cancel(serial, dimensions, pointerId)
        return { ok, message: ok ? '' : '实时触控通道已关闭。' }
      }
      return fail(`不认识的 touch 阶段「${phase}」。`)
    }
    if (action === 'pinch') {
      // Two real fingers need scrcpy's multi-pointer injection; adb input has
      // no pointer ids, so there is no useful single-pointer fallback.
      const screen = await deviceScreenSize(target.device)
      if (screen.width <= 0 || screen.height <= 0) return fail('拿不到屏幕尺寸，没法做捏合。')
      const scale = Math.max(0.3, Math.min(3, Number.isFinite(body?.scale) ? Number(body.scale) : 1))
      if (Math.abs(scale - 1) < 0.01) {
        return { ok: false, message: 'pinch 的 scale 需要大于 1（放大）或小于 1（缩小），1 不会产生手势。' }
      }
      const center = {
        x: number(body.x) ?? Math.round(screen.width / 2),
        y: number(body.y) ?? Math.round(screen.height / 2),
      }
      const durationMs = Number.isFinite(body?.durationMs) ? Number(body.durationMs) : 260
      const ok = touchChannel !== undefined && typeof touchChannel.pinch === 'function'
        && await touchChannel.pinch(serial, center, scale, { width: screen.width, height: screen.height }, durationMs)
      return {
        ok: ok === true,
        message: ok === true
          ? `已捏合（scale ${scale.toFixed(2)}）。`
          : '捏合需要 scrcpy 触控通道：先打开右侧画面让它预热，或确认设备允许 shell 注入。',
      }
    }
    if (action === 'swipe') {
      const [x, y, x2, y2] = [body.x, body.y, body.x2, body.y2].map(number)
      if ([x, y, x2, y2].some(value => value === undefined)) return fail('swipe 需要 x、y、x2、y2。')
      const duration = Number.isFinite(body.durationMs) ? Math.max(50, Math.min(5_000, Math.round(body.durationMs))) : 250
      const result = await adb.swipe(serial, x, y, x2, y2, duration)
      return { ok: result.ok, message: result.ok ? `已滑动 (${x}, ${y}) → (${x2}, ${y2})。` : oneLine(result.stderr) }
    }
    if (action === 'long_press') {
      const x = number(body.x)
      const y = number(body.y)
      if (x === undefined || y === undefined) return fail('long_press 需要 x、y。')
      const duration = Number.isFinite(body.durationMs) ? Math.max(300, Math.min(10_000, Math.round(body.durationMs))) : 800
      const result = await adb.swipe(serial, x, y, x, y, duration)
      return { ok: result.ok, message: result.ok ? `已长按 (${x}, ${y}) ${duration}ms。` : oneLine(result.stderr) }
    }
    if (action === 'key') {
      const raw = String(body?.key ?? '').trim().toLowerCase()
      const code = PAGE_KEYS[raw] ?? raw
      if (String(code) === '') return fail('key 需要按键名或键码。')
      const result = await adb.keyEvent(serial, code)
      return { ok: result.ok, message: result.ok ? `已发送按键 ${raw}。` : oneLine(result.stderr) }
    }
    if (action === 'text') {
      const text = String(body?.text ?? '')
      if (text === '') return { ok: false, message: '没有要输入的文本。' }
      if (!/[^\x20-\x7E]/.test(text)) {
        const result = await adb.inputText(serial, text)
        return { ok: result.ok, message: result.ok ? '已输入文本。' : result.message, dropped: result.dropped ?? 0 }
      }
      // Non-ASCII cannot travel through `adb input text`; type it through the
      // Android CLI into the field that has focus.
      if (typeof inspect.cliInput !== 'function') {
        return { ok: false, message: '输入中文需要 Android CLI（cmdline-tools 里的 android.exe），当前不可用。' }
      }
      const selector = typeof body?.selector === 'string' && body.selector.trim() !== ''
        ? body.selector.trim()
        : await focusedFieldSelector(serial)
      if (selector === '') {
        return { ok: false, message: '找不到焦点输入框：先点一下输入框，再点发送；或者在文本里用纯 ASCII。' }
      }
      const result = await inspect.cliInput({ serial, text, selector })
      return { ok: result.ok === true, message: result.message ?? (result.ok ? '已输入文本。' : '输入失败。'), selector }
    }
    if (action === 'double_tap') {
      const x = number(body.x)
      const y = number(body.y)
      if (x === undefined || y === undefined) return fail('double_tap 需要 x、y。')
      const first = await adb.tap(serial, x, y)
      if (first.ok !== true) return { ok: false, message: oneLine(first.stderr) }
      await sleep(120)
      const second = await adb.tap(serial, x, y)
      return { ok: second.ok, message: second.ok ? `已双击 (${x}, ${y})。` : oneLine(second.stderr), x, y }
    }
    if (action === 'gesture') {
      // A finger-like drag: DOWN, several MOVEs, UP as separate `input
      // motionevent` calls. `input swipe` only produces a fling-like gesture and
      // cannot express a slow, precise drag (sliders, drag handles).
      const raw = Array.isArray(body?.points) ? body.points : []
      const points = raw
        .map(entry => [number(entry?.x), number(entry?.y)])
        .filter(pair => pair[0] !== undefined && pair[1] !== undefined)
      if (points.length < 2) return fail('gesture 需要至少两个点（起点和终点）。')
      const capped = points.slice(0, 24)
      const duration = Number.isFinite(body.durationMs) ? Math.max(60, Math.min(5_000, Math.round(body.durationMs))) : 300
      const stepDelay = Math.max(20, Math.floor(duration / Math.max(1, capped.length - 1)))
      const down = await adb.shell(serial, ['input', 'motionevent', 'DOWN', String(capped[0][0]), String(capped[0][1])])
      if (down.ok !== true) {
        // Older builds without `input motionevent`: fall back to a single swipe.
        const [sx, sy] = capped[0]
        const [ex, ey] = capped[capped.length - 1]
        const fallback = await adb.swipe(serial, sx, sy, ex, ey, duration)
        return fallback.ok
          ? { ok: true, message: `已滑动 (${sx}, ${sy}) → (${ex}, ${ey})（设备不支持 motionevent，用了 swipe）。`, points: capped.length }
          : { ok: false, message: oneLine(fallback.stderr) }
      }
      for (let index = 1; index < capped.length - 1; index += 1) {
        await sleep(stepDelay)
        await adb.shell(serial, ['input', 'motionevent', 'MOVE', String(capped[index][0]), String(capped[index][1])])
      }
      await sleep(stepDelay)
      const [lastX, lastY] = capped[capped.length - 1]
      const up = await adb.shell(serial, ['input', 'motionevent', 'UP', String(lastX), String(lastY)])
      return {
        ok: up.ok,
        message: up.ok ? `已按住拖动（${capped.length} 个点，${duration}ms）。` : oneLine(up.stderr),
        points: capped.length,
      }
    }
    if (action === 'scroll') {
      const direction = String(body?.direction ?? 'down')
      if (!['up', 'down', 'left', 'right'].includes(direction)) return fail('scroll 的 direction 只能是 up/down/left/right。')
      const amount = Number.isFinite(body?.amount) ? Math.max(0.05, Math.min(1, body.amount)) : 0.5
      const size = await deviceScreenSize(target.device)
      if (size.width <= 0 || size.height <= 0) return fail('拿不到屏幕尺寸，没法算滚动距离。')
      const centerX = Number.isFinite(body?.x) ? Math.round(body.x) : Math.round(size.width / 2)
      const centerY = Number.isFinite(body?.y) ? Math.round(body.y) : Math.round(size.height / 2)
      // A running scrcpy backend has a real scroll event; an adb swipe is the
      // fallback and needs a duration/distance pair.
      let nativeScroll = false
      if (touchChannel !== undefined && typeof touchChannel.scroll === 'function') {
        nativeScroll = await touchChannel.scroll(serial, direction, amount, { x: centerX, y: centerY }, { width: size.width, height: size.height }) === true
      }
      if (nativeScroll) {
        const label = direction === 'up' ? '上' : direction === 'down' ? '下' : direction === 'left' ? '左' : '右'
        return { ok: true, message: `已向${label}滚动。`, native: true }
      }
      const duration = Number.isFinite(body?.durationMs) ? Math.max(80, Math.min(2_000, Math.round(body.durationMs))) : 300
      const horizontal = direction === 'left' || direction === 'right'
      const distance = Math.round((horizontal ? size.width : size.height) * amount * 0.6)
      // `direction` is where the content moves; the finger moves the other way.
      const delta = direction === 'up' || direction === 'left' ? distance : -distance
      const fromX = horizontal ? centerX - Math.round(delta / 2) : centerX
      const fromY = horizontal ? centerY : centerY - Math.round(delta / 2)
      const toX = horizontal ? centerX + Math.round(delta / 2) : centerX
      const toY = horizontal ? centerY : centerY + Math.round(delta / 2)
      const result = await adb.swipe(serial, fromX, fromY, toX, toY, duration)
      return {
        ok: result.ok,
        message: result.ok ? `已向${direction === 'up' ? '上' : direction === 'down' ? '下' : direction === 'left' ? '左' : '右'}滚动 ${distance}px。` : oneLine(result.stderr),
      }
    }
    return fail(`不认识的操作「${action}」。`)
  }

  /** Screen size for a device, in the same space taps and captures use. */
  async function deviceScreenSize(device) {
    const width = Number(device?.width) || 0
    const height = Number(device?.height) || 0
    if (width > 0 && height > 0) return { width, height, source: 'device' }
    if (streamer !== undefined && typeof device?.serial === 'string') {
      const frame = streamer.frame(device.serial)
      if (frame !== undefined && frame.width > 0 && frame.height > 0) {
        return { width: frame.width, height: frame.height, source: 'stream' }
      }
    }
    const resolution = String(device?.resolution ?? '')
    const match = /^(\d{3,5})x(\d{3,5})$/.exec(resolution)
    if (match !== null) return { width: Number(match[1]), height: Number(match[2]), source: 'resolution' }
    return { width: 0, height: 0, source: '' }
  }

  /**
   * Clickable boxes for the overlay drawn on top of the live picture.
   * Coordinates are device pixels, same space as {@link input}.
   */
  async function uiBoxes(body) {
    const target = await liveDevice(body?.id)
    if (target.ok !== true) return { ok: false, message: target.message }
    const wantsTree = body?.tree === true
    const result = await inspect.ui({
      serial: target.serial,
      mode: wantsTree ? 'tree' : 'flat',
      clickableOnly: body?.all !== true,
      maxNodes: Number.isFinite(body?.maxNodes) ? body.maxNodes : 300,
    })
    if (result.ok !== true) return { ok: false, message: result.message ?? '拿不到界面结构。' }
    const screen = result.screen ?? { width: 0, height: 0 }
    /** Turn one node into the flat shape the overlay and inspector use. */
    const toBox = (node, path) => ({
      label: node.text !== '' ? node.text : node.desc !== '' ? node.desc : node.id !== '' ? node.id : (node.class ?? '').split('.').pop() ?? '',
      text: node.text ?? '',
      desc: node.desc ?? '',
      id: node.id ?? '',
      class: node.class ?? '',
      clickable: node.clickable === true,
      scrollable: node.scrollable === true,
      editable: node.editable === true,
      focusable: node.focusable === true,
      enabled: node.enabled !== false,
      x: node.center?.x ?? 0,
      y: node.center?.y ?? 0,
      bounds: node.bounds,
      path,
    })
    /** Walk the tree, assigning a stable path like "0/2/1". */
    const flatten = (windows, accept) => {
      const out = []
      const walk = (node, parentPath) => {
        const path = parentPath === '' ? String(out.length) : parentPath
        if (accept(node)) out.push(toBox(node, path))
        const children = Array.isArray(node.children) ? node.children : []
        children.forEach((child, index) => walk(child, `${path}/${index}`))
      }
      for (const window of windows ?? []) walk(window, '')
      return out
    }
    if (!wantsTree) {
      const nodes = Array.isArray(result.nodes) ? result.nodes : []
      const boxes = nodes
        .filter(node => node !== null && typeof node === 'object' && node.bounds !== undefined && node.center !== undefined)
        .map((node, index) => toBox(node, String(index)))
      return { ok: true, width: screen.width ?? 0, height: screen.height ?? 0, nodes: boxes, source: result.source ?? '', nodeCount: result.nodeCount ?? boxes.length }
    }
    const accept = body?.all === true
      ? () => true
      : node => node !== null && typeof node === 'object' && (node.clickable === true || node.scrollable === true || node.editable === true)
    const windows = Array.isArray(result.tree?.windows) ? result.tree.windows : []
    const nodes = flatten(windows, accept)
    const treeScreen = result.tree?.screen ?? screen
    return {
      ok: true,
      width: treeScreen.width ?? 0,
      height: treeScreen.height ?? 0,
      nodes,
      tree: result.tree ?? null,
      source: result.source ?? '',
      nodeCount: result.nodeCount ?? nodes.length,
    }
  }

  /** Toolchain management (JDK/Gradle discovery, selection, install). */
  async function toolchainAction(body) {
    if (toolchain === undefined) return { ok: false, message: '工具链管理不可用。' }
    const action = String(body?.action ?? 'state')
    if (action === 'state') return await toolchain.state({ refresh: body?.refresh === true })
    if (action === 'versions') return await toolchain.versions({ refresh: body?.refresh === true })
    if (action === 'install') return await toolchain.install({ kind: body?.kind, version: body?.version })
    if (action === 'remove') return await toolchain.remove({ kind: body?.kind, version: body?.version })
    if (action === 'use') return await toolchain.use({ kind: body?.kind, path: body?.path })
    if (action === 'cancel') return await toolchain.cancel({ taskId: body?.taskId })
    return { ok: false, message: `不认识的操作「${action}」。` }
  }

  /** Performance sampling, monitoring sessions, reports, traces. */
  async function perfAction(body) {
    if (perf === undefined) return { ok: false, message: '性能监测不可用。' }
    const action = String(body?.action ?? 'snapshot')
    if (action === 'snapshot') return await perf.snapshot({ serial: body?.serial, package: body?.package })
    if (action === 'monitor-start') {
      return await perf.startMonitor({
        serial: body?.serial,
        package: body?.package,
        intervalMs: Number.isFinite(body?.intervalMs) ? body.intervalMs : undefined,
        durationMs: Number.isFinite(body?.durationMs) ? body.durationMs : undefined,
        title: typeof body?.title === 'string' ? body.title : undefined,
      })
    }
    if (action === 'monitor-stop') return await perf.stopMonitor({ sessionId: body?.sessionId })
    if (action === 'sessions') return { ok: true, sessions: await perf.sessions() }
    if (action === 'report') return await perf.report({ sessionId: body?.sessionId, saveDir: body?.saveDir })
    if (action === 'compare') return await perf.compare({ baseId: body?.baseId, targetId: body?.targetId })
    if (action === 'trace') {
      return await perf.trace({
        serial: body?.serial,
        package: body?.package,
        seconds: Number.isFinite(body?.seconds) ? body.seconds : undefined,
        outDir: body?.outDir,
        signal: body?.signal,
      })
    }
    if (action === 'heap') {
      return await perf.heap({
        serial: body?.serial,
        package: body?.package,
        outDir: body?.outDir,
        signal: body?.signal,
      })
    }
    if (action === 'method-trace') {
      return await perf.methodTrace({
        serial: body?.serial,
        package: body?.package,
        seconds: Number.isFinite(body?.seconds) ? body.seconds : undefined,
        outDir: body?.outDir,
        signal: body?.signal,
      })
    }
    return { ok: false, message: `不认识的操作「${action}」。` }
  }

  /** Release signing: inspect, create, and verify keystores. */
  async function signingAction(body) {
    if (signing === undefined) return { ok: false, message: '签名模块不可用。' }
    const action = String(body?.action ?? 'current')
    if (action === 'current') return await signing.current()
    if (action === 'generate') {
      const result = await signing.generate({
        path: typeof body?.keystore === 'string' && body.keystore.trim() !== '' ? body.keystore.trim() : undefined,
        alias: typeof body?.alias === 'string' ? body.alias : undefined,
        password: typeof body?.storePassword === 'string' ? body.storePassword : undefined,
        keyPassword: typeof body?.keyPassword === 'string' ? body.keyPassword : undefined,
        validityDays: Number.isFinite(body?.validityDays) ? body.validityDays : undefined,
        dname: typeof body?.dname === 'string' ? body.dname : undefined,
      })
      if (result.ok === true) {
        await settings.update({
          signing: {
            ...settings.get().signing,
            keystore: result.path,
            alias: result.alias,
            ...(typeof body?.storePassword === 'string' && body.storePassword !== '' ? { storePassword: body.storePassword } : {}),
            ...(typeof body?.keyPassword === 'string' && body.keyPassword !== '' ? { keyPassword: body.keyPassword } : {}),
          },
        })
        return { ...result, settings: settings.get().signing }
      }
      return result
    }
    if (action === 'describe') {
      return await signing.describe({
        keystore: typeof body?.keystore === 'string' ? body.keystore : undefined,
        password: typeof body?.storePassword === 'string' ? body.storePassword : undefined,
      })
    }
    return { ok: false, message: `不认识的操作「${action}」。` }
  }

  /** Unit/instrumented test runs and result parsing. */
  async function testAction(body) {
    if (testRunner === undefined) return { ok: false, message: '测试执行器不可用。' }
    const action = String(body?.action ?? 'run')
    if (action === 'run') {
      return await testRunner.runGradleTests({
        projectDir: body?.projectDir,
        mode: body?.mode === 'instrumented' ? 'instrumented' : 'unit',
        filter: typeof body?.filter === 'string' ? body.filter : '',
        timeoutMs: Number.isFinite(body?.timeoutMs) ? body.timeoutMs : undefined,
        extraArgs: Array.isArray(body?.extraArgs) ? body.extraArgs : undefined,
        env: body?.env !== null && typeof body?.env === 'object' ? body.env : undefined,
      })
    }
    if (action === 'am') {
      return await testRunner.amInstrument({
        serial: body?.serial,
        package: body?.package,
        runner: typeof body?.runner === 'string' && body.runner !== '' ? body.runner : undefined,
        filter: typeof body?.filter === 'string' ? body.filter : '',
        timeoutMs: Number.isFinite(body?.timeoutMs) ? body.timeoutMs : undefined,
      })
    }
    if (action === 'results') return { ok: true, ...(await testRunner.results({ projectDir: body?.projectDir })) }
    return { ok: false, message: `不认识的操作「${action}」。` }
  }

  /** JDWP debugging through jdb, and crash-log reading. */
  async function debugAction(body) {
    if (debugBridge === undefined) return { ok: false, message: '调试器不可用。' }
    const action = String(body?.action ?? 'list')
    const sessionId = String(body?.sessionId ?? '')
    const requireSession = () => (sessionId === '' ? { ok: false, message: '需要给出 sessionId（先用 action=attach 或 action=list）。' } : undefined)
    if (action === 'attach' || action === 'start') {
      return await debugBridge.start({
        serial: body?.serial,
        package: body?.package,
        port: Number.isFinite(body?.port) ? body.port : undefined,
        timeoutMs: Number.isFinite(body?.timeoutMs) ? body.timeoutMs : undefined,
      })
    }
    if (action === 'list') {
      const listed = await debugBridge.list()
      return {
        ok: listed?.ok !== false,
        sessions: Array.isArray(listed?.sessions) ? listed.sessions : [],
        count: listed?.count ?? 0,
        max: listed?.max ?? 2,
        jdbPath: debugBridge.jdbPath ?? '',
        message: listed?.message ?? '',
      }
    }
    if (action === 'status') {
      const missing = requireSession()
      if (missing !== undefined) return missing
      return await debugBridge.status({ sessionId })
    }
    if (action === 'stop') {
      const missing = requireSession()
      if (missing !== undefined) return missing
      return await debugBridge.stop({ sessionId })
    }
    if (action === 'crash') return await debugBridge.crashReport({ serial: body?.serial, package: body?.package, lines: body?.lines })
    if (action === 'command') {
      const missing = requireSession()
      if (missing !== undefined) return missing
      return await debugBridge.command({ sessionId, command: body?.command, timeoutMs: Number.isFinite(body?.timeoutMs) ? body.timeoutMs : undefined })
    }
    const missing = requireSession()
    if (missing !== undefined) return missing
    if (action === 'break') return await debugBridge.breakAt(sessionId, body?.location ?? '')
    if (action === 'resume') return await debugBridge.resume(sessionId)
    if (action === 'step-over') return await debugBridge.stepOver(sessionId)
    if (action === 'step-into') return await debugBridge.stepInto(sessionId)
    if (action === 'step-out') return await debugBridge.stepOut(sessionId)
    if (action === 'locals') return await debugBridge.locals(sessionId)
    if (action === 'stack') return await debugBridge.stack(sessionId)
    if (action === 'where') return await debugBridge.where(sessionId)
    if (action === 'threads') return await debugBridge.threads(sessionId)
    if (action === 'print') return await debugBridge.print(sessionId, body?.expression ?? '')
    return { ok: false, message: `不认识的操作「${action}」。` }
  }

  /** Device file manager (browse/read/mkdir/remove/rename/pull/push/upload). */
  async function fileAction(body) {
    if (filesService === undefined) return { ok: false, message: '文件管理不可用。' }
    const action = String(body?.action ?? 'list')
    const target = await liveDevice(body?.id)
    if (target.ok !== true) return { ok: false, message: target.message }
    const serial = target.serial
    if (action === 'list') {
      const listed = await filesService.list({ serial, path: body?.path, showHidden: body?.showHidden !== false })
      // `df -k <subdir>` can miss on FUSE mounts (/sdcard/Download); /sdcard is
      // the same volume, so ask it for the free-space number instead.
      if (listed.ok === true && listed.space?.ok !== true && String(listed.path ?? '') !== '/sdcard') {
        const space = await filesService.space({ serial, path: '/sdcard' })
        if (space.ok === true) listed.space = space
      }
      return listed
    }
    if (action === 'stat') return await filesService.stat({ serial, path: body?.path })
    if (action === 'mkdir') return await filesService.mkdir({ serial, path: body?.path })
    if (action === 'remove') return await filesService.remove({ serial, path: body?.path, recursive: body?.recursive === true })
    if (action === 'rename') return await filesService.rename({ serial, from: body?.from, to: body?.to })
    if (action === 'read') return await filesService.readText({ serial, path: body?.path, maxBytes: body?.maxBytes })
    if (action === 'space') return await filesService.space({ serial, path: body?.path })
    if (action === 'pull') {
      const remote = String(body?.path ?? '').trim()
      const localPath = typeof body?.localPath === 'string' && body.localPath !== ''
        ? body.localPath
        : (typeof body?.saveDir === 'string' && body.saveDir !== '' ? path.join(body.saveDir, path.basename(remote)) : '')
      if (localPath === '') return { ok: false, message: 'pull 需要 localPath 或 saveDir。' }
      return await filesService.pull({ serial, remote, localPath })
    }
    if (action === 'push') {
      return await filesService.push({ serial, local: body?.localPath, remotePath: body?.path })
    }
    if (action === 'upload') {
      const encoded = String(body?.dataBase64 ?? '')
      if (encoded === '') return { ok: false, message: 'upload 需要 dataBase64。' }
      // 16 MiB of bytes is ~22.4M base64 chars; the client's limit is 16 MiB.
      if (encoded.length > 22_400_000) return { ok: false, message: '文件太大：上传上限 16 MB。' }
      const buffer = Buffer.from(encoded, 'base64')
      if (buffer.length === 0) return { ok: false, message: '上传内容是空的。' }
      const rawName = String(body?.name ?? 'upload.bin')
      const name = path.basename(rawName).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_').slice(0, 120) || 'upload.bin'
      const dir = String(body?.path ?? '').trim() || '/sdcard'
      const staged = path.join(await mkdtemp(path.join(tmpdir(), 'forge-upload-')), name)
      try {
        await writeFile(staged, buffer)
        const result = await filesService.push({ serial, local: staged, remotePath: `${dir.replace(/\/+$/, '')}/${name}` })
        return { ...result, name, bytes: buffer.length }
      } finally {
        await rm(path.dirname(staged), { recursive: true, force: true }).catch(() => undefined)
      }
    }
    return { ok: false, message: `不认识的操作「${action}」。` }
  }

  /** Cache entry lookup for the PNG route. */
  function shotFor(deviceId) {
    return cachedShot(deviceId)
  }

  /** Human summary of a file for confirmations. */
  async function describeApk(apkPath) {
    return `${apkPath}（${oneLine(await apkSize(apkPath))}）`
  }

  /** Size of a file on disk, or a dash. */
  async function apkSize(apkPath) {
    try {
      const { stat } = await import('node:fs/promises')
      const info = await stat(apkPath)
      return formatBytes(info.size)
    } catch {
      return '大小未知'
    }
  }

  return {
    state,
    deviceAction,
    createAvd,
    connectExternal,
    startExternal,
    startAvd,
    stopDevice,
    adbCommand,
    liveDevice,
    input,
    uiBoxes,
    toolchainAction,
    perfAction,
    signingAction,
    testAction,
    debugAction,
    fileAction,
    shotFor,
    rememberShot,
    describeApk,
    logger,
  }
}




