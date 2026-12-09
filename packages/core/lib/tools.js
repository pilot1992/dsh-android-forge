/**
 * The agent-facing tools.
 *
 * Every tool is a thin adapter over `lib/actions.js` or one leaf module, so the
 * browser page and the model always act through the same implementation. The
 * interesting work here is presentation: each tool renders a short Chinese
 * summary that tells the model what happened and what to do next, because a
 * tool result is the only thing the model sees.
 *
 * @module dsh-android-forge/lib/tools
 */

import path from 'node:path'
import { cleanJson, clip, formatBytes, formatDuration, oneLine } from './util.js'

/** One text content block. */
function text(value) {
  return [{ type: 'text', text: String(value ?? '') }]
}

/** The session's working directory, falling back to the process directory. */
function workingDirectoryOf(ctx, session) {
  if (session !== undefined && session !== null) {
    try {
      const service = ctx.get('workingDirectory')
      if (service !== undefined && typeof service.get === 'function') {
        const directory = service.get(session)
        if (typeof directory === 'string' && directory !== '') return directory
      }
    } catch {
      /* fall through */
    }
    const cwd = session.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
  }
  return process.cwd()
}

/** Where captures for this session go. */
function shotDirectory(ctx, session, settings) {
  const configured = settings.get().screenshots.dir
  if (configured !== '') return configured
  return path.join(workingDirectoryOf(ctx, session), 'android-forge', 'shots')
}

/** Directory for performance reports and traces (beside the screenshots). */
function perfDirectory(ctx, session) {
  return path.join(workingDirectoryOf(ctx, session), 'android-forge', 'perf')
}

/** Directory for files pulled off a device (beside the screenshots). */
function pullDirectory(ctx, session) {
  return path.join(workingDirectoryOf(ctx, session), 'android-forge', 'files')
}

/** Store a PNG as a Session attachment so the result carries a preview image. */
async function attachPng(ctx, png, name) {
  if (!Buffer.isBuffer(png) || png.length === 0) return undefined
  try {
    const attachments = ctx.get('attachments')
    if (attachments === undefined || typeof attachments.saveImage !== 'function') return undefined
    const limits = attachments.imageLimits
    if (limits !== undefined && png.length > limits.maxImageBytes) return undefined
    const ref = await attachments.saveImage({ data: png, mediaType: 'image/png', name })
    return {
      attachmentId: String(ref.attachmentId),
      mediaType: 'image/png',
      bytes: Number(ref.bytes ?? png.length),
      width: Number(ref.width ?? 0),
      height: Number(ref.height ?? 0),
    }
  } catch {
    return undefined
  }
}

/** Image content block for a stored preview. */
function imageBlock(preview) {
  if (preview === undefined) return []
  return [{
    type: 'image',
    attachment: {
      attachmentId: preview.attachmentId,
      mediaType: preview.mediaType,
      bytes: preview.bytes,
      width: preview.width,
      height: preview.height,
    },
  }]
}

/** The preview object an output schema declares. */
const PREVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    attachmentId: { type: 'string' },
    mediaType: { type: 'string' },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
  },
  required: ['attachmentId'],
}

/** Walk a normalised layout tree and return a flat list of nodes. */
function flattenNodes(tree) {
  const out = []
  const walk = (node, depth) => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, depth)
      return
    }
    if (node.children !== undefined) {
      if (node.bounds !== undefined || node.class !== undefined) out.push({ ...node, depth })
      walk(node.children, depth + 1)
      return
    }
    if (node.bounds !== undefined || node.class !== undefined || node.text !== undefined) {
      out.push({ ...node, depth })
      return
    }
    for (const value of Object.values(node)) {
      if (value !== null && typeof value === 'object') walk(value, depth)
    }
  }
  walk(tree, 0)
  return out
}

/** Match one node against a selector object. */
function matchesSelector(node, selector) {
  const lower = value => String(value ?? '').toLowerCase()
  if (typeof selector.text === 'string' && selector.text !== '' && !lower(node.text).includes(lower(selector.text))) return false
  if (typeof selector.desc === 'string' && selector.desc !== '' && !lower(node.desc).includes(lower(selector.desc))) return false
  if (typeof selector.id === 'string' && selector.id !== '' && !lower(node.id).includes(lower(selector.id))) return false
  if (typeof selector.clazz === 'string' && selector.clazz !== '' && !lower(node.class).includes(lower(selector.clazz))) return false
  return true
}

/** Short label for a node, used in tap confirmations. */
function nodeLabel(node) {
  const parts = []
  if (node.text !== undefined && node.text !== '') parts.push(`"${clip(node.text, 40)}"`)
  if (node.desc !== undefined && node.desc !== '') parts.push(`[${clip(node.desc, 30)}]`)
  if (node.id !== undefined && node.id !== '') parts.push(`#${node.id}`)
  if (parts.length === 0) parts.push(String(node.class ?? '节点').split('.').pop() ?? '节点')
  return parts.join(' ')
}

/**
 * Build every tool definition.
 *
 * @param {{
 *   ctx: any, settings: any, env: any, adb: any, devices: any, tasks: any,
 *   avd: any, emulator: any, external: any, apps: any, inspect: any, sdk: any,
 *   actions: any, gradle: any, quick: any, scaffold: any,
 * }} services
 */
export function createTools(services) {
  const { ctx, settings, env, adb, devices, tasks, avd, emulator, apps, inspect, sdk, actions, gradle, quick, scaffold, signing } = services
  const tools = []

  // ---------------------------------------------------------------- android_env
  tools.push({
    name: 'android_env',
    description: '探测这台电脑的安卓开发环境：SDK 路径、adb、模拟器（含硬件加速状态）、build-tools、平台、系统镜像、JDK、Gradle、新的 android CLI，以及当前可用的 AVD 和已连接设备。第一次做安卓相关任务、构建失败、或者找不到设备时先跑它；返回里的 health.problems 会直接给出缺什么、怎么补。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: '忽略缓存重新探测（刚装完 SDK 组件时用）。' },
        deep: { type: 'boolean', description: '额外真的跑一次 gradle --version（会慢几秒）。' },
        includeDevices: { type: 'boolean', description: '同时列出已连接设备（默认只列 AVD 定义）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          sdk: { type: 'object', additionalProperties: true },
          java: { type: 'object', additionalProperties: true },
          gradle: { type: 'object', additionalProperties: true },
          androidCli: { type: 'object', additionalProperties: true },
          avds: { type: 'array', items: { type: 'object', additionalProperties: true } },
          devices: { type: 'array', items: { type: 'object', additionalProperties: true } },
          health: { type: 'object', additionalProperties: true },
          capabilities: { type: 'object', additionalProperties: true },
          settings: { type: 'object', additionalProperties: true },
        },
        required: ['ok', 'sdk', 'health', 'capabilities'],
      },
      render(_args, value) {
        const lines = []
        const sdk = value.sdk ?? {}
        lines.push(`SDK：${sdk.dir === '' ? '没有找到' : sdk.dir}${sdk.valid ? '' : '（无效）'}${sdk.source === '' ? '' : ` · 来源 ${sdk.source}`}`)
        lines.push(`adb：${sdk.platformTools?.adb === '' || sdk.platformTools?.adb === undefined ? '缺失' : `${sdk.platformTools.adb}${sdk.platformTools.version ? ` (${sdk.platformTools.version})` : ''}`}`)
        if (sdk.emulator?.installed === true) {
          const accel = sdk.emulator.acceleration?.available
          lines.push(`模拟器：${sdk.emulator.path} (${sdk.emulator.version || '版本未知'}) · 加速 ${accel === true ? '可用' : accel === false ? '不可用' : '未知'}${sdk.emulator.acceleration?.detail ? ` · ${sdk.emulator.acceleration.detail}` : ''}`)
        } else {
          lines.push('模拟器：没有安装 emulator 组件')
        }
        lines.push(`JDK：${value.java?.valid ? `${value.java.version || '已找到'} @ ${value.java.home}` : '没有找到'}`)
        lines.push(`Gradle：${value.gradle?.available ? `${value.gradle.version || '已找到'}（${value.gradle.kind}）` : '没有找到（快速构建不需要它）'}`)
        lines.push(`Android CLI：${value.androidCli?.available ? value.androidCli.version || '可用' : '没有找到'}`)
        lines.push(`build-tools：${(sdk.buildTools ?? []).length === 0 ? '无' : (sdk.buildTools ?? []).map(tool => tool.id).join(', ')}`)
        lines.push(`平台：${(sdk.platforms ?? []).length === 0 ? '无' : (sdk.platforms ?? []).map(platform => platform.id).join(', ')}`)
        lines.push(`系统镜像：${(sdk.systemImages ?? []).length === 0 ? '无（创建 AVD 前先装一个）' : (sdk.systemImages ?? []).map(image => image.id).join(', ')}`)
        const avds = value.avds ?? []
        lines.push(`AVD：${avds.length === 0 ? '还没有定义' : avds.map(record => `${record.name}(API ${record.apiLevel || '?'}, ${record.abi || '?'})${record.imageMissing ? ' 缺镜像' : ''}`).join(', ')}`)
        const problems = value.health?.problems ?? []
        if (problems.length === 0) {
          lines.push('健康检查：没有发现问题。')
        } else {
          lines.push('健康检查：')
          for (const problem of problems) lines.push(`- [${problem.level}] ${problem.message} ${problem.fix}`)
        }
        const caps = value.capabilities ?? {}
        lines.push(`能力：${[
          caps.adb ? 'adb' : '',
          caps.emulator ? 'emulator' : '',
          caps.canCreateAvd ? '建 AVD' : '',
          caps.canBootEmulator ? '启动模拟器' : '',
          caps.canBuildQuick ? '快速构建' : '',
          caps.canBuildGradle ? 'Gradle 构建' : '',
        ].filter(Boolean).join(' / ') || '无'}`)
        if (Array.isArray(value.devices)) {
          lines.push('', '设备：')
          for (const device of value.devices) lines.push(`- ${device.id} · ${device.name} · ${device.status}${device.serial === '' ? '' : ` · ${device.serial}`}`)
        }
        return text(lines.join('\n'))
      },
    },
    presentCall() {
      return { card: 'generic', title: '探测安卓环境', kind: 'read' }
    },
    async execute(args, exec) {
      const report = await env.probe({ refresh: args?.refresh === true, deep: args?.deep === true })
      const payload = {
        ok: report.health.level !== 'error',
        sdk: {
          dir: report.sdk.dir,
          source: report.sdk.source,
          valid: report.sdk.valid,
          platformTools: report.sdk.platformTools,
          cmdlineTools: report.sdk.cmdlineTools,
          emulator: report.sdk.emulator,
          buildTools: report.sdk.buildTools,
          platforms: report.sdk.platforms,
          systemImages: report.sdk.systemImages,
          ndk: report.sdk.ndk,
          licenses: report.sdk.licenses,
        },
        java: report.java,
        gradle: report.gradle,
        androidCli: report.androidCli,
        avds: report.avds,
        health: report.health,
        capabilities: report.capabilities,
        settings: {
          toolchain: settings.get().toolchain,
          settingsPath: settings.filePath,
        },
      }
      if (args?.includeDevices === true) {
        const snapshot = await devices.snapshot({ refresh: args?.refresh === true })
        payload.devices = snapshot.devices.map(device => ({
          id: device.id,
          name: device.name,
          serial: device.serial,
          status: device.status,
          provider: device.provider,
          avdName: device.avdName,
        }))
      }
      void exec
      return payload
    },
  })

  // ------------------------------------------------------------ android_devices
  tools.push({
    name: 'android_devices',
    description: '列出安卓设备：已定义的 AVD（含没运行的）、已连接 adb 的设备、以及检测到的第三方模拟器（MuMu、LDPlayer、BlueStacks 等），带状态、Android 版本、分辨率、API。设备状态不明、不知道 serial、或者想确认模拟器有没有起来时用它。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: { type: 'boolean', description: '重新探测环境并刷新 adb 设备列表。' },
        includeStopped: { type: 'boolean', description: '连没在运行的 AVD 一起列（默认 true）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          at: { type: 'integer' },
          devices: { type: 'array', items: { type: 'object', additionalProperties: true } },
          avds: { type: 'array', items: { type: 'object', additionalProperties: true } },
          adbError: { type: 'string' },
        },
        required: ['ok', 'devices'],
      },
      render(_args, value) {
        const devices = value.devices ?? []
        if (devices.length === 0) {
          return text('没有找到任何安卓设备，也没有已定义的 AVD。可以用 android_avd action=create 建一个，或在页面里连接外部模拟器。')
        }
        const lines = [`共 ${devices.length} 个设备：`]
        for (const device of devices) {
          const meta = [
            device.provider,
            device.status,
            device.serial === '' ? '无 serial' : device.serial,
            device.androidVersion === '' ? '' : `Android ${device.androidVersion}`,
            device.abi,
            device.resolution,
          ].filter(Boolean).join(' · ')
          lines.push(`- ${device.id} — ${device.name}（${meta}）${device.actionsDisabledReason ? ` · ${device.actionsDisabledReason}` : ''}`)
        }
        if (typeof value.adbError === 'string' && value.adbError !== '') lines.push('', `adb 报告：${value.adbError}`)
        return text(lines.join('\n'))
      },
    },
    presentCall() {
      return { card: 'generic', title: '列出安卓设备', kind: 'read' }
    },
    async execute(args) {
      const snapshot = await devices.snapshot({ refresh: args?.refresh === true })
      const includeStopped = args?.includeStopped !== false
      const list = includeStopped ? snapshot.devices : snapshot.devices.filter(device => device.status !== 'stopped')
      return {
        ok: true,
        at: snapshot.at,
        devices: list.map(device => ({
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
          actionsDisabledReason: device.actionsDisabledReason ?? '',
          bootCompleted: device.bootCompleted === true,
          externalId: device.externalId ?? '',
        })),
        avds: snapshot.avds.map(record => ({
          name: record.name,
          apiLevel: record.apiLevel,
          abi: record.abi,
          image: record.packageId,
          imageMissing: record.imageMissing,
          path: record.path,
        })),
        adbError: snapshot.adbError,
      }
    },
  })

  // ---------------------------------------------------------------- android_avd
  tools.push({
    name: 'android_avd',
    description: '管理 AVD（安卓虚拟设备定义）：列出现有 AVD、列出可用的系统镜像和设备配置、从系统镜像创建新 AVD、删除 AVD、清除用户数据，以及查看/修改 AVD 的硬件参数（内存、堆、摄像头、GPS、键盘、传感器、分辨率、data 分区等，必须停止时改，重启生效）。创建前先用 action=images 看有没有装镜像；没有就先 android_sdk action=install 装一个。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'images', 'profiles', 'create', 'delete', 'wipe', 'config', 'config-set'],
          description: 'list 列出 AVD；images 列出已安装的系统镜像；profiles 列出 avdmanager 的设备配置；create 创建；delete 删除；wipe 清除用户数据（必须处于停止状态）；config 看硬件参数；config-set 改硬件参数。',
        },
        name: { type: 'string', description: 'AVD 名称（create/delete/wipe 用），只允许字母数字和 . _ -。' },
        image: { type: 'string', description: '系统镜像：可以是 system-images;android-35;google_apis;x86_64 这样的包名，也可以是 android-35;google_apis;x86_64 或只写 android-35（用第一个匹配的 x86_64 镜像）。' },
        device: { type: 'string', description: '设备配置（avdmanager list device 里的 id 或名字），例如 medium_phone、pixel_7。省略用默认手机配置。' },
        ramMb: { type: 'integer', description: '内存大小 MB，省略用镜像默认。' },
        cores: { type: 'integer', description: 'CPU 核数，省略用默认。' },
        force: { type: 'boolean', description: '同名 AVD 已存在时覆盖（会丢数据）。' },
        start: { type: 'boolean', description: '创建完成后立刻启动它。' },
        wait: { type: 'boolean', description: 'start=true 时是否等它启动完成（默认 false，后台任务）。' },
        config: {
          type: 'object',
          additionalProperties: true,
          description: 'config-set 要改的键值，例如 {"hw.ramSize":4096,"hw.camera.back":"webcam0"}。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          name: { type: 'string' },
          path: { type: 'string' },
          avds: { type: 'array', items: { type: 'object', additionalProperties: true } },
          images: { type: 'array', items: { type: 'object', additionalProperties: true } },
          profiles: { type: 'array', items: { type: 'object', additionalProperties: true } },
          taskId: { type: 'string' },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        const lines = []
        if (action === 'list') {
          const list = value.avds ?? []
          if (list.length === 0) return text('还没有任何 AVD。用 android_avd action=create 建一个（先确认 android_avd action=images 有镜像）。')
          lines.push(`共 ${list.length} 个 AVD：`)
          for (const record of list) {
            const state = record.booting === true ? ' · 启动中' : record.running === true ? ' · 运行中' : ''
            lines.push(`- ${record.name}：API ${record.apiLevel || '?'} · ${record.abi || '?'} · ${record.resolution || '分辨率未知'}${record.imageMissing ? ' · 系统镜像不在了' : ''}${state}`)
          }
          return text(lines.join('\n'))
        }
        if (action === 'images') {
          const list = value.images ?? []
          if (list.length === 0) return text('没有已安装的系统镜像。用 android_sdk action=install packages=["system-images;android-35;google_apis;x86_64"] 装一个。')
          lines.push(`已安装 ${list.length} 个系统镜像：`)
          for (const image of list) lines.push(`- ${image.packageId}（API ${image.apiLevel} · ${image.tag} · ${image.abi}）`)
          return text(lines.join('\n'))
        }
        if (action === 'profiles') {
          const list = value.profiles ?? []
          lines.push(`可用的设备配置（前 40 个，共 ${list.length} 个）：`)
          for (const profile of list.slice(0, 40)) lines.push(`- ${profile.id}${profile.name === '' ? '' : ` — ${profile.name}`}${profile.tag === '' ? '' : ` [${profile.tag}]`}`)
          return text(lines.join('\n'))
        }
        if (action === 'config') {
          if (value.ok !== true) return text(value.message ?? '读不到 AVD 配置。')
          const editable = Array.isArray(value.editable) ? value.editable : []
          lines.push(`AVD「${value.name ?? ''}」的硬件参数：`)
          for (const field of editable) {
            const current = field.current === undefined ? '（未设置）' : String(field.current)
            const range = field.kind === 'number'
              ? `（${field.min ?? ''}–${field.max ?? ''}）`
              : field.kind === 'enum' && Array.isArray(field.values)
                ? `（${field.values.join(' / ')}）`
                : ''
            lines.push(`- ${field.key}=${current}${range}${field.label ? ` · ${field.label}` : ''}`)
          }
          if (editable.length === 0) lines.push('这台 AVD 没有可编辑的参数。')
          lines.push('', '用 android_avd action=config-set config={"hw.ramSize":4096} 修改（需先停止，重启生效）。')
          return text(lines.join('\n'))
        }
        if (action === 'config-set') {
          lines.push(value.message ?? '已更新。')
          const applied = value.applied ?? {}
          for (const [key, entry] of Object.entries(applied)) {
            const next = entry !== null && typeof entry === 'object' && 'to' in entry ? entry.to : entry
            lines.push(`- ${key} = ${next === undefined ? '' : String(next)}`)
          }
          return text(lines.join('\n'))
        }
        lines.push(value.message ?? (value.ok ? '完成。' : '操作失败。'))
        if (value.name !== undefined && value.path !== undefined && value.path !== '') lines.push(`AVD 目录：${value.path}`)
        return text(lines.join('\n'))
      },
    },
    presentCall(args) {
      const labels = { list: '列出 AVD', images: '列出系统镜像', profiles: '列出设备配置', create: '创建 AVD', delete: '删除 AVD', wipe: '清除 AVD 数据' }
      return { card: 'generic', title: labels[args?.action] ?? 'AVD 操作', kind: args?.action === 'delete' || args?.action === 'wipe' ? 'delete' : 'read' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '')
      if (action === 'list') {
        const report = await env.probe({ refresh: true })
        const snapshot = await devices.snapshot({ refresh: true })
        return {
          action,
          ok: true,
          avds: report.avds.map(record => {
            const live = snapshot.devices.find(device => device.kind === 'avd'
              && String(device.avdName).toLowerCase() === String(record.name).toLowerCase()
              && device.status !== 'stopped')
            return {
              ...record,
              running: live?.status === 'running',
              booting: live?.status === 'booting',
              serial: live?.serial ?? '',
            }
          }),
        }
      }
      if (action === 'images') {
        const report = await env.probe({ refresh: true })
        return { action, ok: true, images: report.sdk.systemImages }
      }
      if (action === 'profiles') {
        const profiles = await avd.deviceProfiles()
        if (!Array.isArray(profiles)) {
          return { action, ok: false, message: profiles?.message ?? '读不到 AVD 设备配置列表。' }
        }
        return { action, ok: true, profiles }
      }
      if (action === 'create') {
        const result = await avd.create({
          name: args?.name,
          image: args?.image,
          device: args?.device,
          ramMb: Number.isFinite(args?.ramMb) ? args.ramMb : undefined,
          cores: Number.isFinite(args?.cores) ? args.cores : undefined,
          force: args?.force === true,
        })
        devices.refresh()
        if (result.ok !== true) return { action, ok: false, message: result.message }
        if (args?.start === true) {
          const started = await actions.startAvd({ avd: result.name, wait: args?.wait === true })
          if (started.ok !== true) {
            return {
              action,
              ok: false,
              name: result.name,
              path: result.path,
              message: `${result.message}，但启动失败：${started.message ?? '未知错误'}`,
            }
          }
          return { action, ok: true, name: result.name, path: result.path, message: `${result.message} ${started.message ?? ''}`.trim(), taskId: started.taskId, serial: started.serial }
        }
        return { action, ok: true, name: result.name, path: result.path, message: result.message }
      }
      if (action === 'delete') {
        const result = await avd.delete({ name: args?.name })
        devices.refresh()
        return { action, ok: result.ok === true, name: String(args?.name ?? ''), message: result.message }
      }
      if (action === 'wipe') {
        const result = await avd.wipe({ name: args?.name })
        devices.refresh()
        return { action, ok: result.ok === true, name: String(args?.name ?? ''), message: result.message }
      }
      if (action === 'config') {
        const result = await avd.config({ name: args?.name })
        return {
          action,
          ok: result.ok === true,
          name: result.name ?? '',
          path: result.path ?? '',
          values: result.values ?? {},
          editable: result.editable ?? [],
          message: result.message ?? '',
        }
      }
      if (action === 'config-set') {
        const changes = typeof args?.config === 'object' && args.config !== null ? args.config : {}
        const result = await avd.updateConfig({ name: args?.name, changes })
        devices.refresh()
        return {
          action,
          ok: result.ok === true,
          name: result.name ?? '',
          applied: result.applied ?? {},
          message: result.message ?? '',
        }
      }
      void exec
      return { action, ok: false, message: `不认识的操作「${action}」。` }
    },
  })

  // ----------------------------------------------------------- android_emulator
  tools.push({
    name: 'android_emulator',
    description: '控制 Google 模拟器进程：启动 AVD（可 headless、冷启动、清数据、从快照启动）、停止、重启、等它启动完成、读启动日志、看当前由安卓工坊启动的模拟器状态，以及管理快照（保存/加载/删除/列出：把已经启动好的系统存下来，下次几秒恢复）。启动是后台任务，默认等到系统起来（可用 wait=false 立刻返回任务号）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'restart', 'wait', 'logs', 'state', 'snapshot-list', 'snapshot-save', 'snapshot-load', 'snapshot-delete'],
          description: 'start 启动；stop 停止；restart 冷重启；wait 等启动完成；logs 看启动日志；state 看已启动的模拟器记录；snapshot-* 管理快照。',
        },
        avd: { type: 'string', description: 'AVD 名称。' },
        serial: { type: 'string', description: '已经运行时的 serial（例如 emulator-5556），stop/wait/logs/快照操作可用。' },
        headless: { type: 'boolean', description: '不显示模拟器窗口（默认用设置里的值）。' },
        coldBoot: { type: 'boolean', description: '冷启动（不加载快照）。' },
        wipeData: { type: 'boolean', description: '启动前清除用户数据（相当于恢复出厂）。' },
        gpu: { type: 'string', enum: ['auto', 'host', 'swiftshader_indirect', 'angle_indirect', 'off'], description: '显卡模式，默认按设置。' },
        port: { type: 'integer', description: '指定控制台端口（默认自动挑一个没被占用的）。' },
        wait: { type: 'boolean', description: 'start 时是否等系统启动完成（默认 true）。' },
        timeoutMs: { type: 'integer', description: '最长等待毫秒数（默认用设置里的启动超时）。' },
        lines: { type: 'integer', description: 'logs 返回多少行，默认 80。' },
        mode: { type: 'string', enum: ['kill', 'shutdown'], description: 'stop 的方式：kill 直接结束（默认），shutdown 请求设备关机。' },
        snapshot: { type: 'string', description: 'start 时从这个快照恢复（例如 quickboot），冷启动与快照互斥。' },
        name: { type: 'string', description: 'snapshot-save/load/delete 的快照名，只允许字母数字和 . _ -。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          serial: { type: 'string' },
          avd: { type: 'string' },
          port: { type: 'integer' },
          booted: { type: 'boolean' },
          waitedMs: { type: 'integer' },
          taskId: { type: 'string' },
          pending: { type: 'boolean' },
          emulators: { type: 'array', items: { type: 'object', additionalProperties: true } },
          logs: { type: 'string' },
          logPath: { type: 'string' },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (action === 'snapshot-list') {
          const items = Array.isArray(value.items) ? value.items : []
          if (items.length === 0) return text(value.message ?? `AVD「${value.name ?? ''}」还没有快照。用 snapshot-save 存一个。`)
          const lines = [`AVD「${value.name ?? ''}」的快照（${items.length} 个）：`]
          for (const item of items) lines.push(`- ${item.name} · ${formatBytes(item.bytes ?? 0)}${item.mtimeMs ? ` · ${new Date(item.mtimeMs).toLocaleString()}` : ''}`)
          lines.push('', '启动时指定 snapshot=<名字> 可几秒恢复；运行中也可以用 snapshot-load 直接切回去。')
          return text(lines.join('\n'))
        }
        if (action.startsWith('snapshot-')) return text(value.message ?? (value.ok ? '完成。' : '操作失败。'))
        if (action === 'state') {
          const list = value.emulators ?? []
          if (list.length === 0) return text('现在没有由安卓工坊启动的模拟器。')
          return text(['由安卓工坊启动的模拟器：', ...list.map(entry => `- ${entry.avd} · ${entry.serial} · pid ${entry.pid} · ${entry.headless ? 'headless' : '有窗口'} · 日志 ${entry.logPath}`)].join('\n'))
        }
        if (action === 'logs') {
          return text(value.logs === '' ? '没有日志。' : `日志（${value.logPath ?? ''}）：\n${value.logs}`)
        }
        if (action === 'start' && value.ok === true) {
          return text(`${value.message ?? '模拟器已启动。'}${value.serial ? `\nserial：${value.serial}` : ''}${value.booted === true ? '\n系统已经启动完成，可以安装应用、截图、点按了。' : ''}`)
        }
        return text(value.message ?? (value.ok ? '完成。' : '操作失败。'))
      },
    },
    presentCall(args) {
      const labels = { start: '启动模拟器', stop: '停止模拟器', restart: '重启模拟器', wait: '等待模拟器启动', logs: '查看模拟器日志', state: '查看模拟器状态', 'snapshot-list': '列出模拟器快照', 'snapshot-save': '保存模拟器快照', 'snapshot-load': '加载模拟器快照', 'snapshot-delete': '删除模拟器快照' }
      return { card: 'generic', title: labels[args?.action] ?? '模拟器操作', kind: 'execute' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '')
      const signal = exec?.signal
      if (action === 'start' || action === 'restart') {
        if (action === 'restart') {
          const stopped = await emulator.stop({ avd: args?.avd, serial: args?.serial, mode: 'kill' })
          if (stopped.ok !== true) return { action, ok: false, message: stopped.message }
        }
        const result = await actions.startAvd({
          avd: args?.avd,
          headless: args?.headless,
          coldBoot: args?.coldBoot === true || action === 'restart',
          wipeData: args?.wipeData === true,
          gpu: args?.gpu,
          port: args?.port,
          snapshot: args?.snapshot,
          timeoutMs: args?.timeoutMs,
          wait: args?.wait !== false,
        })
        return { action, ...result }
      }
      if (action === 'stop') {
        const result = await actions.stopDevice({ id: args?.serial ?? (args?.avd === undefined ? '' : `avd:${args.avd}`), mode: args?.mode })
        return { action, ok: result.ok === true, message: result.message, serial: result.serial ?? '' }
      }
      if (action === 'wait') {
        const result = await emulator.waitReady({ avd: args?.avd, serial: args?.serial, timeoutMs: args?.timeoutMs })
        return { action, ok: result.ok === true, message: result.message, serial: result.serial ?? '', waitedMs: result.waitedMs ?? 0, booted: result.ok === true }
      }
      if (action === 'logs') {
        const result = await emulator.logs({ avd: args?.avd, serial: args?.serial, lines: Number.isFinite(args?.lines) ? args.lines : 80 })
        return { action, ok: result.ok === true, message: result.message ?? '', logs: result.text ?? '', logPath: result.path ?? '' }
      }
      if (action === 'snapshot-list') {
        const result = await emulator.snapshots({ avd: args?.avd, serial: args?.serial })
        return { action, ok: result.ok === true, name: result.name ?? '', items: result.items ?? [], message: result.message ?? '' }
      }
      if (action === 'snapshot-save' || action === 'snapshot-load' || action === 'snapshot-delete') {
        const name = String(args?.name ?? '').trim()
        if (name === '') return { action, ok: false, message: '需要给出快照名 name。' }
        const target = { avd: args?.avd, serial: args?.serial, name }
        const result = action === 'snapshot-save'
          ? await emulator.snapshotSave(target)
          : action === 'snapshot-load'
            ? await emulator.snapshotLoad(target)
            : await emulator.snapshotDelete(target)
        return { action, ok: result.ok === true, name, message: result.message ?? '' }
      }
      if (action === 'state') {
        const state = await emulator.state()
        if (state.ok === false) return { action, ok: false, message: state.message ?? '读不到模拟器状态。' }
        return { action, ok: true, emulators: state.emulators ?? [] }
      }
      void signal
      return { action, ok: false, message: `不认识的操作「${action}」。` }
    },
  })

  // ---------------------------------------------------------------- android_sdk
  tools.push({
    name: 'android_sdk',
    description: '管理 Android SDK 包：列出已安装/可安装的包（android sdk list 或 sdkmanager），安装 emulator、系统镜像、platforms、build-tools 等，删除包，接受许可。安装是后台任务，系统镜像可能有 1-2 GB，用 wait=false 拿到任务号再用 android_task 看进度。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'install', 'remove', 'update', 'licenses'], description: 'list 列包；install 安装；remove 删除；update 更新；licenses 接受许可。' },
        packages: {
          type: 'array',
          items: { type: 'string' },
          description: '包名列表，例如 ["emulator", "system-images;android-35;google_apis;x86_64", "platforms;android-35", "build-tools;35.0.0"]。',
        },
        pattern: { type: 'string', description: 'list 时的过滤模式，例如 system-images* 或 *android-35*。' },
        all: { type: 'boolean', description: 'list 时连未安装的包一起列（会联网刷新索引，慢一些）。' },
        wait: { type: 'boolean', description: 'install 时是否等安装完成（默认 false）。' },
        timeoutMs: { type: 'integer', description: 'install 时最长等待毫秒数。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          source: { type: 'string' },
          installed: { type: 'array', items: { type: 'object', additionalProperties: true } },
          available: { type: 'array', items: { type: 'object', additionalProperties: true } },
          results: { type: 'array', items: { type: 'object', additionalProperties: true } },
          taskId: { type: 'string' },
          pending: { type: 'boolean' },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (action === 'list') {
          const installed = value.installed ?? []
          const available = value.available ?? []
          const lines = [`数据来源：${value.source ?? '未知'}`]
          lines.push(installed.length === 0 ? '已安装：无' : `已安装 ${installed.length} 个：`)
          for (const row of installed.slice(0, 60)) lines.push(`- ${row.id} ${row.version}${row.latest === '' ? '' : `（可更新到 ${row.latest}）`}`)
          if (installed.length > 60) lines.push(`- 另外 ${installed.length - 60} 个…`)
          if (available.length > 0) {
            lines.push('', `可安装（匹配 ${available.length} 个，显示前 30 个）：`)
            for (const row of available.slice(0, 30)) lines.push(`- ${row.id} ${row.version}`)
          }
          return text(lines.join('\n'))
        }
        return text(value.message ?? (value.ok ? '完成。' : '操作失败。'))
      },
    },
    presentCall(args) {
      return { card: 'generic', title: args?.action === 'install' ? '安装 SDK 包' : args?.action === 'remove' ? '删除 SDK 包' : 'SDK 包操作', kind: 'execute' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '')
      if (action === 'list') {
        const result = await sdk.list({ pattern: args?.pattern, all: args?.all === true, refresh: args?.all === true })
        return {
          action,
          ok: result.ok === true,
          message: result.message ?? '',
          source: result.source,
          installed: result.installed,
          available: args?.all === true ? result.available : [],
        }
      }
      if (action === 'install') {
        const result = await sdk.install({ packages: args?.packages, wait: args?.wait === true, timeoutMs: args?.timeoutMs, signal: exec?.signal })
        env.invalidate()
        devices.refresh()
        return { action, ...result }
      }
      if (action === 'remove') {
        const result = await sdk.remove({ packages: args?.packages })
        return { action, ...result }
      }
      if (action === 'update') {
        const result = await sdk.update({ packages: args?.packages, wait: args?.wait === true })
        return { action, ...result }
      }
      if (action === 'licenses') {
        const result = await sdk.licenses({ signal: exec?.signal })
        return { action, ...result }
      }
      return { action, ok: false, message: `不认识的操作「${action}」。` }
    },
  })

  // ---------------------------------------------------------------- android_adb
  tools.push({
    name: 'android_adb',
    description: '直接运行 adb 命令（原样透传参数），例如 devices -l、shell dumpsys battery、install、logcat -d、push。adb 本身能做的事这里都能做；常见操作用 android_app / android_input / android_screen 更方便。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['args'],
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'adb 参数，例如 ["devices","-l"] 或 ["shell","pm","list","packages"]。',
        },
        serial: { type: 'string', description: '指定设备 serial（省略时用默认设备；命令本身含 -s 就别再给）。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 60000。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          code: { type: 'integer' },
          codeKnown: { type: 'boolean' },
          timedOut: { type: 'boolean' },
          cancelled: { type: 'boolean' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          durationMs: { type: 'integer' },
          command: { type: 'string' },
        },
        required: ['ok', 'stdout'],
      },
      render(_args, value) {
        const lines = []
        if (value.command !== undefined) lines.push(`$ adb ${value.command}`)
        if (value.stdin !== undefined && value.stdin !== '') lines.push(`stdin: ${value.stdin}`)
        if (value.stdout !== '') lines.push(value.stdout)
        if (value.stderr !== '') lines.push(`[stderr] ${value.stderr}`)
        if (lines.length === 0) lines.push(value.ok ? '（没有输出）' : 'adb 执行失败。')
        const status = value.codeKnown === false
          ? 'adb 没有正常结束（可能根本没启动）'
          : value.timedOut === true
            ? '超时，进程已终止'
            : value.cancelled === true
              ? '已取消'
              : `退出码 ${value.code ?? '?'}`
        lines.push('', `${status} · ${formatDuration(value.durationMs ?? 0)}`)
        return text(lines.join('\n'))
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `adb ${Array.isArray(args?.args) ? args.args.slice(0, 3).join(' ') : ''}`.trim(), kind: 'execute' }
    },
    async execute(args) {
      const argv = Array.isArray(args?.args) ? args.args.map(String) : []
      if (argv.length === 0) throw new Error('需要给出 adb 参数，例如 args=["devices","-l"]。')
      const result = await adb.run(argv, {
        serial: typeof args?.serial === 'string' && args.serial !== '' ? args.serial : undefined,
        timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : settings.get().defaults.adbTimeoutMs,
      })
      return {
        ok: result.ok,
        code: typeof result.code === 'number' ? result.code : 0,
        codeKnown: typeof result.code === 'number',
        timedOut: result.timedOut === true,
        cancelled: result.cancelled === true,
        stdout: clip(result.stdout, 60_000),
        stderr: clip(result.stderr, 20_000),
        durationMs: result.durationMs,
        command: result.args.join(' '),
      }
    },
  })

  // ---------------------------------------------------------------- android_app
  tools.push({
    name: 'android_app',
    description: '管理设备上的应用：安装 APK、卸载、启动（自动解析 launcher activity）、强制停止、清数据、列出已安装包、看包信息、授予/撤销权限、看当前前台窗口。安装大 APK 是后台任务，可以 wait=true 等完成。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['install', 'uninstall', 'launch', 'stop', 'clear', 'list', 'info', 'current', 'grant', 'revoke'], description: '要做的操作。' },
        serial: { type: 'string', description: '目标设备 serial（省略用默认设备）。' },
        apk: { type: 'string', description: 'install 时的 APK 路径（绝对路径或相对当前工作目录）。' },
        package: { type: 'string', description: '包名（uninstall/launch/stop/clear/info/grant/revoke 用）。' },
        activity: { type: 'string', description: 'launch 时指定 activity（省略自动解析）。' },
        permissions: { type: 'array', items: { type: 'string' }, description: 'grant/revoke 的权限名，例如 ["android.permission.CAMERA"]。' },
        thirdParty: { type: 'boolean', description: 'list 时是否只看第三方应用（默认 true）。' },
        wait: { type: 'boolean', description: 'install 时是否等安装完成（默认 true）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          package: { type: 'string' },
          component: { type: 'string' },
          packages: { type: 'array', items: { type: 'object', additionalProperties: true } },
          info: { type: 'object', additionalProperties: true },
          focus: { type: 'string' },
          taskId: { type: 'string' },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (action === 'list') {
          const list = value.packages ?? []
          if (list.length === 0) return text('没有列出任何包。')
          return text([`共 ${list.length} 个包：`, ...list.slice(0, 80).map(row => `- ${row.package}${row.apkPath === '' ? '' : ` · ${row.apkPath}`}`), ...(list.length > 80 ? [`- 另外 ${list.length - 80} 个…`] : [])].join('\n'))
        }
        if (action === 'info') {
          const info = value.info ?? {}
          return text([
            `包名：${info.package ?? ''}`,
            `版本：${info.versionName ?? ''}（versionCode ${info.versionCode ?? 0}）`,
            `minSdk ${info.minSdk ?? 0} · targetSdk ${info.targetSdk ?? 0}`,
            `APK：${info.apkPath ?? ''}`,
            `安装时间：${info.firstInstallTime ?? ''}`,
            `最近更新：${info.lastUpdateTime ?? ''}`,
            ...(Array.isArray(info.grantedPermissions) && info.grantedPermissions.length > 0 ? [`已授予权限：${info.grantedPermissions.join(', ')}`] : []),
          ].join('\n'))
        }
        if (action === 'current') return text(value.focus === '' ? '拿不到当前焦点窗口。' : `当前前台：${value.focus}`)
        return text(value.message ?? (value.ok ? '完成。' : '操作失败。'))
      },
    },
    presentCall(args) {
      const labels = { install: '安装 APK', uninstall: '卸载应用', launch: '启动应用', stop: '停止应用', clear: '清除应用数据', list: '列出应用', info: '查看应用信息', current: '查看前台应用', grant: '授予权限', revoke: '撤销权限' }
      return { card: 'generic', title: labels[args?.action] ?? '应用操作', kind: args?.action === 'install' || args?.action === 'launch' ? 'execute' : 'read' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '')
      const reference = typeof args?.serial === 'string' && args.serial !== '' ? { serial: args.serial } : {}
      if (action === 'list') {
        const picked = await devices.resolveRunning(reference)
        if (picked.ok !== true) throw new Error(picked.error)
        const result = await adb.listPackages(picked.device.serial, { thirdParty: args?.thirdParty !== false })
        if (result.ok !== true) throw new Error(result.error || '列出应用失败。')
        return { action, ok: true, packages: result.packages }
      }
      if (action === 'install') {
        const apkPath = String(args?.apk ?? '').trim()
        if (apkPath === '') throw new Error('install 需要给出 apk 路径。')
        const resolved = path.isAbsolute(apkPath) ? apkPath : path.resolve(workingDirectoryOf(ctx, exec?.agent?.session), apkPath)
        const picked = await devices.resolveRunning(reference)
        if (picked.ok !== true) throw new Error(picked.error)
        if (args?.wait === false) {
          const task = tasks.start({
            kind: 'install',
            title: `安装 ${path.basename(resolved)}`,
            run: async control => {
              const result = await apps.install(picked.device.serial, resolved, { reinstall: true, grant: settings.get().defaults.grantPermissions, signal: control.signal, onLog: line => control.log(line) })
              if (result.ok !== true) throw new Error(result.message)
              return result
            },
          })
          return { action, ok: true, taskId: task.id, message: `正在后台安装 ${path.basename(resolved)}（任务 ${task.id}）。` }
        }
        const result = await apps.install(picked.device.serial, resolved, {
          reinstall: true,
          grant: settings.get().defaults.grantPermissions,
          signal: exec?.signal,
        })
        return { action, ok: result.ok === true, package: result.package ?? '', message: result.message }
      }
      const pkg = String(args?.package ?? '').trim()
      const picked = await devices.resolveRunning(reference)
      if (picked.ok !== true) throw new Error(picked.error)
      if (action === 'uninstall') {
        const result = await apps.uninstall(picked.device.serial, pkg, { keepData: args?.keepData === true })
        return { action, ok: result.ok === true, message: result.message, package: pkg }
      }
      if (action === 'launch') {
        const result = await apps.launch(picked.device.serial, pkg, { activity: args?.activity, wait: true })
        return { action, ok: result.ok === true, component: result.component ?? '', message: result.ok ? `已启动 ${result.component}` : result.message, package: pkg }
      }
      if (action === 'stop') {
        const result = await apps.stop(picked.device.serial, pkg)
        return { action, ok: result.ok === true, message: result.ok ? `已停止 ${pkg}` : result.message, package: pkg }
      }
      if (action === 'clear') {
        const result = await apps.clear(picked.device.serial, pkg)
        return { action, ok: result.ok === true, message: result.ok ? `已清除 ${pkg} 的数据` : result.message, package: pkg }
      }
      if (action === 'info') {
        const info = await apps.info(picked.device.serial, pkg)
        return { action, ok: info.ok === true, info, message: info.ok === true ? '' : info.error ?? '拿不到包信息。', package: pkg }
      }
      if (action === 'current') {
        const focus = await adb.currentFocus(picked.device.serial)
        return { action, ok: true, focus }
      }
      if (action === 'grant' || action === 'revoke') {
        const permissions = Array.isArray(args?.permissions) ? args.permissions.map(String) : []
        if (permissions.length === 0) throw new Error('grant/revoke 需要 permissions 列表。')
        // `apps.grant`/`apps.revoke` already loop over the list and report each
        // permission; calling grant for both would have made revoke a no-op.
        const result = action === 'grant'
          ? await apps.grant(picked.device.serial, pkg, permissions, { signal: exec?.signal })
          : await apps.revoke(picked.device.serial, pkg, permissions, { signal: exec?.signal })
        return {
          action,
          ok: result.ok === true,
          message: result.message ?? '',
          package: pkg,
          results: Array.isArray(result.results) ? result.results : [],
        }
      }
      return { action, ok: false, message: `不认识的操作「${action}」。` }
    },
  })

  // -------------------------------------------------------------- android_input
  tools.push({
    name: 'android_input',
    description: '在设备上做交互：按坐标点按、滑动、长按、发按键（back/home/enter/数字或键名）、输入文本（ASCII 走 adb，中文要用 selector 走 Android CLI）、按选择器点元素（text/id/desc/class 匹配，自动算坐标）、按截图上的编号点（先 android_screen annotate=true）。touch 是跨调用保留的实时指针流（begin → move* → end），pinch 是双指捏合（需要右侧画面先预热 scrcpy）。先用 android_screen action=ui 看界面再点更稳。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['tap', 'swipe', 'long_press', 'gesture', 'scroll', 'double_tap', 'key', 'text', 'tap_element', 'tap_label', 'touch', 'pinch'], description: '要做的操作；gesture 是逐点拖动（手指轨迹），touch 是实时指针流，pinch 是双指捏合，scroll 按屏幕比例滚动，double_tap 双击。' },
        serial: { type: 'string', description: '目标设备 serial。' },
        x: { type: 'integer', description: 'tap/long_press/swipe/touch/pinch 的 X（pinch 省略用屏幕中心）。' },
        y: { type: 'integer', description: 'tap/long_press/swipe/touch/pinch 的 Y（pinch 省略用屏幕中心）。' },
        x2: { type: 'integer', description: 'swipe 终点 X。' },
        y2: { type: 'integer', description: 'swipe 终点 Y。' },
        durationMs: { type: 'integer', description: 'swipe 时长、长按时长或 pinch 时长（毫秒）。' },
        key: { type: 'string', description: '按键：back / home / enter / delete / volume_up / power 或数字键码。' },
        text: { type: 'string', description: '要输入的文本。纯 ASCII 用 adb（打到当前焦点）；含中文时请同时给 selector，走 Android CLI 的输入。' },
        label: { type: 'string', description: 'tap_label 用：标注截图上的编号，例如 "#3" 或 "3"。' },
        phase: { type: 'string', enum: ['begin', 'move', 'end', 'cancel'], description: 'touch 的阶段：begin 按下、move 移动、end 抬起、cancel 取消。跨调用保持同一个指针。' },
        pointerId: { type: 'integer', description: 'touch 的指针 id，默认通用手指；多指时用不同 id（只有 scrcpy 通道支持多指）。' },
        scale: { type: 'number', description: 'pinch 的缩放：>1 放大（两指分开），<1 缩小（两指靠近），不能是 1。' },
        points: {
          type: 'array',
          description: 'gesture 用的轨迹点，按顺序按下/移动/抬起，至少两个点。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { x: { type: 'integer' }, y: { type: 'integer' } },
            required: ['x', 'y'],
          },
        },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'scroll 的方向。' },
        amount: { type: 'number', description: 'scroll 的幅度（0.05–1，相对屏幕），默认 0.5。' },
        selector: {
          type: 'object',
          additionalProperties: true,
          description: 'tap_element / text 的目标：{text, desc, id, clazz, index}，text/desc/id 是「包含」匹配（不区分大小写），index 取第几个匹配（从 0 开始）。tap_element 还接受 expectText / expectGone：点击后重新读一次界面，验证文字出现/消失。',
          properties: {
            text: { type: 'string' },
            desc: { type: 'string' },
            id: { type: 'string' },
            clazz: { type: 'string' },
            index: { type: 'integer' },
            expectText: { type: 'string', description: '点击后界面里应该出现的文字（包含匹配）。' },
            expectGone: { type: 'string', description: '点击后界面里应该消失的文字（包含匹配）。' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          dropped: { type: 'integer' },
          target: { type: 'string' },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (value.ok !== true) return text(value.message ?? '操作失败。')
        if (action === 'tap_element' || action === 'tap_label') return text(value.message ?? `已点按 ${value.target ?? ''}（${value.x}, ${value.y}）。`)
        if (action === 'text') return text(value.message ?? '已输入文本。')
        return text(value.message ?? `${action} 完成。`)
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `设备交互：${args?.action ?? ''}`, kind: 'execute' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '')
      const reference = typeof args?.serial === 'string' && args.serial !== '' ? { serial: args.serial } : {}
      const picked = await devices.resolveRunning(reference)
      if (picked.ok !== true) throw new Error(picked.error)
      const serial = picked.device.serial
      if (action === 'tap') {
        const x = Number(args?.x)
        const y = Number(args?.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('tap 需要 x 和 y 坐标。')
        const result = await adb.tap(serial, x, y, { signal: exec?.signal })
        return { action, ok: result.ok, message: result.ok ? `已点按 (${Math.round(x)}, ${Math.round(y)})。` : oneLine(result.stderr), x: Math.round(x), y: Math.round(y) }
      }
      if (action === 'long_press') {
        const x = Number(args?.x)
        const y = Number(args?.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('long_press 需要 x 和 y 坐标。')
        const duration = Number.isFinite(args?.durationMs) ? args.durationMs : 800
        const result = await adb.swipe(serial, x, y, x, y, duration, { signal: exec?.signal })
        return { action, ok: result.ok, message: result.ok ? `已长按 (${Math.round(x)}, ${Math.round(y)}) ${duration}ms。` : oneLine(result.stderr), x: Math.round(x), y: Math.round(y) }
      }
      if (action === 'swipe') {
        const values = [args?.x, args?.y, args?.x2, args?.y2].map(Number)
        if (values.some(value => !Number.isFinite(value))) throw new Error('swipe 需要 x/y/x2/y2。')
        const result = await adb.swipe(serial, values[0], values[1], values[2], values[3], Number.isFinite(args?.durationMs) ? args.durationMs : 300, { signal: exec?.signal })
        return { action, ok: result.ok, message: result.ok ? `已滑动 (${values[0]}, ${values[1]}) → (${values[2]}, ${values[3]})。` : oneLine(result.stderr) }
      }
      if (action === 'touch') {
        const phase = String(args?.phase ?? '')
        if (!['begin', 'move', 'end', 'cancel'].includes(phase)) throw new Error('touch 需要 phase=begin/move/end/cancel。')
        const x = Number(args?.x)
        const y = Number(args?.y)
        if (phase !== 'cancel' && (!Number.isFinite(x) || !Number.isFinite(y))) throw new Error('touch 需要 x/y。')
        const result = await actions.input({
          id: picked.device.id,
          action: 'touch',
          phase,
          x: Number.isFinite(x) ? Math.round(x) : undefined,
          y: Number.isFinite(y) ? Math.round(y) : undefined,
          pointerId: Number.isFinite(args?.pointerId) ? args.pointerId : undefined,
        })
        return {
          action,
          ok: result.ok === true,
          message: result.ok === true
            ? (phase === 'begin' ? `已按下 (${Math.round(x)}, ${Math.round(y)})。` : phase === 'move' ? `已移动到 (${Math.round(x)}, ${Math.round(y)})。` : phase === 'end' ? '已抬起。' : '已取消。')
            : (result.message ?? '触控失败。'),
          phase,
          fallback: result.fallback === true,
        }
      }
      if (action === 'pinch') {
        const result = await actions.input({
          id: picked.device.id,
          action: 'pinch',
          x: Number.isFinite(args?.x) ? Math.round(args.x) : undefined,
          y: Number.isFinite(args?.y) ? Math.round(args.y) : undefined,
          scale: Number.isFinite(args?.scale) ? args.scale : 1.6,
          durationMs: Number.isFinite(args?.durationMs) ? args.durationMs : undefined,
        })
        return { action, ok: result.ok === true, message: result.message ?? '' }
      }
      if (action === 'gesture') {
        const result = await actions.input({
          id: picked.device.id,
          action: 'gesture',
          points: Array.isArray(args?.points) ? args.points : [],
          durationMs: Number.isFinite(args?.durationMs) ? args.durationMs : undefined,
        })
        return { action, ok: result.ok === true, message: result.message ?? '', points: result.points ?? 0 }
      }
      if (action === 'scroll') {
        const result = await actions.input({
          id: picked.device.id,
          action: 'scroll',
          direction: String(args?.direction ?? 'down'),
          amount: Number.isFinite(args?.amount) ? args.amount : undefined,
          durationMs: Number.isFinite(args?.durationMs) ? args.durationMs : undefined,
          x: Number.isFinite(args?.x) ? Math.round(args.x) : undefined,
          y: Number.isFinite(args?.y) ? Math.round(args.y) : undefined,
        })
        return { action, ok: result.ok === true, message: result.message ?? '' }
      }
      if (action === 'double_tap') {
        const x = Number(args?.x)
        const y = Number(args?.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('double_tap 需要 x/y。')
        const result = await actions.input({ id: picked.device.id, action: 'double_tap', x: Math.round(x), y: Math.round(y) })
        return { action, ok: result.ok === true, message: result.message ?? '', x: Math.round(x), y: Math.round(y) }
      }
      if (action === 'key') {
        const key = String(args?.key ?? '').trim()
        if (key === '') throw new Error('key 需要按键名或键码。')
        const result = await adb.keyEvent(serial, key, { signal: exec?.signal })
        return { action, ok: result.ok, message: result.ok ? `已发送按键 ${key}。` : oneLine(result.stderr) }
      }
      if (action === 'text') {
        const value = String(args?.text ?? '')
        const selector = typeof args?.selector === 'object' && args.selector !== null ? args.selector : undefined
        // adb can only type ASCII into whatever holds focus; the Android CLI can
        // type any text into a matched field. Use the CLI exactly when it is the
        // only path that can work.
        const nonAscii = /[^\x20-\x7E]/.test(value)
        if (nonAscii && selector !== undefined && typeof inspect.cliInput === 'function') {
          const result = await inspect.cliInput({
            serial,
            text: value,
            selector,
            signal: exec?.signal,
          })
          if (result.ok === true) return { action, ok: true, message: '已通过 Android CLI 输入文本。', dropped: 0 }
          return { action, ok: false, message: result.message ?? 'Android CLI 输入失败。', dropped: 0 }
        }
        const result = await adb.inputText(serial, value, { signal: exec?.signal })
        const dropped = result.dropped ?? 0
        return {
          action,
          ok: result.ok,
          message: result.ok
            ? (dropped > 0 ? `已输入 ASCII 部分（丢弃 ${dropped} 个非 ASCII 字符；要输中文请给 selector，走 Android CLI）。` : '已输入文本。')
            : result.message,
          dropped,
        }
      }
      if (action === 'tap_label') {
        const label = String(args?.label ?? '').trim()
        if (label === '') throw new Error('tap_label 需要 label，例如 "#3"。先 android_screen action=screenshot annotate=true 看编号。')
        if (typeof inspect.resolveLabels !== 'function') throw new Error('当前实现不支持按编号点按。')
        const resolved = await inspect.resolveLabels({ serial, labels: [label], signal: exec?.signal })
        if (resolved.ok !== true) return { action, ok: false, message: resolved.message ?? '解析编号失败。' }
        const hit = (resolved.labels ?? []).find(entry => entry.found === true)
        if (hit === undefined) {
          return { action, ok: false, message: `截图里没有找到编号 ${label}（可能已经变了）。重新截一张带 annotate 的图再试。` }
        }
        const tap = await adb.tap(serial, hit.x, hit.y, { signal: exec?.signal })
        return {
          action,
          ok: tap.ok,
          message: tap.ok ? `已点按 ${label}（${hit.x}, ${hit.y}）。` : oneLine(tap.stderr),
          x: hit.x,
          y: hit.y,
          target: label,
        }
      }
      if (action === 'tap_element') {
        const selector = typeof args?.selector === 'object' && args.selector !== null ? args.selector : {}
        const ui = await inspect.ui({ serial, mode: 'flat', includeOffscreen: true, maxNodes: 4000 })
        if (ui.ok !== true) throw new Error(ui.message ?? '拿不到界面结构。')
        const nodes = Array.isArray(ui.nodes) ? ui.nodes : flattenNodes(ui.tree ?? ui.nodes)
        const matches = nodes.filter(node => matchesSelector(node, selector))
        const index = Number.isFinite(selector.index) ? Math.max(0, Math.trunc(selector.index)) : 0
        const node = matches[index]
        if (node === undefined) {
          throw new Error(`没有找到匹配的元素（匹配 ${matches.length} 个）。先用 android_screen action=ui 看界面上的文字和 id。`)
        }
        const center = node.center ?? { x: 0, y: 0 }
        const result = await adb.tap(serial, center.x, center.y, { signal: exec?.signal })
        const expectText = typeof selector.expectText === 'string' ? selector.expectText.trim() : ''
        const expectGone = typeof selector.expectGone === 'string' ? selector.expectGone.trim() : ''
        if (expectText === '' && expectGone === '') {
          return {
            action,
            ok: result.ok,
            message: result.ok ? `已点按 ${nodeLabel(node)}` : oneLine(result.stderr),
            x: Math.round(center.x),
            y: Math.round(center.y),
            target: nodeLabel(node),
          }
        }
        // A tap is asynchronous for the app; give the frame a moment, then
        // re-read the hierarchy. This turns "tap then check separately" into
        // one tool call without guessing fixed UI text.
        await new Promise(resolve => setTimeout(resolve, 350))
        const after = await inspect.ui({ serial, mode: 'flat', includeOffscreen: false, maxNodes: 4000 })
        const afterNodes = after.ok === true
          ? (Array.isArray(after.nodes) ? after.nodes : flattenNodes(after.tree ?? after.nodes))
          : []
        const haystack = afterNodes.map(item => `${item.text ?? ''} ${item.desc ?? ''} ${item.contentDesc ?? ''}`).join('\n').toLowerCase()
        const textSeen = expectText === '' ? true : haystack.includes(expectText.toLowerCase())
        const goneSeen = expectGone === '' ? true : !haystack.includes(expectGone.toLowerCase())
        const passed = result.ok && after.ok === true && textSeen && goneSeen
        const expectations = []
        if (expectText !== '') expectations.push(`${textSeen ? '出现' : '未出现'}「${expectText}」`)
        if (expectGone !== '') expectations.push(`${goneSeen ? '已消失' : '仍在'}「${expectGone}」`)
        return {
          action,
          ok: passed,
          message: passed
            ? `已点按 ${nodeLabel(node)}，验证通过：${expectations.join('，')}。`
            : `已点按 ${nodeLabel(node)}，但验证失败：${expectations.join('，')}${after.ok === true ? '' : `（界面结构读取失败：${after.message ?? '未知原因'}）`}。`,
          x: Math.round(center.x),
          y: Math.round(center.y),
          target: nodeLabel(node),
          expectation: { expectText, expectGone, textSeen, goneSeen, passed },
        }
      }
      return { action, ok: false, message: `不认识的操作「${action}」。` }
    },
  })

  // ------------------------------------------------------------- android_screen
  tools.push({
    name: 'android_screen',
    description: '看设备画面：截图（工具的截图存到会话工作目录 android-forge/shots/，页面上拍的存到 ~/.dsh/android-forge/shots/；结果里会嵌一张预览图）、导出界面结构（树/扁平/文本大纲，文本大纲带每个元素的点按坐标）、两样都要，或录屏（record，3–180 秒，MP4 存到同一目录）。界面结构是「屏幕上有什么、点哪里」的主要依据。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['screenshot', 'ui', 'both', 'record'], description: '默认 both；record 录屏（3–180 秒，MP4 存到 shots 目录）。' },
        serial: { type: 'string', description: '目标设备 serial。' },
        mode: { type: 'string', enum: ['tree', 'flat', 'text'], description: 'ui 的输出形式，默认 text（给模型看最省事）。' },
        clickableOnly: { type: 'boolean', description: 'ui 只看可点的元素。' },
        includeOffscreen: { type: 'boolean', description: 'ui 连屏幕外/不可见的元素一起列。' },
        includeImage: { type: 'boolean', description: '截图是否嵌进结果（默认 true）。' },
        annotate: { type: 'boolean', description: '截图时让 Android CLI 标注可点区域（需要 android CLI，标注结果里会有编号）。' },
        maxNodes: { type: 'integer', description: 'ui 最多返回多少节点，默认 400。' },
        seconds: { type: 'integer', description: 'record 的录制秒数，3–180，默认 10。' },
        bitRate: { type: 'integer', description: 'record 的码率（bps），默认 8000000。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          serial: { type: 'string' },
          screenshot: {
            type: 'object',
            additionalProperties: true,
            properties: {
              path: { type: 'string' },
              bytes: { type: 'integer' },
              width: { type: 'integer' },
              height: { type: 'integer' },
              preview: PREVIEW_SCHEMA,
            },
          },
          ui: {
            type: 'object',
            additionalProperties: true,
            properties: {
              text: { type: 'string' },
              nodeCount: { type: 'integer' },
              source: { type: 'string' },
              notes: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        const blocks = []
        const lines = []
        const action = value.action ?? args?.action ?? 'both'
        if (action === 'record') {
          if (value.ok !== true) return text(value.message ?? '录制失败。')
          return text(`录屏：${value.path ?? ''}（${formatDuration(value.durationMs ?? 0)}，${formatBytes(value.bytes ?? 0)}，${value.seconds ?? 0} 秒）`)
        }
        const wantsShot = action === 'screenshot' || action === 'both'
        const wantsUi = action === 'ui' || action === 'both'
        if (value.ok !== true && value.message !== '') {
          blocks.push({ type: 'text', text: value.message })
        } else {
          if (wantsShot) {
            if (value.screenshot !== undefined) {
              lines.push(`截图：${value.screenshot.path}（${value.screenshot.width}x${value.screenshot.height}，${formatBytes(value.screenshot.bytes)}）`)
              if (value.screenshot.annotated === true) {
                const labels = Array.isArray(value.screenshot.labels) ? value.screenshot.labels : []
                const sample = labels.slice(0, 10).map(entry => `${entry.label}(${entry.x},${entry.y})`).join(' ')
                lines.push(`这张图上有 ${labels.length} 个编号框${sample === '' ? '' : `：${sample}`}${labels.length > 10 ? ' …' : ''}`)
                lines.push('可以用 android_input action=tap_label label="#3" 直接点；编号是图像识别出来的，可能把一个控件拆成几块。')
              } else if (args?.annotate === true) {
                lines.push(value.screenshot.note ? `没有拿到标注：${value.screenshot.note}` : '没有拿到标注图，这张是普通截图。')
              }
            } else {
              lines.push('截图：失败')
            }
          }
          if (wantsUi && value.ui !== undefined) {
            lines.push(`界面结构：${value.ui.nodeCount ?? 0} 个节点 · 来源 ${value.ui.source ?? ''}`)
            for (const note of value.ui.notes ?? []) lines.push(`注意：${note}`)
            if (value.ui.text !== undefined && value.ui.text !== '') lines.push('', value.ui.text)
          }
        }
        if (lines.length > 0) blocks.unshift({ type: 'text', text: lines.join('\n') })
        if (wantsShot && value.screenshot?.preview !== undefined) blocks.push(...imageBlock(value.screenshot.preview))
        return blocks.length === 0 ? text('没有结果。') : blocks
      },
    },
    presentCall(args) {
      const action = args?.action ?? 'both'
      const labels = { ui: '查看界面结构', record: '录制屏幕', screenshot: '截图', both: '截图和界面结构' }
      return { card: 'generic', title: labels[action] ?? '看设备画面', kind: 'read' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'both')
      const reference = typeof args?.serial === 'string' && args.serial !== '' ? { serial: args.serial } : {}
      const picked = await devices.resolveRunning(reference)
      if (picked.ok !== true) throw new Error(picked.error)
      const serial = picked.device.serial
      /** @type {any} */
      const value = { action, ok: true, serial }
      if (action === 'record') {
        const recorded = await actions.deviceAction({
          action: 'record',
          id: picked.device.id,
          seconds: Number.isFinite(args?.seconds) ? args.seconds : 10,
          bitRate: Number.isFinite(args?.bitRate) ? args.bitRate : undefined,
          saveDir: shotDirectory(ctx, exec?.agent?.session, settings),
        })
        return { action, ok: recorded.ok === true, serial, path: recorded.path ?? '', bytes: recorded.bytes ?? 0, seconds: recorded.seconds ?? 0, durationMs: recorded.durationMs ?? 0, message: recorded.message ?? '' }
      }
      if (action === 'screenshot' || action === 'both') {
        const shot = await inspect.screenshot({
          serial,
          saveDir: shotDirectory(ctx, exec?.agent?.session, settings),
          annotate: args?.annotate === true,
          signal: exec?.signal,
        })
        if (shot.ok !== true) {
          return { action, ok: false, message: shot.message ?? '截图失败。' }
        }
        const preview = args?.includeImage === false ? undefined : await attachPng(ctx, shot.png, path.basename(shot.path))
        const annotated = shot.annotate === true || shot.annotated === true
        const labels = Array.isArray(shot.annotations)
          ? shot.annotations
              .filter(entry => entry !== null && typeof entry === 'object')
              .map(entry => ({
                label: String(entry.label ?? ''),
                x: Math.round(Number(entry.center?.x ?? entry.x ?? 0)) || 0,
                y: Math.round(Number(entry.center?.y ?? entry.y ?? 0)) || 0,
              }))
              .filter(entry => entry.label !== '')
          : []
        value.screenshot = {
          path: shot.path,
          bytes: shot.bytes,
          width: shot.width,
          height: shot.height,
          source: shot.source ?? '',
          ...(args?.annotate === true ? { annotated } : {}),
          ...(labels.length > 0 ? { labels } : {}),
          ...(preview === undefined ? {} : { preview }),
          ...(typeof shot.note === 'string' && shot.note !== '' ? { note: shot.note } : {}),
        }
      }
      if (action === 'ui' || action === 'both') {
        const ui = await inspect.ui({
          serial,
          mode: args?.mode ?? 'text',
          clickableOnly: args?.clickableOnly === true,
          includeOffscreen: args?.includeOffscreen === true,
          maxNodes: Number.isFinite(args?.maxNodes) ? args.maxNodes : 400,
          signal: exec?.signal,
        })
        if (ui.ok !== true) {
          if (action === 'ui') return { action, ok: false, message: ui.message ?? '拿不到界面结构。' }
          value.ui = { text: '', nodeCount: 0, source: '', notes: [ui.message ?? '拿不到界面结构。'] }
        } else {
          value.ui = {
            text: ui.text ?? '',
            nodeCount: ui.nodeCount ?? 0,
            source: ui.source ?? '',
            ...(Array.isArray(ui.notes) ? { notes: ui.notes } : {}),
          }
        }
      }
      return value
    },
  })

  // --------------------------------------------------------------- android_logcat
  tools.push({
    name: 'android_logcat',
    description: '读设备日志（默认 dump 当前缓冲区）：可以按包名、tag、优先级过滤，返回最近 N 行；clear=true 先清空缓冲区再返回。崩溃、网络错误、SDK 报错先看这里。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        serial: { type: 'string', description: '目标设备 serial。' },
        package: { type: 'string', description: '只看这个包进程的日志。' },
        tag: { type: 'string', description: '只看包含这个 tag 的行。' },
        priority: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], description: '最低级别，默认全部。' },
        lines: { type: 'integer', description: '返回最后多少行，默认 300。' },
        clear: { type: 'boolean', description: '先清空缓冲区。' },
        buffer: { type: 'string', enum: ['main', 'system', 'crash', 'all'], description: '日志缓冲区，默认 main。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          lines: { type: 'integer' },
          serial: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['ok', 'text'],
      },
      render(_args, value) {
        if (value.ok !== true) return text(value.message ?? '读日志失败。')
        if (value.text === '') return text('没有日志。')
        return text([`最近 ${value.lines} 行日志（${value.serial}）：`, value.text].join('\n'))
      },
    },
    presentCall() {
      return { card: 'generic', title: '读设备日志', kind: 'read' }
    },
    async execute(args, exec) {
      const reference = typeof args?.serial === 'string' && args.serial !== '' ? { serial: args.serial } : {}
      const picked = await devices.resolveRunning(reference)
      if (picked.ok !== true) throw new Error(picked.error)
      const result = await adb.logcat(picked.device.serial, {
        lines: Number.isFinite(args?.lines) ? args.lines : 300,
        package: args?.package,
        tag: args?.tag,
        priority: args?.priority,
        buffer: args?.buffer ?? 'main',
        clear: args?.clear === true,
        signal: exec?.signal,
      })
      if (result.ok !== true) return { ok: false, text: '', lines: 0, serial: picked.device.serial, message: result.error || '读日志失败。' }
      const textValue = clip(result.text, 120_000)
      return { ok: true, text: textValue, lines: textValue === '' ? 0 : textValue.split(/\r?\n/).length, serial: picked.device.serial }
    },
  })

  // ---------------------------------------------------------------- android_build
  tools.push({
    name: 'android_build',
    description: '构建 APK：action=quick 用 aapt2+javac(+kotlinc)+d8+apksigner 直接编译一个小工程（Java，或 Java+Kotlin 混合；不需要 Gradle，几秒钟出包，适合 agent 快速迭代），可加 install/launch 一步装到设备并启动。Kotlin 第一次构建会自动下载编译器（约 75 MB）。action=gradle 在真实项目里跑 Gradle 任务，同样支持 install/launch。action=scaffold 生成一个能直接跑的最小工程（template=quick/gradle/kotlin）；action=describe 看项目结构和 Gradle 环境。Gradle 需要 Gradle 支持的 JDK（8.x 一般 17/21，本机 JDK 太新会报 Unsupported class file major version，可在设置里指定 Java Home）；同时只能有一个 Gradle 构建在用默认 GRADLE_USER_HOME，并发的第二个会因锁失败。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['quick', 'gradle', 'scaffold', 'describe', 'keystore'], description: 'quick 快速构建；gradle 跑 Gradle；scaffold 生成最小工程；describe 看项目；keystore 生成发布签名用的 keystore。' },
        projectDir: { type: 'string', description: '项目目录（相对当前工作目录或绝对路径）。scaffold 时是输出目录。' },
        template: { type: 'string', enum: ['quick', 'gradle', 'kotlin'], description: 'scaffold 生成哪种工程，默认 quick；kotlin 是同一套 quick 模板的 Kotlin 版（第一次构建会下载 Kotlin 编译器）。' },
        outApk: { type: 'string', description: 'quick 构建的输出 APK 路径，默认 build/out.apk。' },
        mode: { type: 'string', enum: ['debug', 'release'], description: '构建类型，默认 debug。' },
        tasks: { type: 'array', items: { type: 'string' }, description: 'gradle 要跑的任务列表，例如 ["assembleDebug"]；省略用设置里的默认任务。' },
        extraArgs: { type: 'array', items: { type: 'string' }, description: '额外传给 gradle 的参数，例如 ["--stacktrace"]。' },
        packageName: { type: 'string', description: 'scaffold 的包名，例如 com.example.demo。' },
        appName: { type: 'string', description: 'scaffold 的应用名。' },
        minSdk: { type: 'integer', description: '最低 SDK，默认用设置里的值。' },
        targetSdk: { type: 'integer', description: '目标 SDK，默认用设置里的值。' },
        wait: { type: 'boolean', description: '是否等构建完成（默认 true）。' },
        background: { type: 'boolean', description: '等同 wait=false，立刻返回任务号。' },
        timeoutMs: { type: 'integer', description: '构建超时毫秒数。' },
        keystore: { type: 'string', description: 'keystore 路径：构建时用这个签名（省略则用设置里配置的），或 action=keystore 时是输出路径。' },
        alias: { type: 'string', description: 'keystore 的 key alias。' },
        storePassword: { type: 'string', description: 'store 密码（action=keystore 时必填；构建时省略则用设置）。' },
        keyPassword: { type: 'string', description: 'key 密码（省略同 store 密码）。' },
        validityDays: { type: 'integer', description: 'action=keystore 的有效期天数，默认 10000。' },
        dname: { type: 'string', description: 'action=keystore 的证书 DN，默认 CN=Android Forge,O=Android,C=US。' },
        versionCode: { type: 'integer', description: 'scaffold 的 versionCode。' },
        versionName: { type: 'string', description: 'scaffold 的 versionName。' },
        kotlin: { type: 'boolean', description: 'quick 构建是否编译 Kotlin（默认 true）。工程里有 .kt 却传 false 会直接失败，不会静默跳过 Kotlin 代码。' },
        kotlinVersion: { type: 'string', description: 'quick 构建用的 Kotlin 编译器版本（例如 2.1.20），省略用内置目录里的最新稳定版。' },
        install: { type: 'boolean', description: 'quick/gradle 构建成功后直接安装到设备（需要设备在线）。' },
        launch: { type: 'boolean', description: '安装后直接启动（隐含 install=true，quick/gradle 都支持）。' },
        serial: { type: 'string', description: 'install/launch 的目标设备 serial（省略用默认设备）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          apkPath: { type: 'string' },
          apkPaths: { type: 'array', items: { type: 'string' } },
          stages: { type: 'array', items: { type: 'object', additionalProperties: true } },
          durationMs: { type: 'integer' },
          taskId: { type: 'string' },
          output: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          project: { type: 'object', additionalProperties: true },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (action === 'keystore') {
          if (value.ok !== true) return text(value.message ?? '签名生成失败。')
          return text([`已生成签名：${value.keystore ?? ''}`, value.alias ? `alias：${value.alias}` : '', value.message ?? ''].filter(line => line !== '').join('\n'))
        }
        if (action === 'scaffold') {
          if (value.ok !== true) return text(value.message ?? '生成失败。')
          return text([`已生成工程：${value.message ?? ''}`, ...(value.files ?? []).slice(0, 40).map(file => `- ${file}`)].join('\n'))
        }
        if (action === 'describe') {
          const project = value.project ?? {}
          const plugin = Array.isArray(project.androidPlugin)
            ? (project.androidPlugin.length === 0
                ? '未检测到'
                : project.androidPlugin.map(entry => typeof entry === 'string'
                    ? entry
                    : `${entry?.plugin ?? entry?.name ?? 'unknown'}${entry?.version ? ` ${entry.version}` : ''}`).join(', '))
            : (project.androidPlugin || '未检测到')
          const gradleKind = project.gradleKind !== undefined ? `（${project.gradleKind}${project.gradleVersion ? ` ${project.gradleVersion}` : ''}）` : ''
          return text([
            `项目：${project.dir ?? ''}`,
            `Gradle：${project.gradle === '' || project.gradle === undefined ? '未找到' : project.gradle}${gradleKind}`,
            `构建文件：${Array.isArray(project.buildFiles) && project.buildFiles.length > 0 ? project.buildFiles.join(', ') : '无'}`,
            `Android 插件：${plugin}`,
            ...(project.message !== undefined && project.message !== '' ? [`说明：${project.message}`] : []),
          ].join('\n'))
        }
        if (value.ok !== true) return text(value.message ?? '构建失败。')
        const lines = []
        if (value.taskId !== undefined && value.taskId !== '' && (value.apkPath === undefined || value.apkPath === '')) {
          lines.push(`构建已在后台开始（任务 ${value.taskId}），用 android_task action=wait 等它完成。`)
        } else {
          lines.push(`构建成功（${formatDuration(value.durationMs ?? 0)}）`)
          if (value.apkPath !== undefined && value.apkPath !== '') lines.push(`APK：${value.apkPath}`)
        }
        for (const apkPath of value.apkPaths ?? []) lines.push(`APK：${apkPath}`)
        for (const stage of value.stages ?? []) lines.push(`- ${stage.name}：${stage.ok ? 'OK' : '失败'} ${formatDuration(stage.ms ?? 0)}`)
        if (value.install !== undefined) lines.push(`安装：${value.install.ok ? '成功' : '失败'}${value.serial ? `（${value.serial}）` : ''}${value.install.message ? ` · ${value.install.message}` : ''}`)
        if (value.launch !== undefined) lines.push(`启动：${value.launch.ok ? '成功' : '失败'}${value.launch.component ? `（${value.launch.component}）` : ''}${value.launch.message ? ` · ${value.launch.message}` : ''}`)
        if (value.output !== undefined && value.output !== '') lines.push('', clip(value.output, 3000))
        return text(lines.join('\n'))
      },
    },
    presentCall(args) {
      const labels = { quick: '快速构建 APK', gradle: 'Gradle 构建', scaffold: '生成安卓工程', describe: '分析安卓项目' }
      return { card: 'generic', title: labels[args?.action] ?? '构建', kind: 'execute' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '')
      const cwd = workingDirectoryOf(ctx, exec?.agent?.session)
      const projectDir = typeof args?.projectDir === 'string' && args.projectDir.trim() !== ''
        ? (path.isAbsolute(args.projectDir) ? args.projectDir : path.resolve(cwd, args.projectDir))
        : cwd
      const wait = args?.wait !== false && args?.background !== true
      const config = settings.get()
      // Signing material for this build: explicit args win, then settings.
      // `signing.material()` is synchronous in the build component but reaches
      // us through the async component proxy, so await it here.
      const buildSigning = async () => {
        const explicit = typeof args?.keystore === 'string' && args.keystore.trim() !== ''
        if (explicit) {
          const keystore = path.isAbsolute(args.keystore.trim()) ? args.keystore.trim() : path.resolve(cwd, args.keystore.trim())
          const store = typeof args?.storePassword === 'string' ? args.storePassword : ''
          return {
            source: 'args',
            keystore,
            alias: typeof args?.alias === 'string' && args.alias.trim() !== '' ? args.alias.trim() : (config.signing.alias || 'androidforge'),
            storePassword: store,
            keyPassword: typeof args?.keyPassword === 'string' && args.keyPassword !== '' ? args.keyPassword : store,
          }
        }
        if (signing === undefined) return undefined
        const material = await signing.material()
        return material === undefined ? undefined : { source: 'settings', ...material }
      }
      if (action === 'scaffold') {
        const template = args?.template === 'gradle' ? 'gradle' : args?.template === 'kotlin' ? 'kotlin' : 'quick'
        const packageName = String(args?.packageName ?? '').trim() || 'com.example.forgedemo'
        const appName = String(args?.appName ?? '').trim() || 'Forge Demo'
        const result = template === 'gradle'
          ? await scaffold.createGradle({ dir: projectDir, packageName, appName, minSdk: args?.minSdk ?? config.build.minSdk, targetSdk: args?.targetSdk ?? config.build.targetSdk })
          : template === 'kotlin'
            ? await scaffold.createKotlin({ dir: projectDir, packageName, appName, minSdk: args?.minSdk ?? config.build.minSdk, targetSdk: args?.targetSdk ?? config.build.targetSdk })
            : await scaffold.createQuick({ dir: projectDir, packageName, appName, minSdk: args?.minSdk ?? config.build.minSdk, targetSdk: args?.targetSdk ?? config.build.targetSdk })
        return { action, ok: result.ok === true, message: result.ok === true ? `${projectDir}` : result.message ?? '生成失败。', files: result.files ?? [], template }
      }
      if (action === 'describe') {
        const info = await gradle.inspectProject(projectDir)
        return { action, ok: info.ok === true, project: info, message: info.ok === true ? '' : info.message ?? '' }
      }
      if (action === 'keystore') {
        if (signing === undefined) return { action, ok: false, message: '签名模块不可用。' }
        const generated = await signing.generate({
          path: typeof args?.keystore === 'string' && args.keystore.trim() !== ''
            ? (path.isAbsolute(args.keystore) ? args.keystore : path.resolve(cwd, args.keystore))
            : undefined,
          alias: typeof args?.alias === 'string' ? args.alias : undefined,
          password: typeof args?.storePassword === 'string' ? args.storePassword : undefined,
          keyPassword: typeof args?.keyPassword === 'string' ? args.keyPassword : undefined,
          validityDays: Number.isFinite(args?.validityDays) ? args.validityDays : undefined,
          dname: typeof args?.dname === 'string' ? args.dname : undefined,
        })
        if (generated.ok === true) {
          // Remember the keystore so later builds sign with it; passwords are
          // stored only when the caller passed them explicitly.
          await settings.update({
            signing: {
              ...config.signing,
              keystore: generated.path,
              alias: generated.alias,
              ...(typeof args?.storePassword === 'string' && args.storePassword !== '' ? { storePassword: args.storePassword } : {}),
              ...(typeof args?.keyPassword === 'string' && args.keyPassword !== '' ? { keyPassword: args.keyPassword } : {}),
            },
          })
        }
        return { action, ok: generated.ok, keystore: generated.path ?? '', alias: generated.alias ?? '', message: generated.message }
      }
      if (action === 'gradle') {
        const tasksArg = Array.isArray(args?.tasks) ? args.tasks : undefined
        const extraArgs = Array.isArray(args?.extraArgs) ? args.extraArgs : undefined
        const configuredHome = String(config.build.gradleUserHome ?? '')
        const baseEnv = configuredHome === '' ? undefined : { GRADLE_USER_HOME: configuredHome }
        const wantsInstall = args?.install === true || args?.launch === true
        // Resolve the device before a multi-minute Gradle build, not after it.
        let installTarget
        if (wantsInstall) {
          installTarget = await devices.resolveRunning({ serial: String(args?.serial ?? '') })
          if (installTarget.ok !== true) {
            const candidates = Array.isArray(installTarget.candidates) ? installTarget.candidates : []
            return {
              action,
              ok: false,
              message: `没有可用设备可安装：${installTarget.error ?? installTarget.message ?? '没有在线设备'}${candidates.length === 0 ? '' : `\n候选：${candidates.join('；')}`}`,
            }
          }
        }
        let result = await gradle.build({
          projectDir,
          tasks: tasksArg,
          mode: args?.mode === 'release' ? 'release' : 'debug',
          extraArgs,
          signing: await buildSigning(),
          env: baseEnv,
          wait,
          signal: exec?.signal,
          timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : config.build.timeoutMs,
        })
        // A restricted token cannot load Gradle's native libraries from a home
        // outside the workspace (seen on Windows): retry once inside the
        // workspace instead of failing with a cryptic native-platform error.
        const nativeFailure = result.ok !== true
          && /native-platform|Could not initialize native services/i.test(String(result.output ?? ''))
        if (nativeFailure && configuredHome === '' && !(extraArgs ?? []).some(argument => argument.includes('gradle.user.home'))) {
          const fallback = path.join(cwd, 'android-forge', 'gradle-home')
          const retried = await gradle.build({
            projectDir,
            tasks: tasksArg,
            mode: args?.mode === 'release' ? 'release' : 'debug',
            extraArgs,
            signing: await buildSigning(),
            env: { GRADLE_USER_HOME: fallback },
            wait,
            signal: exec?.signal,
            timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : config.build.timeoutMs,
          })
          if (retried.ok === true) {
            return {
              action,
              ...retried,
              message: `${retried.message ?? ''}（默认 Gradle 用户目录加载 native 库失败，已改用 ${fallback}；可在「设置 → 安卓工坊 → 构建」里固定这个目录。）`,
            }
          }
          result = retried
        }
        if (result.ok === true && wantsInstall) {
          const apks = Array.isArray(result.apkPaths) ? result.apkPaths : []
          const apkPath = apks.find(item => !/-androidTest\.apk$/i.test(item)) ?? apks[0] ?? ''
          if (apkPath === '') {
            return { action, ...result, ok: false, install: { ok: false, message: '构建仍在后台运行，还没有可安装的 APK' } }
          }
          const target = installTarget
          const installed = await apps.install(target.device.serial, apkPath, {
            reinstall: true,
            grant: settings.get().defaults.grantPermissions,
            signal: exec?.signal,
          })
          result = {
            ...result,
            serial: target.device.serial,
            install: { ok: installed.ok === true, message: installed.message ?? '', package: installed.package ?? '' },
          }
          if (installed.ok !== true) {
            return { action, ...result, ok: false, message: `构建成功，安装失败：${installed.message ?? '未知错误'}` }
          }
          if (args?.launch === true) {
            if (typeof installed.package !== 'string' || installed.package === '') {
              return { action, ...result, ok: false, message: '安装成功，但没有解析出包名，无法自动启动；请用 android_app action=launch 指定包名。' }
            }
            const launched = await apps.launch(target.device.serial, installed.package, { wait: true })
            result = {
              ...result,
              launch: { ok: launched.ok === true, message: launched.message ?? '', component: launched.component ?? '' },
            }
            if (launched.ok !== true) {
              return { action, ...result, ok: false, message: `安装成功，启动失败：${launched.message ?? '未知错误'}` }
            }
            result.message = `${result.message}\n已安装并启动（${launched.component ?? installed.package}）。`
          } else {
            result.message = `${result.message}\n已安装到 ${target.device.serial}。`
          }
        }
        return { action, ...result }
      }
      if (action === 'quick') {
        const material = await buildSigning()
        // Resolve the install target before building: failing after a full
        // build because two devices are online wastes the build and the caller
        // only gets an error for a loop it could have avoided.
        const wantsInstall = args?.install === true || args?.launch === true
        let installTarget
        if (wantsInstall) {
          installTarget = await devices.resolveRunning({ serial: String(args?.serial ?? '') })
          if (installTarget.ok !== true) {
            const candidates = Array.isArray(installTarget.candidates) ? installTarget.candidates : []
            return {
              action,
              ok: false,
              message: `没有可用设备可安装：${installTarget.error ?? installTarget.message ?? '没有在线设备'}${candidates.length === 0 ? '' : `\n候选：${candidates.join('；')}`}`,
            }
          }
        }
        let result = await quick.build({
          projectDir,
          outApk: typeof args?.outApk === 'string' && args.outApk.trim() !== '' ? (path.isAbsolute(args.outApk) ? args.outApk : path.resolve(projectDir, args.outApk)) : undefined,
          mode: args?.mode === 'release' ? 'release' : 'debug',
          ...(material === undefined ? {} : {
            keystore: material.keystore,
            keystoreAlias: material.alias,
            keystorePass: material.storePassword,
            keyPass: material.keyPassword,
          }),
          minSdk: Number.isFinite(args?.minSdk) ? args.minSdk : config.build.minSdk,
          targetSdk: Number.isFinite(args?.targetSdk) ? args.targetSdk : config.build.targetSdk,
          kotlin: args?.kotlin !== false,
          kotlinVersion: typeof args?.kotlinVersion === 'string' && args.kotlinVersion.trim() !== '' ? args.kotlinVersion.trim() : undefined,
          wait,
          signal: exec?.signal,
        })
        // The thing that makes quick builds useful in a vibe-coding loop is
        // seeing the app: build → install → launch in one call.
        if (result.ok === true && wantsInstall) {
          if (typeof result.apkPath !== 'string' || result.apkPath === '') {
            return {
              action,
              ...result,
              install: { ok: false, message: '构建仍在后台运行，还没有可安装的 APK' },
            }
          }
          const target = installTarget
          const installed = await apps.install(target.device.serial, result.apkPath, {
            reinstall: true,
            grant: true,
            signal: exec?.signal,
          })
          result = {
            ...result,
            serial: target.device.serial,
            install: { ok: installed.ok === true, message: installed.message ?? '' },
          }
          if (installed.ok !== true) {
            return { action, ...result, ok: false, message: `构建成功，安装失败：${installed.message ?? '未知错误'}` }
          }
          if (args?.launch === true) {
            const launched = await apps.launch(target.device.serial, result.packageName, { activity: result.activity })
            result = {
              ...result,
              launch: { ok: launched.ok === true, message: launched.message ?? '', component: launched.component ?? '' },
            }
            if (launched.ok !== true) {
              return { action, ...result, ok: false, message: `安装成功，启动失败：${launched.message ?? '未知错误'}` }
            }
            result.message = `${result.message}\n已安装并启动（${launched.component ?? result.packageName}）。`
          } else {
            result.message = `${result.message}\n已安装到 ${target.device.serial}。`
          }
        }
        return { action, ...result }
      }
      return { action, ok: false, message: `不认识的操作「${action}」。` }
    },
  })

  // ----------------------------------------------------------------- android_task
  tools.push({
    name: 'android_task',
    description: '查看/等待/取消后台任务：安装 SDK 包、启动模拟器、安装 APK、构建这些长操作会返回任务号，用这个工具看进度、等它完成或者取消。也可以列最近的任务。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'wait', 'cancel'], description: '要做的操作。' },
        id: { type: 'string', description: '任务号（get/wait/cancel 必填）。' },
        timeoutMs: { type: 'integer', description: 'wait 最长等多少毫秒，默认 60000。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          task: { type: 'object', additionalProperties: true },
          tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
          message: { type: 'string' },
        },
        required: ['action', 'ok'],
      },
      render(_args, value) {
        if (Array.isArray(value.tasks)) {
          if (value.tasks.length === 0) return text('最近没有任务。')
          return text(['最近的任务：', ...value.tasks.map(task => `- ${task.id} · ${task.title} · ${task.status}${task.percent === null || task.percent === undefined ? '' : ` · ${Math.round(task.percent)}%`}${task.error ? ` · ${task.error}` : ''}`)].join('\n'))
        }
        const task = value.task
        if (task === undefined) return text(value.message ?? '没有这个任务。')
        const lines = [
          `${task.title}（${task.id}）`,
          `状态：${task.status}${task.percent === null || task.percent === undefined ? '' : ` · ${Math.round(task.percent)}%`}${task.message ? ` · ${task.message}` : ''}`,
          `用时：${formatDuration(task.durationMs ?? 0)}`,
        ]
        if (task.error) lines.push(`错误：${task.error}`)
        if (Array.isArray(task.logs) && task.logs.length > 0) {
          lines.push('', '日志：')
          for (const line of task.logs.slice(-40)) lines.push(line)
        }
        return text(lines.join('\n'))
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `任务：${args?.action ?? ''}`, kind: 'read' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'list')
      if (action === 'list') return { action, ok: true, tasks: tasks.list({ limit: 20 }) }
      const id = String(args?.id ?? '')
      if (id === '') return { action, ok: false, message: '需要给出任务 id。' }
      if (action === 'cancel') {
        const cancelled = tasks.cancel(id)
        return { action, ok: cancelled, message: cancelled ? '已请求取消。' : '任务已经结束或不存在。', task: tasks.get(id) }
      }
      if (action === 'wait') {
        const task = await tasks.wait(id, { timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : 60_000, signal: exec?.signal })
        if (task === undefined) return { action, ok: false, message: '没有这个任务。' }
        return { action, ok: task.status === 'succeeded', task, message: task.timedOut === true ? '还在运行（等待超时）。' : '' }
      }
      const task = tasks.get(id)
      if (task === undefined) return { action, ok: false, message: '没有这个任务。' }
      return { action, ok: true, task }
    },
  })

  // ---------------------------------------------------------- android_toolchain
  tools.push({
    name: 'android_toolchain',
    description: '管理构建用的 JDK 与 Gradle：列出本机可用的 JDK / Gradle（含版本、来源、是否适配当前 Gradle）、切换当前使用的那一个、按版本一键下载安装（Adoptium JDK 17/21、services.gradle.org 的 Gradle 稳定版），以及删除插件装出来的工具链。Gradle 构建报 Unsupported class file major version 或找不到合适 JDK 时用它。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['state', 'versions', 'install', 'remove', 'use', 'cancel'], description: 'state 看当前与已检测到的 JDK/Gradle；versions 看可下载的版本；install 下载安装；remove 删除插件装出来的；use 切换；cancel 取消安装任务。' },
        kind: { type: 'string', enum: ['jdk', 'gradle'], description: 'install/remove/use 用：jdk 或 gradle。' },
        version: { type: 'string', description: 'install/remove 的版本，例如 "21"、"8.11.1"（先看 versions）。' },
        path: { type: 'string', description: 'use 的绝对路径：JDK 的 home（含 bin/javac.exe）或 Gradle 的 gradle.bat（也接受 Gradle 根目录）。' },
        taskId: { type: 'string', description: 'cancel 的任务号。' },
        wait: { type: 'boolean', description: 'install 时是否等完成（默认 false；下载有一两百 MB，建议拿 taskId 用 android_task 等）。' },
        refresh: { type: 'boolean', description: 'state/versions 是否忽略缓存重新探测。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          message: { type: 'string' },
          taskId: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = []
        const action = String(args?.action ?? value.action ?? '')
        if (value.ok !== true) return text(value.message ?? '工具链操作失败。')
        if (action === 'versions') {
          const jdks = Array.isArray(value.jdks) ? value.jdks : []
          const gradles = Array.isArray(value.gradles) ? value.gradles : []
          lines.push(`可安装的 JDK（${jdks.length} 个）：`)
          for (const entry of jdks) lines.push(`- JDK ${entry.version} · ${entry.label ?? entry.vendor ?? ''} · ${formatBytes(entry.bytes ?? 0)}`)
          lines.push('', `可安装的 Gradle（${gradles.length} 个）：`)
          for (const entry of gradles) lines.push(`- Gradle ${entry.version} · ${formatBytes(entry.bytes ?? 0)}`)
          if (value.source === 'fallback') lines.push('', '（网络不可用，列表来自内置清单。）')
          return text(lines.join('\n'))
        }
        if (action === 'install') {
          if (value.pending === true || value.taskId !== undefined) {
            return text(`正在下载安装${value.kind === 'gradle' ? ' Gradle' : ' JDK'} ${value.version ?? ''}${value.taskId === undefined ? '' : `（任务 ${value.taskId}）`}。用 android_task action=wait id=${value.taskId} 等它完成。`)
          }
          return text(value.message ?? '安装完成。')
        }
        if (action === 'use' || action === 'remove' || action === 'cancel') return text(value.message ?? '完成。')
        // state
        const jdks = Array.isArray(value.jdks) ? value.jdks : []
        const gradles = Array.isArray(value.gradles) ? value.gradles : []
        if (value.inUse !== undefined) {
          lines.push(`当前 JDK：${value.inUse.javaVersion || '未知'}${value.inUse.javaHome ? ` @ ${value.inUse.javaHome}` : ''}`)
          lines.push(`当前 Gradle：${value.inUse.gradleVersion || '未知'}${value.inUse.gradle ? ` @ ${value.inUse.gradle}` : ''}`)
          lines.push('')
        }
        if (jdks.length === 0) {
          lines.push('没有检测到可用的 JDK。用 android_toolchain action=install kind=jdk version=21 装一个。')
        } else {
          lines.push(`检测到 ${jdks.length} 个 JDK：`)
          for (const entry of jdks) {
            const flags = [entry.inUse === true ? '使用中' : '', entry.gradleCompatible === false ? '不适配 Gradle' : '', entry.javac === false ? '没有 javac' : ''].filter(Boolean).join(' · ')
            lines.push(`- JDK ${entry.major || entry.version || '?'}（${entry.vendor || '未知厂商'}）@ ${entry.home}${flags === '' ? '' : ` · ${flags}`}${entry.note ? ` — ${entry.note}` : ''}`)
          }
        }
        lines.push('')
        if (gradles.length === 0) lines.push('没有检测到 Gradle。可以 action=install kind=gradle version=8.11.1。')
        else {
          lines.push(`检测到 ${gradles.length} 个 Gradle：`)
          for (const entry of gradles) lines.push(`- Gradle ${entry.version || '?'} @ ${entry.path}${entry.inUse === true ? ' · 使用中' : ''}（${entry.kind}）`)
        }
        const running = Array.isArray(value.running) ? value.running : []
        if (running.length > 0) {
          lines.push('', '正在安装：')
          for (const entry of running) lines.push(`- ${entry.kind} ${entry.version} · ${entry.percent ?? 0}% · ${entry.message ?? ''}（${entry.taskId}）`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args) {
      const action = String(args?.action ?? 'state')
      if (action === 'install') {
        const result = await actions.toolchainAction({ action: 'install', kind: args?.kind, version: args?.version })
        if (result.ok !== true) return { action, ok: false, message: result.message }
        if (args?.wait === true && typeof result.taskId === 'string') {
          const done = await tasks.wait(result.taskId, { timeoutMs: 30 * 60_000 })
          if (done === undefined) return { action, ok: false, message: '任务不存在。' }
          if (done.status !== 'succeeded') {
            return { action, ok: false, taskId: result.taskId, message: done.error || '安装失败。' }
          }
          return { action, ok: true, taskId: result.taskId, ...(done.result ?? {}), message: '安装完成。' }
        }
        const pending = await actions.toolchainAction({ action: 'state' })
        const running = Array.isArray(pending.running) ? pending.running.find(entry => entry.taskId === result.taskId) : undefined
        return { action, ok: true, taskId: result.taskId, kind: args?.kind, version: args?.version, pending: true, message: running?.message ?? result.message }
      }
      if (action === 'cancel') {
        const result = await actions.toolchainAction({ action: 'cancel', taskId: args?.taskId })
        return { action, ok: result.ok === true, message: result.message }
      }
      if (action === 'use') {
        const result = await actions.toolchainAction({ action: 'use', kind: args?.kind, path: args?.path })
        return { action, ok: result.ok === true, message: result.message, settings: result.settings }
      }
      if (action === 'remove') {
        const result = await actions.toolchainAction({ action: 'remove', kind: args?.kind, version: args?.version })
        return { action, ok: result.ok === true, message: result.message }
      }
      if (action === 'versions') {
        const result = await actions.toolchainAction({ action: 'versions', refresh: args?.refresh === true })
        return { action, ok: result.ok === true, message: result.message ?? '', jdks: result.jdks ?? [], gradles: result.gradles ?? [], source: result.source ?? '' }
      }
      const result = await actions.toolchainAction({ action: 'state', refresh: args?.refresh === true })
      return { action, ok: result.ok === true, message: result.message ?? '', inUse: result.inUse, jdks: result.jdks ?? [], gradles: result.gradles ?? [], dirs: result.dirs, installs: result.installs ?? [], running: result.running ?? [] }
    },
  })

  // -------------------------------------------------------------- android_perf
  tools.push({
    name: 'android_perf',
    description: '安卓性能监测与调优：一次快照（应用 CPU/PSS/Java/Native 堆、系统负载与空闲内存、gfxinfo 掉帧率与 50/90/95/99 分位、最近 FPS、温度、电池、/data 余量）；连续监测会话（后台采样，随时停止，生成均值/p95/峰值报告并导出 CSV）；两段会话对比（调优前后）；抓 Perfetto trace、Java 堆转储（hprof）或方法 trace 供 Studio/Perfetto 深入分析。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['snapshot', 'monitor-start', 'monitor-stop', 'sessions', 'report', 'compare', 'trace', 'heap', 'method-trace'], description: 'snapshot 一次采样；monitor-start 开始连续监测；monitor-stop 停止；sessions 列会话；report 出报告+CSV；compare 对比两段会话；trace 抓 perfetto；heap 抓 Java 堆转储（hprof）；method-trace 抓方法 trace。' },
        serial: { type: 'string', description: '目标设备 serial（省略用默认设备）。' },
        package: { type: 'string', description: '应用包名，例如 com.example.demo；不填只给系统级指标。' },
        intervalMs: { type: 'integer', description: '监测采样间隔毫秒，默认 1000（最小 500）。' },
        durationMs: { type: 'integer', description: '监测时长毫秒；0 表示一直采到 stop。' },
        sessionId: { type: 'string', description: 'monitor-stop/report 的会话号。' },
        baseId: { type: 'string', description: 'compare 的基线会话号。' },
        targetId: { type: 'string', description: 'compare 的对比会话号。' },
        seconds: { type: 'integer', description: 'trace / method-trace 时长秒：trace 3–60，method-trace 3–60，默认 10。' },
        wait: { type: 'boolean', description: 'monitor-start 时是否等监测结束并直接出报告（需要 durationMs）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          message: { type: 'string' },
          sessionId: { type: 'string' },
          taskId: { type: 'string' },
        },
      },
      render(args, value) {
        if (value.ok !== true) return text(value.message ?? '性能操作失败。')
        const lines = []
        if (value.action === 'snapshot') {
          const app = value.app ?? {}
          const system = value.system ?? {}
          const gfx = value.gfx ?? {}
          const fps = value.fps ?? {}
          lines.push(`设备：${value.serial ?? ''}${value.package ? ` · ${value.package}${value.pid ? `（pid ${value.pid}）` : ''}` : ''}`)
          lines.push(`应用：CPU ${app.cpuPercent ?? 0}% · PSS ${(app.pssKb ?? 0)} KB · RSS ${app.rssKb ?? 0} KB · Java ${app.javaHeapKb ?? 0} KB · Native ${app.nativeHeapKb ?? 0} KB`)
          lines.push(`系统：负载 ${(system.loadAvg ?? []).join(' / ')} · 空闲内存 ${system.freeMemKb ?? 0} KB / ${system.totalMemKb ?? 0} KB · /data 剩余 ${system.dataFreeKb ?? 0} KB`)
          lines.push(`渲染：${gfx.totalFrames ?? 0} 帧 · 掉帧 ${gfx.jankyFrames ?? 0}（${gfx.jankPercent ?? 0}%）· p50 ${gfx.p50 ?? 0}ms · p90 ${gfx.p90 ?? 0}ms · p95 ${gfx.p95 ?? 0}ms · p99 ${gfx.p99 ?? 0}ms`)
          lines.push(`最近帧率：${fps.recentFps ?? 0} fps（${fps.frameCount ?? 0} 帧 / ${fps.spanMs ?? 0} ms）`)
          const battery = value.battery ?? {}
          lines.push(`温度/电池：thermal ${value.thermal?.statusLabel ?? '未知'} · 电量 ${battery.level ?? '?'}% · ${battery.temperatureC ?? '?'}℃${battery.charging === true ? ' · 充电中' : ''}`)
          const notes = Array.isArray(value.notes) ? value.notes : []
          if (notes.length > 0) lines.push('', `说明：${notes.join('；')}`)
          return text(lines.join('\n'))
        }
        if (value.action === 'monitor-start') {
          return text(`${value.message ?? '已开始监测。'}${value.sessionId ? `\n会话：${value.sessionId}` : ''}${value.taskId ? ` · 任务：${value.taskId}` : ''}`)
        }
        if (value.action === 'sessions') {
          const sessions = Array.isArray(value.sessions) ? value.sessions : []
          if (sessions.length === 0) return text('还没有性能监测会话。')
          lines.push(`共 ${sessions.length} 个会话：`)
          for (const session of sessions) {
            lines.push(`- ${session.id} · ${session.package || '系统'} · ${session.status} · ${session.sampleCount ?? 0} 个样本 · ${formatDuration((session.endedAt ?? Date.now()) - (session.startedAt ?? Date.now()))}`)
          }
          return text(lines.join('\n'))
        }
        if (value.action === 'report') {
          const summary = value.summary ?? {}
          lines.push(`会话 ${value.sessionId ?? ''} · ${summary.count ?? 0} 个样本 · ${formatDuration((summary.durationSec ?? 0) * 1000)}`)
          lines.push(`CPU：均值 ${summary.cpu?.avg ?? 0}% · p95 ${summary.cpu?.p95 ?? 0}% · 峰值 ${summary.cpu?.max ?? 0}%`)
          lines.push(`内存 PSS：均值 ${summary.pss?.avg ?? 0} KB · p95 ${summary.pss?.p95 ?? 0} KB · 峰值 ${summary.pss?.max ?? 0} KB`)
          lines.push(`帧率：均值 ${summary.fps?.avg ?? 0} fps · 最低 ${summary.fps?.min ?? 0} fps · 掉帧率均值 ${summary.jank?.avg ?? 0}%（峰值 ${summary.jank?.max ?? 0}%）`)
          if (value.csvPath) lines.push(`CSV：${value.csvPath}（${formatBytes(value.csvBytes ?? 0)}）`)
          return text(lines.join('\n'))
        }
        if (value.action === 'compare') {
          const delta = value.delta ?? {}
          lines.push(value.verdict ?? '对比完成。')
          lines.push(`CPU 均值：${value.base?.cpu?.avg ?? 0}% → ${value.target?.cpu?.avg ?? 0}%（${delta.cpuAvg >= 0 ? '+' : ''}${delta.cpuAvg ?? 0}%）`)
          lines.push(`PSS 均值：${value.base?.pss?.avg ?? 0} KB → ${value.target?.pss?.avg ?? 0} KB（${delta.pssAvg >= 0 ? '+' : ''}${delta.pssAvg ?? 0} KB）`)
          lines.push(`帧率均值：${value.base?.fps?.avg ?? 0} → ${value.target?.fps?.avg ?? 0} fps（${delta.fpsAvg >= 0 ? '+' : ''}${delta.fpsAvg ?? 0}）`)
          lines.push(`掉帧率均值：${value.base?.jank?.avg ?? 0}% → ${value.target?.jank?.avg ?? 0}%（${delta.jankAvg >= 0 ? '+' : ''}${delta.jankAvg ?? 0} 个百分点）`)
          return text(lines.join('\n'))
        }
        if (value.action === 'trace') {
          return text(`已抓取 ${value.seconds ?? 0} 秒 trace：${value.path ?? ''}（${formatBytes(value.bytes ?? 0)}）\n用 https://ui.perfetto.dev 打开它。`)
        }
        if (value.action === 'heap' || value.action === 'method-trace') {
          return text(value.message ?? '已保存。')
        }
        return text(value.message ?? '完成。')
      },
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'snapshot')
      const saveDir = perfDirectory(ctx, exec?.agent?.session)
      const sink = { action, ok: true, message: '' }
      const merge = value => Object.assign(sink, value, { action, ok: value?.ok !== false })
      if (action === 'snapshot') {
        return merge(await actions.perfAction({ action, serial: args?.serial, package: args?.package }))
      }
      if (action === 'monitor-start') {
        const started = await actions.perfAction({
          action,
          serial: args?.serial,
          package: args?.package,
          intervalMs: args?.intervalMs,
          durationMs: args?.durationMs,
          title: args?.package === undefined || args.package === '' ? '系统性能监测' : `${args.package} 性能监测`,
        })
        if (started.ok !== true) return merge(started)
        if (args?.wait === true && Number.isFinite(args?.durationMs) && args.durationMs > 0) {
          const done = await tasks.wait(started.taskId, { timeoutMs: Math.min(30 * 60_000, args.durationMs + 60_000) })
          const report = await actions.perfAction({ action: 'report', sessionId: started.sessionId, saveDir })
          return merge({ ...report, action: 'report', taskStatus: done?.status ?? 'unknown', pending: false, message: '监测完成。' })
        }
        return merge({ ...started, action, pending: true, message: started.message ?? '已开始监测，用 android_perf action=report 出报告。' })
      }
      if (action === 'monitor-stop') {
        return merge(await actions.perfAction({ action, sessionId: args?.sessionId }))
      }
      if (action === 'sessions') return merge(await actions.perfAction({ action }))
      if (action === 'report') {
        return merge(await actions.perfAction({ action, sessionId: args?.sessionId, saveDir }))
      }
      if (action === 'compare') {
        return merge(await actions.perfAction({ action, baseId: args?.baseId, targetId: args?.targetId }))
      }
      if (action === 'trace') {
        return merge(await actions.perfAction({
          action,
          serial: args?.serial,
          package: args?.package,
          seconds: args?.seconds,
          outDir: saveDir,
          signal: exec?.signal,
        }))
      }
      if (action === 'heap') {
        return merge(await actions.perfAction({
          action,
          serial: args?.serial,
          package: args?.package,
          outDir: saveDir,
          signal: exec?.signal,
        }))
      }
      if (action === 'method-trace') {
        return merge(await actions.perfAction({
          action,
          serial: args?.serial,
          package: args?.package,
          seconds: args?.seconds,
          outDir: saveDir,
          signal: exec?.signal,
        }))
      }
      return { action, ok: false, message: `不认识的操作「${action}」。` }
    },
  })

  // ----------------------------------------------------------------- android_test
  tools.push({
    name: 'android_test',
    description: '跑测试：action=run 在 Gradle 项目里跑单元测试（testDebugUnitTest）或仪器测试（connectedDebugAndroidTest，需要设备在线），解析 JUnit XML 给出通过/失败/跳过、耗时和失败堆栈；action=am 用 am instrument 跑已经装好的测试 APK；action=results 只看已有报告。红了的测试是结果，不是错误。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['run', 'am', 'results'], description: 'run 用 Gradle 跑；am 用 am instrument；results 只列报告。' },
        projectDir: { type: 'string', description: '项目目录（相对当前工作目录或绝对路径）。' },
        mode: { type: 'string', enum: ['unit', 'instrumented'], description: 'run 的模式，默认 unit；instrumented 需要设备在线。' },
        filter: { type: 'string', description: 'run 的测试类/方法过滤（Gradle --tests），例如 com.example.CalcTest.adds。' },
        serial: { type: 'string', description: 'am 的目标设备 serial（省略用默认设备）。' },
        package: { type: 'string', description: 'am 的测试包名，例如 com.example.demo.test。' },
        runner: { type: 'string', description: 'am 的 Instrumentation runner，默认 androidx.test.runner.AndroidJUnitRunner。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 600000（run）/300000（am）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          mode: { type: 'string' },
          message: { type: 'string' },
          summary: { type: 'object', additionalProperties: true },
          results: { type: 'array', items: { type: 'object', additionalProperties: true } },
          files: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (action === 'results') {
          const files = Array.isArray(value.files) ? value.files : []
          if (files.length === 0) return text('没有找到测试报告。')
          return text([`共 ${files.length} 个报告文件：`, ...files.slice(0, 30).map(file => `- ${file.relative ?? file.path ?? ''}（${file.cases ?? 0} 个用例）`)].join('\n'))
        }
        if (action === 'am') {
          const lines = [value.message ?? (value.ok ? '仪器测试通过。' : '仪器测试失败。')]
          if (Number.isFinite(value.tests)) lines.push(`用例：${value.tests}，失败 ${value.failures ?? 0}，忽略 ${value.ignored ?? 0}`)
          if (typeof value.output === 'string' && value.output !== '') lines.push('', clip(value.output, 3000))
          return text(lines.join('\n'))
        }
        const summary = value.summary ?? {}
        if (value.ok === true) return text(`${value.message ?? '测试通过。'}\n${clip((value.results ?? []).slice(0, 15).map(item => `- ${item.name}：${item.status}（${formatDuration(Math.round((item.timeSec ?? 0) * 1000))}）`).join('\n'), 2000)}`)
        const lines = [value.message ?? '测试失败。', `共 ${summary.total ?? 0} 个用例：通过 ${summary.passed ?? 0}，失败 ${summary.failed ?? 0}，跳过 ${summary.skipped ?? 0}。`]
        const failures = Array.isArray(summary.failures) ? summary.failures : []
        if (failures.length > 0) {
          lines.push('', '失败的用例：')
          for (const failure of failures.slice(0, 10)) lines.push(`- ${failure.name}：${clip(failure.message ?? '', 300)}`)
        }
        const files = Array.isArray(value.files) ? value.files : []
        if (files.length > 0) lines.push('', `报告：${files.map(file => file.relative ?? file.path).slice(0, 6).join('，')}`)
        if (typeof value.output === 'string' && value.output !== '') lines.push('', clip(value.output, 2500))
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'run')
      const cwd = workingDirectoryOf(ctx, exec?.agent?.session)
      const projectDir = typeof args?.projectDir === 'string' && args.projectDir.trim() !== ''
        ? (path.isAbsolute(args.projectDir) ? args.projectDir : path.resolve(cwd, args.projectDir))
        : cwd
      const config = settings.get()
      if (action === 'results') {
        const result = await actions.testAction({ action, projectDir })
        return { action, ok: result.ok !== false, files: result.files ?? [], message: result.message ?? '' }
      }
      if (action === 'am') {
        const result = await actions.testAction({
          action: 'am',
          serial: args?.serial,
          package: args?.package,
          runner: args?.runner,
          filter: args?.filter,
          timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : undefined,
        })
        return { action, ok: result.ok === true, ...result, message: result.message ?? '' }
      }
      const configuredHome = String(config.build.gradleUserHome ?? '')
      const testArgs = {
        action: 'run',
        projectDir,
        mode: args?.mode === 'instrumented' ? 'instrumented' : 'unit',
        filter: typeof args?.filter === 'string' ? args.filter : '',
        timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : undefined,
        env: configuredHome === '' ? undefined : { GRADLE_USER_HOME: configuredHome },
      }
      let result = await actions.testAction(testArgs)
      if (result.ok !== true
        && configuredHome === ''
        && /native-platform|Could not initialize native services/i.test(String(result.output ?? ''))) {
        const fallback = path.join(cwd, 'android-forge', 'gradle-home')
        result = await actions.testAction({ ...testArgs, env: { GRADLE_USER_HOME: fallback } })
        if (result.ok === true) {
          result = { ...result, message: `${result.message ?? ''}（默认 Gradle 用户目录不可用，已改用 ${fallback}。）` }
        }
      }
      return {
        action,
        ok: result.ok === true,
        mode: result.mode ?? 'unit',
        message: result.message ?? '',
        summary: result.summary ?? {},
        results: result.results ?? [],
        files: result.files ?? [],
        output: result.output ?? '',
      }
    },
  })

  // -------------------------------------------------------------- android_debug
  tools.push({
    name: 'android_debug',
    description: '代码级调试（JDWP + JDK 自带 jdb）：attach 到可调试应用后设断点、继续/单步、看局部变量/调用栈/线程、求值表达式；也可以读 crash 缓冲（含 native crash 标记）。只对 debuggable 的 debug 构建有效；文本级结果。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['attach', 'status', 'list', 'stop', 'break', 'resume', 'step-over', 'step-into', 'step-out', 'locals', 'stack', 'where', 'threads', 'print', 'command', 'crash'],
          description: 'attach 连接；break/resume/step-*/locals/stack/where/threads/print/command 需要 sessionId；crash 读崩溃日志；status/list/stop 管理会话。',
        },
        serial: { type: 'string', description: 'attach/crash 的目标设备 serial（省略用默认设备）。' },
        package: { type: 'string', description: 'attach 的应用包名（必须装的是 debug 构建）。' },
        sessionId: { type: 'string', description: '调试会话号（attach 返回）。' },
        location: { type: 'string', description: 'break 的断点位置，例如 com.example.MainActivity:42。' },
        expression: { type: 'string', description: 'print 的表达式，例如 this.count。' },
        command: { type: 'string', description: 'command 传给 jdb 的单行命令，例如 where all。' },
        lines: { type: 'integer', description: 'crash 读取的日志行数，默认 120。' },
        port: { type: 'integer', description: 'attach 的本地调试端口（默认自动挑）。' },
        timeoutMs: { type: 'integer', description: 'attach/command 的超时毫秒数。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          sessionId: { type: 'string' },
          output: { type: 'string' },
          sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (value.ok !== true) return text(value.message ?? '调试操作失败。')
        if (action === 'list') {
          const sessions = Array.isArray(value.sessions) ? value.sessions : []
          if (sessions.length === 0) return text('没有调试会话。用 action=attach 连一个 debuggable 应用。')
          return text([`共 ${sessions.length} 个调试会话（jdb：${value.jdbPath ?? '未知'}）：`, ...sessions.map(item => `- ${item.id} · ${item.package ?? ''} · pid ${item.pid ?? '?'} · 端口 ${item.port ?? '?'}`)].join('\n'))
        }
        if (action === 'attach') {
          return text(`${value.message ?? '已连接。'}${value.sessionId ? `\n会话：${value.sessionId}` : ''}${value.pid ? ` · pid ${value.pid}` : ''}`)
        }
        if (action === 'status' || action === 'stop' || action === 'crash') {
          return text(value.message ?? (value.ok ? '完成。' : '操作失败。'))
        }
        const header = action === 'command' ? `$ jdb ${value.command ?? ''}` : `${action}`
        return text(`${header}\n${value.output === undefined || value.output === '' ? '（没有输出）' : value.output}`)
      },
    },
    async execute(args) {
      const action = String(args?.action ?? '')
      const result = await actions.debugAction({
        action,
        serial: args?.serial,
        package: args?.package,
        sessionId: args?.sessionId,
        location: args?.location,
        expression: args?.expression,
        command: args?.command,
        lines: Number.isFinite(args?.lines) ? args.lines : undefined,
        port: Number.isFinite(args?.port) ? args.port : undefined,
        timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : undefined,
      })
      return {
        action,
        ok: result.ok === true,
        message: result.message ?? '',
        sessionId: result.sessionId ?? '',
        output: result.output ?? '',
        sessions: result.sessions ?? [],
        jdbPath: result.jdbPath ?? '',
        command: result.command ?? '',
        pid: result.pid ?? 0,
        port: result.port ?? 0,
        text: result.text ?? '',
        entries: result.entries ?? [],
      }
    },
  })

  // --------------------------------------------------------------- android_files
  tools.push({
    name: 'android_files',
    description: '设备文件管理：列目录、看文件信息、读文本（最多 200KB）、建目录、删除、重命名、把设备文件拉到本地（android-forge/files/）、把本地文件推到设备。路径都是设备上的绝对路径（例如 /sdcard/Download）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'stat', 'read', 'mkdir', 'remove', 'rename', 'space', 'pull', 'push'], description: '要做的操作。' },
        serial: { type: 'string', description: '目标设备 serial（省略用默认设备）。' },
        path: { type: 'string', description: '设备上的绝对路径；list 默认 /sdcard。' },
        from: { type: 'string', description: 'rename 的原路径。' },
        to: { type: 'string', description: 'rename 的新路径。' },
        localPath: { type: 'string', description: 'pull 的本地保存路径，或 push 的本地源文件（相对当前工作目录）。' },
        recursive: { type: 'boolean', description: 'remove 时连目录内容一起删。' },
        maxBytes: { type: 'integer', description: 'read 最多读多少字节，默认 200000。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          message: { type: 'string' },
          path: { type: 'string' },
          parent: { type: 'string' },
          entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
          text: { type: 'string' },
        },
      },
      render(args, value) {
        const action = value.action ?? args?.action ?? ''
        if (value.ok !== true) return text(value.message ?? '文件操作失败。')
        if (action === 'list') {
          const entries = Array.isArray(value.entries) ? value.entries : []
          const lines = [`${value.path ?? ''}（${value.count ?? entries.length} 项）`]
          for (const entry of entries.slice(0, 200)) {
            const kind = entry.type === 'dir' ? '目录' : entry.type === 'link' ? '链接' : '文件'
            lines.push(`- ${entry.name} · ${kind}${entry.type === 'dir' ? '' : ` · ${formatBytes(entry.bytes ?? entry.size ?? 0)}`}${entry.mtime ? ` · ${entry.mtime}` : ''}`)
          }
          if (entries.length > 200) lines.push(`… 还有 ${entries.length - 200} 项`)
          const space = value.space
          if (space !== undefined && space.ok === true) lines.push('', `剩余 ${formatBytes((space.freeKb ?? 0) * 1024)} / 共 ${formatBytes((space.totalKb ?? 0) * 1024)}`)
          else if (space && space.message) lines.push('', `磁盘：${space.message}`)
          return text(lines.join('\n'))
        }
        if (action === 'read') return text(`${value.message ?? ''}\n\n${value.text ?? ''}`.trim())
        if (action === 'space') return text(value.message ?? `剩余 ${formatBytes((value.freeKb ?? 0) * 1024)}。`)
        return text(value.message ?? '完成。')
      },
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'list')
      const reference = typeof args?.serial === 'string' && args.serial !== '' ? { serial: args.serial } : {}
      const picked = await devices.resolveRunning(reference)
      if (picked.ok !== true) throw new Error(picked.error)
      const cwd = workingDirectoryOf(ctx, exec?.agent?.session)
      const localPath = typeof args?.localPath === 'string' && args.localPath !== ''
        ? (path.isAbsolute(args.localPath) ? args.localPath : path.resolve(cwd, args.localPath))
        : undefined
      const result = await actions.fileAction({
        action,
        id: picked.device.id,
        path: args?.path,
        from: args?.from,
        to: args?.to,
        localPath,
        saveDir: action === 'pull' ? pullDirectory(ctx, exec?.agent?.session) : undefined,
        recursive: args?.recursive === true,
        maxBytes: Number.isFinite(args?.maxBytes) ? args.maxBytes : undefined,
      })
      return {
        action,
        ok: result.ok === true,
        message: result.message ?? '',
        path: result.path ?? '',
        parent: result.parent ?? '',
        entries: result.entries ?? [],
        count: result.count ?? 0,
        space: result.space,
        text: result.text ?? '',
        truncated: result.truncated === true,
        bytes: result.bytes ?? 0,
        freeKb: result.freeKb ?? 0,
        totalKb: result.totalKb ?? 0,
      }
    },
  })

  // Every result crosses the tool boundary as lossless JSON, and a renderer can
  // never take a call down by tripping over an unexpected shape.
  return tools.map(tool => ({
    ...tool,
    async execute(args, exec) {
      const value = await tool.execute(args, exec)
      return cleanJson(value)
    },
    output: {
      ...tool.output,
      render(args, value) {
        try {
          if (value === null || value === undefined) return text('（没有结果）')
          return tool.output.render(args ?? {}, value)
        } catch (error) {
          return text(`（结果无法渲染：${error instanceof Error ? error.message : String(error)}）`)
        }
      },
    },
  }))
}


