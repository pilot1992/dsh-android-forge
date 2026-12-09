/**
 * `android_wsl` tool: configure and drive the WSL2 runtime.
 *
 * @module dsh-android-forge-wsl/tools
 */

import { oneLine } from 'dsh-android-forge/lib/util.js'

function text(value) {
  return [{ type: 'text', text: String(value ?? '') }]
}

const CONFIG_FIELDS = {
  distro: { type: 'string', description: 'WSL 发行版名称（wsl -l -q 里的名字）；省略用第一个。' },
  user: { type: 'string', description: 'WSL 用户；省略用默认用户。' },
  sdkPath: { type: 'string', description: 'WSL 里的 Android SDK 根目录，默认 $HOME/Android/Sdk。' },
  avd: { type: 'string', description: 'WSL 里要启动的 AVD 名称。' },
  adbHost: { type: 'string', description: 'Windows 侧连接 WSL 模拟器的地址；mirrored networking 常用 127.0.0.1。' },
  adbPort: { type: 'integer', description: 'WSL 模拟器 adb 端口，默认 5555。' },
  serial: { type: 'string', description: '已连接的设备 serial；stop 时优先用它。' },
  autoConnect: { type: 'boolean', description: 'start 后是否自动 adb connect。' },
  bootTimeoutMs: { type: 'integer', description: '启动后等待 adb 设备出现的上限，默认 180000。' },
  emulatorArgs: { type: 'array', items: { type: 'string' }, description: '额外 emulator 参数（每项一个参数）。' },
  startWindowless: { type: 'boolean', description: '是否加 -no-window；没有显示服务器时通常要开。' },
  logPath: { type: 'string', description: 'WSL 里的 emulator 日志路径。' },
}

function renderStatus(value) {
  const lines = []
  if (value.ok !== true && value.message) lines.push(value.message)
  if (value.wslInstalled === true) {
    lines.push(`WSL 发行版：${(value.distros ?? []).join(', ') || '无'}`)
  }
  if (value.probe !== undefined) {
    lines.push(`架构：${value.probe.architecture || '未知'} · KVM：${value.probe.kvm === true ? '可用' : value.probe.kvm === false ? '不可用' : '未知'}`)
    lines.push(`adb：${value.probe.adb || '未找到'} · emulator：${value.probe.emulator || '未找到'}`)
    lines.push(`AVD：${(value.probe.avds ?? []).join(', ') || '无'}`)
  }
  if (value.config !== undefined) {
    const config = value.config
    lines.push(`配置：distro=${config.distro || '(auto)'} · avd=${config.avd || '(auto)'} · adb=${config.adbHost}:${config.adbPort}`)
  }
  if (Array.isArray(value.connectedDevices) && value.connectedDevices.length > 0) {
    lines.push(`已连接设备：${value.connectedDevices.map(row => `${row.serial}:${row.state}`).join(', ')}`)
  }
  return text(lines.join('\n') || 'WSL 状态已读取。')
}

export function createWslTools({ getRuntime }) {
  return [{
    name: 'android_wsl',
    description: '管理 WSL2 里的 Android 运行时：检测 WSL/KVM/SDK/emulator/AVD，保存 distro、sdkPath、AVD、adb 地址等配置，启动/停止 WSL 模拟器并让 Windows 侧 adb 连上。这个组件不替你安装 WSL 或 Android SDK；用 status 看缺什么，用 exec 在 WSL 里执行安装/创建 AVD 命令。安装并启用组件后先跑 status，再用 configure 设置，最后 start。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'configure', 'start', 'stop', 'connect', 'exec', 'logs'], description: 'status 检查；configure 保存配置；start/stop 控制模拟器；connect 让主机 adb 连接；exec 在 WSL 执行命令；logs 看模拟器日志。' },
        config: { type: 'object', additionalProperties: true, description: 'configure 的配置对象。' },
        ...CONFIG_FIELDS,
        command: { type: 'string', description: 'exec 要执行的 WSL bash 命令。' },
        timeoutMs: { type: 'integer', description: 'exec 的超时毫秒数，默认 120000。' },
        lines: { type: 'integer', description: 'logs 读取多少行，默认 100。' },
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
          config: { type: 'object', additionalProperties: true },
          probe: { type: 'object', additionalProperties: true },
        },
        required: ['action', 'ok'],
      },
      render(args, value) {
        if (value.action === 'status' || value.probe !== undefined || value.config !== undefined && value.wslInstalled !== undefined) return renderStatus(value)
        if (value.action === 'logs') {
          return text(`日志（${value.path ?? ''}）：\n${(value.lines ?? []).join('\n')}`)
        }
        if (value.action === 'exec' && value.ok === true) {
          return text([value.stdout ?? '', value.stderr ?? ''].filter(Boolean).join('\n') || '命令完成（无输出）。')
        }
        if (value.action === 'start') {
          const lines = [value.message ?? '启动完成。']
          if (value.connect?.message) lines.push(value.connect.message)
          return text(lines.join('\n'))
        }
        return text(value.message ?? (value.ok ? '完成。' : '操作失败。'))
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `WSL 运行时：${args?.action ?? 'status'}`, kind: args?.action === 'start' || args?.action === 'stop' ? 'execute' : 'read' }
    },
    async execute(args, exec) {
      const action = String(args?.action ?? 'status')
      const runtime = getRuntime()
      if (runtime === undefined) return { action, ok: false, message: 'WSL 组件还没准备好；等主组件加载后重试。' }
      try {
        if (action === 'status') return { action, ...(await runtime.status()) }
        if (action === 'configure') {
          const patch = args?.config !== null && typeof args.config === 'object'
            ? args.config
            : Object.fromEntries(Object.keys(CONFIG_FIELDS).filter(key => args?.[key] !== undefined).map(key => [key, args[key]]))
          return { action, ...(await runtime.configure(patch)) }
        }
        if (action === 'start') return { action, ...(await runtime.start({ signal: exec?.signal })) }
        if (action === 'stop') return { action, ...(await runtime.stop()) }
        if (action === 'connect') return { action, ...(await runtime.connect({ signal: exec?.signal })) }
        if (action === 'exec') return { action, ...(await runtime.exec(String(args?.command ?? ''), { timeoutMs: Number.isFinite(args?.timeoutMs) ? args.timeoutMs : 120_000, signal: exec?.signal })) }
        if (action === 'logs') return { action, ...(await runtime.logs({ lines: args?.lines })) }
        return { action, ok: false, message: `不认识的操作「${action}」。` }
      } catch (error) {
        return { action, ok: false, message: oneLine(error?.message ?? error, 500) }
      }
    },
  }]
}
