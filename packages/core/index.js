/**
 * 安卓工坊 — an Android workshop for DeepSeek Harness.
 *
 * One Host row contributes five pieces over the same services:
 *
 * - seventeen agent tools (`android_env` … `android_debug`) so a session can
 *   probe the toolchain, create and boot AVDs, run adb, drive the device, build
 *   APKs, run tests, debug and read performance;
 * - a model-facing policy section that says how to sequence those tools and
 *   where the sharp edges are;
 * - a per-step context line listing the devices the plugin already knows about,
 *   so the model does not have to re-probe on every turn;
 * - routes the browser page and the settings section read and write;
 * - the operations layer (`lib/actions.js`) shared by the tools and the page, so
 *   a device action has exactly one implementation.
 *
 * Settings live in `<DSH_HOME>/android-forge/settings.json` (see
 * `lib/settings.js`) because a profile install cannot import schemastery and
 * therefore cannot declare a Loader configuration schema.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

import { resolveExecutable } from './lib/process.js'
import { createSettings, defaultSettingsPath } from './lib/settings.js'
import { createEnvironment } from './lib/env.js'
import { createAdb } from './lib/adb.js'
import { createTasks } from './lib/tasks.js'
import { createExternal, EXTERNAL_FAMILIES } from './lib/external.js'
import { componentRegistrations, onExternalComponentChange } from './lib/components/registry.js'
import { getComponentService, getToolchainService, setHostServices, clearHostServices } from './lib/components/runtime.js'
import { createApps } from './lib/app.js'
import { createInspector } from './lib/inspect.js'
import { createSdk } from './lib/sdk.js'
import { createStreamer } from './lib/streamer.js'
import { createTouchChannel } from './lib/touch.js'
import { createScrcpyControl } from './lib/scrcpy.js'
import { createPerf } from './lib/perf.js'
import { createTestRunner } from './lib/tests.js'
import { createDebugger } from './lib/debug.js'
import { createRecorder } from './lib/record.js'
import { createFiles } from './lib/files.js'
import { createDevices } from './lib/devices.js'
import { createActions } from './lib/actions.js'
import { createTools } from './lib/tools.js'
import { createRoutes } from './lib/routes.js'

/** Stable Cordis plugin name. */
export const name = 'android-forge'

/** Model-facing policy section name. */
const SECTION_NAME = 'android-forge:policy'

/** Per-step device context name. */
const CONTEXT_NAME = 'android-forge:devices'

/** Placement of the device context line, next to the other plugin state lines. */
const CONTEXT_ORDER = 159

/** Longest configured settings path accepted. */
const PATH_MAX_CHARS = 4096

/** Validate the row's raw config into the shape used by the rest of the plugin. */
function resolveConfig(raw) {
  const input = typeof raw === 'object' && raw !== null ? raw : {}
  const configured = typeof input.settingsPath === 'string' ? input.settingsPath.trim() : ''
  return {
    /** Where the settings document lives; defaults under DSH_HOME. */
    settingsPath: configured !== '' && configured.length <= PATH_MAX_CHARS
      ? path.resolve(configured)
      : defaultSettingsPath(),
    /** Publish the model-facing guidance section. */
    guidance: input.guidance !== false,
    /** Keep the caller's devices in its per-step context. */
    remind: input.remind !== false,
  }
}

/** The model-facing guidance: the workflow and the sharp edges. */
const GUIDANCE = `## 安卓工坊（android_* 工具）
这台电脑上有一套 Google 安卓工具链（SDK、模拟器、adb、build-tools、JDK、Gradle，可能还有新的 android CLI），工具栏里有十七个工具。典型流程：
1. 不确定环境就先 android_env（会报缺什么、怎么补）。
2. android_devices 看有哪些设备；没有可用设备时：android_avd action=images 看镜像 → 没有就 android_sdk action=install packages=["system-images;android-35;google_apis;x86_64"]（后台任务）→ android_avd action=create → android_emulator action=start（默认等到系统启动完成）。
3. 有设备后：android_app action=install 装 APK、action=launch 起来；android_screen action=both 看画面和界面结构；android_input 点按/滑动/输入（touch 是跨调用保留的指针流，pinch 是双指捏合）；android_logcat 查日志。
4. 要构建自己的应用：android_build action=scaffold 生成最小工程 → action=quick（不需要 Gradle，几秒出包；加 install=true 直接装、launch=true 装完即启动）或 action=gradle（真实项目）。
要点与限制：
- 长操作（装 SDK 包、启动模拟器、安装大 APK、构建）会返回 taskId，用 android_task 看进度或等待；不要反复重试同一条命令。
- adb 的 input text 只支持 ASCII；要往输入框里打中文，用 android_input action=text 并给出 selector（走 Android CLI 的 input text，能输中文）。
- 截图和 UI dump 写到当前会话工作目录的 android-forge/shots/（页面上的截图/录屏落在 ~/.dsh/android-forge/shots/）；截图会嵌一张预览图进结果。带 annotate 的截图上有编号，可用 android_input action=tap_label 直接点（编号是图像识别的，可能按词拆开）。
- Gradle 构建需要 Gradle 支持的 JDK（Gradle 8.x/9.x 一般支持到 JDK 23）；本机默认 JDK 太新会报 class file major version，用 android_toolchain 看有哪些 JDK/Gradle、切一个合适的（或在设置页一键下载安装 JDK 17/21），或者用 android_build action=quick（不受影响）。
- 用户可以在**右侧边栏的「安卓」页签**（会话顶部的「安卓」按钮打开，或右栏 + 里的「安卓工坊」）里直接看实时画面、点按/滑动/输入，触控走常驻 scrcpy 控制通道；左侧「安卓工坊」面板负责建模拟器、装 APK、跑 adb。用户自己就能操作时，不要抢着替他点。
- 用户也可以在「设置 → 安卓工坊」和「设置 → 工具链」里换工具链和路径、调整画面流帧率、切换/安装 JDK 与 Gradle；用户改了设置后，环境探测会自己刷新。
- 测试用 android_test：run 跑 Gradle 单元测试/仪器测试并解析 JUnit 报告，am 跑现成测试 APK，results 看已有报告；红了的测试是结果，不是错误。
- 设备文件用 android_files：list/stat/read/mkdir/remove/rename/pull/push/space，路径是设备上的绝对路径（/sdcard/...）。
- 代码级调试用 android_debug：attach 到 debuggable 应用后 break/resume/step/locals/stack/threads/print/command，crash 读崩溃日志（只对 debug 构建有效）。
- 性能调优用 android_perf：snapshot 看一次（CPU/PSS/掉帧/FPS/温度），monitor-start 连续采样（默认 1s 间隔，可定时长）→ report 出均值/p95/峰值并导出 CSV，compare 对比调优前后两段会话；heap 抓 Java 堆（hprof，用 Studio Memory Profiler/MAT），method-trace 抓方法 trace（用 Studio CPU Profiler），trace 抓 Perfetto（用 ui.perfetto.dev）。`

/**
 * Install tools, prompt guidance, routes, and the shared services.
 *
 * @param {any} ctx - Host plugin context.
 * @param {any} rawConfig - the bundle row's config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const logger = ctx.logger ?? console

  const settings = createSettings({ filePath: config.settingsPath, logger })
  // Reading the document is async; tool calls and the page await `ready()`
  // through the services they use, and `get()` returns defaults until then.
  void settings.ready().catch(error => logger.warn?.(`android-forge: cannot load settings: ${String(error)}`))

  const env = createEnvironment({ settings, logger })

  /**
   * adb's location must be answerable synchronously (every adb call starts with
   * it), so prefer the cached probe and fall back to a cheap direct resolution.
   */
  function adbPath() {
    const cached = env.get()
    if (cached !== undefined && cached.tools.adb !== '') return cached.tools.adb
    const explicit = settings.get().paths.adb
    if (explicit !== '' && existsSync(explicit)) return explicit
    for (const variable of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
      const root = process.env[variable]
      if (typeof root !== 'string' || root === '') continue
      const candidate = path.join(root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
      if (existsSync(candidate)) return candidate
    }
    return resolveExecutable([], ['adb'])
  }

  const adb = createAdb({ adbPath, logger })
  const scrcpy = createScrcpyControl({ adbPath, logger })
  const touch = createTouchChannel({ adbPath, logger, scrcpy })
  const tasks = createTasks({ logger })
  const sdk = createSdk({ env, settings, tasks, logger })
  // Components build their services from these; publish them before any tool
  // or route can ask for one.
  setHostServices({ env, settings, tasks, logger, adb })
  ctx.effect(() => () => {
    clearHostServices()
    // The next main instance rebuilds this table from the live registry.
    for (const kind of Object.keys(EXTERNAL_FAMILIES)) delete EXTERNAL_FAMILIES[kind]
  }, 'android-forge: host service cleanup')

  /**
   * Async proxy for a service owned by a sibling component. A disabled
   * component answers with a readable error instead of crashing the main one.
   */
  const componentProxy = (component, label, methods, pick) => {
    const proxy = {}
    for (const method of methods) {
      proxy[method] = async (...args) => {
        const owner = getComponentService(component)
        const service = pick === undefined ? owner : owner?.[pick]
        if (service === undefined || typeof service[method] !== 'function') {
          return { ok: false, message: `${label}组件还没加载；在插件详情页里启用对应组件后重试。` }
        }
        return await service[method](...args)
      }
    }
    return proxy
  }

  const avd = componentProxy('avd', 'AVD', ['config', 'create', 'delete', 'deviceProfiles', 'updateConfig', 'wipe'])
  const emulator = componentProxy('emulator', '模拟器', [
    'running', 'state', 'start', 'stop', 'waitReady', 'logs',
    'snapshots', 'snapshotSave', 'snapshotLoad', 'snapshotDelete',
  ])

  /**
   * Sibling bundle components (e.g. `android-forge-mumu`) register their
   * factories in the shared registry module; detection reads it on every pass
   * and the shared adb/settings services stay in this component.
   */
  const externalComponents = componentRegistrations()
  /** @type {ReturnType<typeof createExternal> | undefined} */
  let externalRef
  /** Merge a component's family descriptor into the family table. */
  const adoptFamily = registration => {
    if (registration?.kind !== undefined && registration.family !== undefined) {
      EXTERNAL_FAMILIES[registration.kind] = registration.family
    }
  }
  for (const registration of externalComponents.values()) adoptFamily(registration)
  const stopComponentWatch = onExternalComponentChange(registration => {
    if (registration?.family === undefined) {
      delete EXTERNAL_FAMILIES[registration.kind]
      externalRef?.unregisterComponent?.(registration.kind)
    } else {
      adoptFamily(registration)
    }
    externalRef?.invalidate?.()
  })
  ctx.effect(() => stopComponentWatch, 'android-forge: external component watch')
  const external = createExternal({ env, settings, adb, logger, componentRegistrations: externalComponents })
  externalRef = external
  const apps = createApps({ adb, settings, tasks, logger })
  const inspect = createInspector({ env, adb, settings, logger })
  const streamer = createStreamer({ adb, settings, logger })
  /**
   * Actions/routes call the toolchain through this proxy; the real service is
   * owned by the `android-forge-toolchain` component and published through the
   * shared runtime module. A missing component degrades to a clear error, not
   * a crash or a silently broken build.
   */
  const toolchain = {}
  for (const method of ['state', 'versions', 'install', 'remove', 'use', 'cancel']) {
    toolchain[method] = async (...args) => {
      const service = getToolchainService()
      if (service === undefined) {
        return { ok: false, message: '工具链组件还没加载；在插件详情页里启用「android-forge-toolchain」后重试。' }
      }
      return await service[method](...args)
    }
  }
  const perf = createPerf({ adb, settings, tasks, logger })
  const signing = componentProxy('build', '构建', ['current', 'describe', 'generate', 'material'], 'signing')
  const gradle = componentProxy('build', '构建', ['build', 'inspectProject'], 'gradle')
  const quick = componentProxy('build', '构建', ['build'], 'quick')
  const scaffold = componentProxy('build', '构建', ['createGradle', 'createKotlin', 'createQuick'], 'scaffold')
  const testRunner = createTestRunner({ env, settings, tasks, adb, gradle, logger })
  const debugBridge = createDebugger({ adb, settings, env, logger })
  const recorder = createRecorder({ adb, settings, logger })
  const files = createFiles({ adb, logger })

  const devices = createDevices({
    env,
    adb,
    settings,
    logger,
    runningEmulators: () => emulator.running(),
    externalInstances: () => external.instances(),
  })

  const actions = createActions({
    env, settings, adb, devices, tasks, avd, emulator, external, apps, inspect, streamer, toolchain, perf, signing, tests: testRunner, debug: debugBridge, recorder, files, touch, logger,
  })

  // Tools, guidance, and the device context exist only where a model can act.
  ctx.inject(['tools', 'systemPrompt'], toolCtx => {
    const toolList = createTools({
      ctx: toolCtx,
      settings, env, adb, devices, tasks, avd, emulator, external, apps, inspect, sdk, actions, gradle, quick, scaffold, signing,
    })
    for (const tool of toolList) {
      // A duplicate name (for example the legacy dsh-android-emulator plugin
      // registering `android_devices` first) throws from the registry. One lost
      // tool must not take the other eleven down with it.
      try {
        toolCtx.effect(() => toolCtx.tools.register(tool), `android-forge: tool ${tool.name}`)
      } catch (error) {
        logger.warn?.(`android-forge: tool "${tool.name}" was not registered: ${String(error)}`)
      }
    }
    if (config.guidance) {
      try {
        toolCtx.effect(() => toolCtx.systemPrompt.section({
          name: SECTION_NAME,
          order: 1965,
          interpolate: false,
          text: GUIDANCE,
        }), 'android-forge: model guidance')
      } catch (error) {
        logger.warn?.(`android-forge: guidance section failed: ${String(error)}`)
      }
    }
    if (config.remind) {
      try {
        // Synchronous by contract: read the last merged snapshot, never probe.
        toolCtx.effect(() => toolCtx.systemPrompt.context({
          name: CONTEXT_NAME,
          order: CONTEXT_ORDER,
          interpolate: false,
          text: () => {
            const snapshot = devices.get()
            if (snapshot === undefined) return ''
            const live = snapshot.devices.filter(device => device.status === 'running' || device.status === 'booting')
            if (live.length === 0) return ''
            const lines = live.slice(0, 6).map(device => {
              const meta = [device.status, device.serial, device.androidVersion === '' ? '' : `Android ${device.androidVersion}`, device.resolution].filter(Boolean).join(' · ')
              return `- ${device.id} · ${device.name} · ${meta}`
            })
            return ['## 安卓设备（安卓工坊）', '当前可用的设备（用 android_screen / android_input / android_app 时可以不传 serial）：', ...lines].join('\n')
          },
        }), 'android-forge: device context')
      } catch (error) {
        logger.warn?.(`android-forge: device context failed: ${String(error)}`)
      }
    }
  })

  ctx.inject(['webServer'], webCtx => {
    for (const route of createRoutes({ ctx, settings, env, devices, tasks, actions, avd, emulator, external, streamer, files, logger })) {
      webCtx.effect(() => webCtx.webServer.register(route), `android-forge: route ${route.path}`)
    }
  })

  // A settings change invalidates detection so the next poll sees the new paths.
  ctx.effect(() => settings.subscribe(() => {
    env.invalidate()
    devices.refresh()
  }), 'android-forge: settings invalidation')

  // Abort in-flight work when the plugin unloads; detached emulators stay up and
  // are reconciled from the durable state file on the next activation. Live
  // streams must not keep an adb process (or a device-side loop) alive.
  ctx.effect(() => () => {
    streamer.dispose()
    touch.dispose?.()
    scrcpy.dispose?.()
    perf.dispose?.()
    debugBridge.dispose?.()
    files.dispose?.()
    tasks.dispose()
  }, 'android-forge: task and stream cleanup')

  logger.debug?.(`android-forge: settings at ${settings.filePath}`)
}






