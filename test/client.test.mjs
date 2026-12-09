/**
 * Browser-half test for dsh-android-forge/client.js without a browser.
 *
 * `client.js` is a plain module body: it registers a factory with
 * `window.__ModuleLoader__` and receives React through that factory's
 * `require`. This file feeds the factory a miniature React implementation
 * (elements, hooks, effects with cleanups, portals), a fake `document`, a fake
 * locale service, and a fake `fetch` that answers the documented Host routes
 * with one realistic state frame. It then renders the page and the settings
 * section and drives them through their handlers.
 *
 * What it proves: the four slots register with the agreed ids, the device tab
 * draws one card per device, a start action posts the documented body, a
 * refused settings write keeps the draft and shows the failure, the settings
 * section renders every field, and the poller stops when the last surface
 * unmounts.
 */

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const failures = []
/** Every mounted renderer, so one failing case cannot leak timers into the next. */
const runtimes = new Set()

async function test(name, body) {
  try {
    await body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`not ok - ${name}`)
    console.log(error instanceof Error ? error.stack : error)
    for (const runtime of runtimes) {
      try {
        runtime.unmount()
      } catch {
        /* best effort */
      }
    }
  }
}

// --------------------------------------------------------------- mini React

const FRAGMENT = Symbol.for('react.fragment')

/** A React small enough to run the module headlessly, real enough to test hooks. */
function createRuntime() {
  /** One hook/state record per component type; the tree is rendered serially. */
  const instances = new Map()
  let current = null
  let flushQueue = []

  function instanceOf(type) {
    let instance = instances.get(type)
    if (instance === undefined) {
      instance = { hooks: [], cursor: 0, effects: [] }
      instances.set(type, instance)
    }
    return instance
  }

  function slot(initial) {
    const instance = current
    const index = instance.cursor++
    if (!(index in instance.hooks)) instance.hooks[index] = initial
    return { instance, index }
  }

  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const merged = props === null || props === undefined ? {} : { ...props }
      if (children.length === 1) merged.children = children[0]
      else if (children.length > 1) merged.children = children
      return { type, props: merged, key: merged.key }
    },
    useState(initial) {
      const { instance, index } = slot(typeof initial === 'function' ? initial() : initial)
      return [
        instance.hooks[index],
        next => {
          instance.hooks[index] = typeof next === 'function' ? next(instance.hooks[index]) : next
        },
      ]
    },
    useReducer(reducer, initial) {
      const { instance, index } = slot(initial)
      return [
        instance.hooks[index],
        action => {
          instance.hooks[index] = reducer(instance.hooks[index], action)
        },
      ]
    },
    useRef(initial) {
      const { instance, index } = slot({ current: initial })
      return instance.hooks[index]
    },
    useMemo(factory) {
      const { instance, index } = slot(undefined)
      if (!(index in instance.hooks)) instance.hooks[index] = factory()
      return instance.hooks[index]
    },
    useCallback(fn) {
      return fn
    },
    useEffect(fn, deps) {
      const instance = current
      const index = instance.cursor++
      const previous = instance.effects[index]
      const changed = previous === undefined
        || deps === undefined
        || previous.deps === undefined
        || deps.length !== previous.deps.length
        || deps.some((value, at) => value !== previous.deps[at])
      const entry = { fn, deps, cleanup: previous === undefined ? undefined : previous.cleanup, pending: changed }
      instance.effects[index] = entry
      if (changed) flushQueue.push({ instance, entry })
    },
  }

  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(child => renderNode(child))
    if (typeof node === 'object' && node.type === 'portal') return renderNode(node.props.children)
    if (typeof node.type === 'function' && node.type !== FRAGMENT) {
      const instance = instanceOf(node.type)
      const previous = current
      current = instance
      instance.cursor = 0
      let output
      try {
        output = node.type(node.props ?? {})
      } finally {
        current = previous
      }
      return renderNode(output)
    }
    if (node.type === FRAGMENT) return renderNode(node.props?.children)
    const element = {
      type: node.type,
      key: node.key,
      props: { ...node.props, children: renderNode(node.props?.children) },
    }
    // Refs point at the rendered element, which is the closest thing to a DOM
    // node this renderer has; the viewer measures `imgRef.current`, so a test
    // can bolt `getBoundingClientRect`/natural size onto it.
    const ref = node.props?.ref
    if (ref !== null && typeof ref === 'object') ref.current = element
    return element
  }

  function flushEffects() {
    while (flushQueue.length > 0) {
      const queue = flushQueue
      flushQueue = []
      for (const job of queue) {
        if (typeof job.entry.cleanup === 'function') job.entry.cleanup()
        const result = job.entry.fn()
        job.entry.cleanup = typeof result === 'function' ? result : undefined
        job.entry.pending = false
      }
    }
  }

  return {
    React,
    render(component, props) {
      const tree = renderNode({ type: component, props: props ?? {} })
      flushEffects()
      return tree
    },
    /** Run every effect cleanup, as React does on unmount. */
    unmount() {
      for (const instance of instances.values()) {
        for (const entry of instance.effects) {
          if (entry === undefined) continue
          if (typeof entry.cleanup === 'function') entry.cleanup()
          entry.cleanup = undefined
        }
      }
    },
  }
}

// ------------------------------------------------------------- fake document

const docListeners = new Map()
const documentStub = {
  baseURI: 'http://localhost:62188/dsh-android-forge-test/',
  body: { id: 'document.body' },
  visibilityState: 'visible',
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, new Set())
    docListeners.get(type).add(fn)
  },
  removeEventListener(type, fn) {
    docListeners.get(type)?.delete(fn)
  },
}
globalThis.document = documentStub
globalThis.window = {
  __ModuleLoader__: { load(definition) { captured.definition = definition } },
  localStorage: { getItem: () => null, setItem: () => {} },
}
const captured = { definition: null }

await import(pathToFileURL(join(import.meta.dirname, '..', 'packages', 'core', 'client.js')).href)
assert.notEqual(captured.definition, null, 'client.js must register a module loader factory')

function createReactDom() {
  return {
    createPortal(child, container) {
      return { type: 'portal', props: { children: child }, container }
    },
  }
}

// ------------------------------------------------------------------ fixtures

const NOW = 1_700_000_000_000
const IMAGE = 'system-images;android-35;google_apis;x86_64'

function frame(overrides = {}) {
  return {
    ok: true,
    at: NOW,
    settings: {
      version: 1,
      toolchain: 'auto',
      paths: { sdkDir: '', javaHome: '', adb: '', emulator: '', avdmanager: '', sdkmanager: '', androidCli: '', gradle: '' },
      emulator: { gpu: 'auto', headless: false, coldBoot: false, ramMb: 2048, cores: 2, portStart: 5554, extraArgs: '', bootTimeoutMs: 180000, wipeOnStart: false, startAfterCreate: false },
      disabledExternal: ['ldplayer-0'],
      external: [],
      defaults: { serial: '', grantPermissions: true, adbTimeoutMs: 60000 },
      build: { gradleTasks: 'assembleDebug', timeoutMs: 600000, javaRelease: '', minSdk: 24, targetSdk: 35, keystore: '' },
      screenshots: { dir: '', keep: 50 },
      ui: { refreshSeconds: 5, preview: true },
      stream: { fps: 8, idleSeconds: 20, maxWidth: 720 },
      control: {
        longPressMs: 700, tapMovePx: 10, wheelScroll: true,
        scrollSpeed: 0.6, dragMode: 'gesture', showRipple: true,
      },
      signing: {
        keystore: 'C:\\Users\\me\\.dsh\\android-forge\\release.keystore',
        alias: 'release',
        storePassword: '',
        keyPassword: '',
        storePasswordEnv: 'FORGE_STORE_PASS',
        keyPasswordEnv: '',
      },
    },
    env: {
      sdkDir: 'E:\\AndroidSDK',
      sdkValid: true,
      sdkSource: 'ANDROID_HOME',
      tools: { adb: 'E:\\AndroidSDK\\platform-tools\\adb.exe', emulator: 'E:\\AndroidSDK\\emulator\\emulator.exe', androidCli: 'C:\\Android\\android.exe', javac: 'C:\\jdk\\bin\\javac.exe', gradle: 'C:\\gradle\\gradle.bat' },
      emulator: { path: 'E:\\AndroidSDK\\emulator\\emulator.exe', version: '37.3.10.0', installed: true, acceleration: { available: true, detail: 'WHPX usable' } },
      androidCli: { path: 'C:\\Android\\android.exe', version: '1.1.0', available: true },
      java: { home: 'C:\\Program Files\\Java\\latest\\jdk-27', version: '27', valid: true },
      gradle: { kind: 'wrapper', path: 'C:\\gradle\\gradle.bat', version: '8.11.1', available: true },
      health: { level: 'warn', problems: [{ code: 'no-system-image', level: 'warn', message: '没有安装系统镜像。', fix: 'sdkmanager "system-images;android-35;google_apis;x86_64"' }] },
      capabilities: { adb: true, emulator: true },
      sdk: {
        systemImages: [{ id: IMAGE, packageId: IMAGE, apiLevel: 35, tag: 'google_apis', abi: 'x86_64', path: 'E:\\img' }],
        platforms: [{ id: 'android-35', apiLevel: 35 }],
        buildTools: [{ id: '35.0.0' }],
      },
      avds: [{ name: 'Pixel_9_API_35' }],
    },
    devices: [
      {
        id: 'avd:Pixel_9_API_35', kind: 'avd', provider: 'sdk', name: 'Pixel_9_API_35',
        serial: 'emulator-5556', status: 'running', model: 'sdk_gphone64_x86_64',
        androidVersion: '15', abi: 'x86_64', resolution: '1080x2400', apiLevel: 35,
        avdName: 'Pixel_9_API_35', image: IMAGE,
        startable: true, stoppable: true, removable: true, wipeable: true, actionsDisabledReason: '',
      },
      {
        id: 'avd:Pixel_7_API_34', kind: 'avd', provider: 'sdk', name: 'Pixel_7_API_34',
        serial: 'emulator-5558', status: 'booting', abi: 'x86_64', apiLevel: 34,
        startable: false, stoppable: true, removable: false, wipeable: false,
        actionsDisabledReason: '正在启动，等它启动完成再操作。', taskId: 'task-boot-1',
      },
      {
        id: 'ext:mumu-0', kind: 'external', provider: 'mumu', name: 'MuMu 模拟器 12',
        serial: 'emulator-5554', status: 'running', abi: 'x86_64', apiLevel: 35,
        startable: false, stoppable: false, removable: false, wipeable: false,
        actionsDisabledReason: '外部模拟器由它自己的管理器控制。', externalId: 'mumu-0',
      },
    ],
    external: [
      { id: 'mumu-0', kind: 'mumu', name: 'MuMu 模拟器 12', adbAddress: '127.0.0.1:16384', running: true, enabled: true, managerPath: 'C:\\mumu\\MuMuManager.exe', instanceIndex: 0 },
      { id: 'ldplayer-0', kind: 'ldplayer', name: 'LDPlayer 9', adbAddress: '127.0.0.1:5555', running: false, enabled: false, managerPath: 'C:\\LDPlayer\\ldconsole.exe', instanceIndex: 0 },
    ],
    tasks: [
      {
        id: 'task-boot-1', kind: 'emulator-boot', title: '启动 Pixel_7_API_34', status: 'running',
        percent: 46, message: '等待 sys.boot_completed…', startedAt: NOW - 32000, durationMs: 32000,
        running: true, logs: ['emulator: port 5558', 'boot_completed: false'],
      },
      {
        id: 'task-install-1', kind: 'install', title: '安装 app-debug.apk', status: 'succeeded',
        percent: 100, message: '已安装 com.example.quickbuild', durationMs: 8400, running: false, logs: ['Success'],
      },
    ],
    shots: { 'avd:Pixel_9_API_35': { at: NOW - 60000, width: 1080, height: 2400 } },
    storage: { settingsPath: 'C:\\Users\\me\\.dsh\\android-forge\\settings.json' },
    ...overrides,
  }
}

/** Toolchain payload shaped like `POST /toolchain {action:'state'}`. */
function toolchainState(overrides = {}) {
  const root = 'C:\\Users\\me\\.dsh\\android-forge\\toolchains'
  return {
    ok: true,
    dirs: { root, jdks: `${root}\\jdks`, gradles: `${root}\\gradles`, downloads: `${root}\\downloads` },
    inUse: { javaHome: 'C:\\Program Files\\Java\\jdk-21', gradle: 'C:\\gradle-8.11.1\\bin\\gradle.bat', javaVersion: '21', gradleVersion: '8.11.1' },
    jdks: [
      {
        id: 'jdk-21', home: 'C:\\Program Files\\Java\\jdk-21', version: '21.0.5', major: 21,
        vendor: 'Eclipse Temurin', source: 'JAVA_HOME', inUse: true,
        javac: 'C:\\Program Files\\Java\\jdk-21\\bin\\javac.exe', gradleCompatible: true, note: '',
      },
      {
        id: 'jdk-27', home: 'C:\\Program Files\\Java\\latest\\jdk-27', version: '27', major: 27,
        vendor: 'Oracle', source: 'common-dir', inUse: false, javac: '',
        gradleCompatible: false, note: 'Gradle 8.11 不支持 JDK 27，需要 21 或更低。',
      },
      {
        id: 'jdk-17', home: 'C:\\Java\\jdk-17', version: '17.0.12', major: 17,
        vendor: 'Microsoft', source: 'registry', inUse: false,
        javac: 'C:\\Java\\jdk-17\\bin\\javac.exe', gradleCompatible: null,
        note: '还没有检测到 Gradle，无法判断兼容性。',
      },
    ],
    gradles: [
      { id: 'gradle-wrapper', path: 'C:\\Users\\me\\.gradle\\wrapper\\dists\\gradle-8.11.1-bin\\x\\bin\\gradle.bat', version: '8.11.1', kind: 'wrapper-cache', inUse: true, note: '' },
      { id: 'gradle-path', path: 'C:\\Gradle\\gradle-8.5\\bin\\gradle.bat', version: '8.5', kind: 'path', inUse: false, note: '不在当前设置里' },
    ],
    installs: [{ kind: 'jdk', version: '21', path: `${root}\\jdks\\jdk-21`, bytes: 190_000_000 }],
    running: [],
    ...overrides,
  }
}

/** A mutable stand-in for the Host's toolchain service (state flips on writes). */
function toolchainStub(overrides) {
  return {
    state: toolchainState(overrides),
    versions: {
      ok: true,
      source: 'live',
      jdks: [
        { version: '21', label: 'Eclipse Temurin 21.0.5', vendor: 'Eclipse Temurin', url: 'https://example/jdk21.zip', bytes: 190_000_000 },
        { version: '17', label: 'Eclipse Temurin 17.0.12', vendor: 'Eclipse Temurin', url: 'https://example/jdk17.zip', bytes: 180_000_000 },
      ],
      gradles: [
        { version: '8.11.1', url: 'https://example/gradle-8.11.1-bin.zip', bytes: 130_000_000 },
        { version: '8.5', url: 'https://example/gradle-8.5-bin.zip', bytes: 120_000_000 },
      ],
    },
  }
}

/** Performance payloads shaped like `POST /perf` answers (30 samples of a plausible run). */
function perfStub() {
  const samples = []
  for (let index = 0; index < 30; index += 1) {
    samples.push({
      ts: NOW - 30000 + index * 1000,
      cpuPercentApp: 12 + Math.sin(index / 3) * 6 + index * 0.3,
      pssKbApp: 210000 + index * 900 + Math.sin(index / 5) * 8000,
      rssKbApp: 260000 + index * 500,
      jankPercent: 2 + Math.cos(index / 4) * 1.5,
      recentFps: 58 + Math.sin(index / 6) * 4,
      thermalStatus: index > 20 ? 2 : 1,
      batteryTempC: 30 + index * 0.05,
      systemFreeKb: 3000000 - index * 5000,
    })
  }
  const summary = {
    count: samples.length,
    durationSec: 30,
    cpu: { avg: 14.2, p95: 22.4, max: 27.9 },
    pss: { avg: 218400, p95: 226100, max: 231700 },
    fps: { avg: 57.8, min: 49 },
    jank: { avg: 3.1, max: 7.4 },
    thermalChanges: 2,
  }
  return {
    summary,
    samples,
    sessions: [
      { id: 'sess-a', serial: 'emulator-5556', package: 'com.example.quickbuild', status: 'stopped', startedAt: NOW - 600000, endedAt: NOW - 540000, intervalMs: 1000, sampleCount: 60, title: 'v1 · com.example.quickbuild' },
      { id: 'sess-b', serial: 'emulator-5556', package: 'com.example.quickbuild', status: 'stopped', startedAt: NOW - 300000, endedAt: NOW - 240000, intervalMs: 1000, sampleCount: 58, title: 'v2 · com.example.quickbuild' },
      { id: 'sess-c', serial: 'emulator-5556', package: 'com.example.quickbuild', status: 'running', startedAt: NOW - 20000, endedAt: null, intervalMs: 1000, sampleCount: 20, title: 'v2 retest' },
    ],
    snapshot: {
      ok: true,
      at: NOW,
      serial: 'emulator-5556',
      package: 'com.example.quickbuild',
      pid: 4711,
      app: {
        cpuPercent: 23.4, pssKb: 218400, rssKb: 261120, privateDirtyKb: 190000,
        javaHeapKb: 40960, nativeHeapKb: 32768, graphicsKb: 51200, codeKb: 102400, stackKb: 4096,
      },
      system: {
        loadAvg: [1.82, 1.44, 1.21],
        totalMemKb: 7900000, freeMemKb: 2450000,
        dataTotalKb: 57000000, dataFreeKb: 18400000,
        cpu: [],
      },
      gfx: { totalFrames: 1800, jankyFrames: 62, jankPercent: 3.4, p50: 12, p90: 34, p95: 52, p99: 96 },
      fps: { recentFps: 58, spanMs: 3000, frameCount: 174 },
      thermal: { status: 2, statusLabel: '轻度升温' },
      thermalAvailable: true,
      battery: { level: 87, temperatureC: 31.5, charging: true },
      notes: ['SurfaceFlinger 统计来自 dumpsys gfxinfo，最多覆盖最近 120 帧。'],
    },
  }
}
/** Release-signing payload shaped like `POST /signing {action:'current'}`. */
function signingStub(overrides = {}) {
  return {
    current: {
      ok: true,
      keystore: 'C:\\Users\\me\\.dsh\\android-forge\\release.keystore',
      keystoreExists: true,
      alias: 'release',
      storePasswordSource: 'env',
      keyPasswordSource: 'settings',
      storePasswordMasked: '••••••',
      keyPasswordMasked: '••••',
      keytool: 'C:\\jdk\\bin\\keytool.exe',
      ready: true,
      message: '发布签名已就绪。',
    },
    aliases: ['release'],
    ...overrides,
  }
}
/** Fake Host: answers the state read and records every POST. */
function stubFetch(options = {}) {
  const calls = []
  const previous = globalThis.fetch
  const state = options.frame ?? frame()
  const toolchain = options.toolchain ?? toolchainStub()
  globalThis.fetch = async (url, init = {}) => {
    const text = String(url)
    const method = init.method ?? 'GET'
    const body = init.body === undefined ? null : JSON.parse(init.body)
    calls.push({ url: text, method, body })
    const reply = (value, status = 200) => ({
      ok: status < 400,
      status,
      json: async () => value,
    })
    if (text.includes('/state') || text.includes('/probe')) return reply(state)
    if (text.includes('/stream-status')) {
      const value = options.streamStatus === undefined
        ? { ok: true, serial: 'emulator-5556', active: true, fps: 8, at: NOW, width: 1080, height: 2400, watchers: 1, error: '' }
        : (typeof options.streamStatus === 'function' ? options.streamStatus(calls.length) : options.streamStatus)
      return reply(value, Number.isFinite(value.status) ? value.status : 200)
    }
    if (text.includes('/stream') || text.includes('/frame')) return reply({ ok: true })
    if (text.includes('/control')) {
      if (options.controlFailure !== undefined) return reply({ ok: false, message: options.controlFailure })
      if (options.touchUnavailable === true && body?.action === 'touch') {
        return reply({ ok: false, message: '实时触控不可用。' })
      }
      if (typeof options.controlReply === 'function') {
        return reply(options.controlReply(body ?? {}))
      }
      return reply({ ok: true, message: '已执行。' })
    }
    if (text.includes('/ui')) {
      if (body !== null && body.tree === true) {
        const treeNodes = [
          { label: '搜索项目', text: '', desc: '搜索', id: 'search', class: 'android.widget.EditText', clickable: true, scrollable: false, editable: true, focusable: true, enabled: true, x: 540, y: 250, bounds: { x1: 72, y1: 180, x2: 1008, y2: 320 }, path: '0/1' },
          { label: '首页改版', text: '首页改版', desc: '', id: 'row_1', class: 'android.widget.LinearLayout', clickable: true, scrollable: true, editable: false, focusable: true, enabled: true, x: 540, y: 492, bounds: { x1: 72, y1: 379, x2: 1008, y2: 606 }, path: '0/2' },
          { label: '开始构建', text: '开始构建', desc: '', id: 'btn_build', class: 'android.widget.Button', clickable: true, scrollable: false, editable: false, focusable: true, enabled: true, x: 540, y: 1348, bounds: { x1: 72, y1: 1276, x2: 1008, y2: 1421 }, path: '0/2/1' },
        ]
        return reply({
          ok: true, width: 1080, height: 2400, source: 'uiautomator', nodeCount: treeNodes.length,
          tree: { children: [] },
          nodes: body.all === false ? treeNodes.filter(node => node.clickable === true) : treeNodes,
        })
      }
      return reply(options.uiReply ?? {
        ok: true,
        width: 1080,
        height: 2400,
        source: 'uiautomator',
        nodes: [{
          label: '开始构建', text: '开始构建', desc: '', id: 'btn_start', class: 'android.widget.Button',
          x: 540, y: 1200, clickable: true, scrollable: false, editable: false,
          bounds: { x1: 140, y1: 1120, x2: 940, y2: 1280 },
        }],
      })
    }
    if (text.includes('/signing')) {
      const host = options.signing ?? signingStub()
      if (body === null) return reply({ ok: false, error: 'signing needs a body' }, 400)
      if (body.action === 'current') return reply(host.current)
      if (body.action === 'generate') {
        host.current = {
          ...host.current,
          keystore: typeof body.keystore === 'string' && body.keystore !== '' ? body.keystore : host.current.keystore,
          alias: typeof body.alias === 'string' && body.alias !== '' ? body.alias : host.current.alias,
          ready: true,
          keystoreExists: true,
        }
        return reply({
          ok: true, path: host.current.keystore, alias: host.current.alias,
          validityDays: body.validityDays ?? 10000, keySize: 2048, message: '已生成。', settings: state.settings,
        })
      }
      if (body.action === 'describe') {
        if (host.describeFailure !== undefined) return reply({ ok: false, message: host.describeFailure }, 400)
        return reply({ ok: true, path: host.current.keystore, aliases: host.aliases, entryTypes: ['PrivateKeyEntry'], message: '' })
      }
      return reply({ ok: false, error: 'unknown signing action ' + body.action }, 400)
    }    if (text.includes('/tests')) {
      if (body === null) return reply({ ok: false, error: 'tests needs a body' }, 400)
      if (body.action === 'run') {
        if (options.testsFailure !== undefined) return reply({ ok: false, message: options.testsFailure }, 400)
        if (options.testsSoftFailure !== undefined) return reply({ ok: false, message: options.testsSoftFailure }, 200)
        return reply({
          ok: true, mode: body.mode, taskOk: true,
          results: [
            { suite: 'com.example.CalcTest', name: 'adds', classname: 'com.example.CalcTest', status: 'passed', timeSec: 0.012 },
            {
              suite: 'com.example.CalcTest', name: 'divides', classname: 'com.example.CalcTest', status: 'failed', timeSec: 0.031,
              failureMessage: 'java.lang.ArithmeticException: divide by zero', file: 'CalcTest.kt', line: 42,
            },
            { suite: 'com.example.CalcTest', name: 'formats', classname: 'com.example.CalcTest', status: 'skipped', timeSec: 0 },
          ],
          summary: {
            total: 3, passed: 1, failed: 1, skipped: 1, durationMs: 1840,
            slowest: [{ name: 'divides', timeMs: 31 }],
            failures: [{ name: 'divides', message: 'divide by zero' }],
          },
          files: [{
            relative: 'app/build/test-results/testDebugUnitTest/TEST-com.example.CalcTest.xml',
            bytes: 4096, mtimeMs: NOW, kind: 'junit', cases: 3,
          }],
          truncated: false, durationMs: 2100,
          output: '> Task :app:testDebugUnitTest\n\nCalcTest > divides FAILED\n  java.lang.ArithmeticException\n\n3 tests completed, 1 failed',
          message: '3 个用例：1 通过，1 失败，1 跳过。',
        })
      }
      if (body.action === 'results') {
        return reply({
          ok: true,
          files: [{
            relative: 'app/build/test-results/testDebugUnitTest/TEST-com.example.CalcTest.xml',
            bytes: 4096, mtimeMs: NOW, kind: 'junit', cases: 3,
          }],
        })
      }
      if (body.action === 'am') {
        if (options.amFailure !== undefined) return reply({ ok: false, message: options.amFailure }, 400)
        return reply({
          ok: true, tests: 12, failures: 2, ignored: 1,
          output: 'INSTRUMENTATION_STATUS: class=com.example.CalcInstrumentedTest\nOK (10 tests)',
          message: '',
        })
      }
      return reply({ ok: false, error: `unknown tests action ${body.action}` }, 400)
    }
    if (text.includes('/debug')) {
      if (body === null) return reply({ ok: false, error: 'debug needs a body' }, 400)
      const debugSessions = [{
        sessionId: 'dbg-1', serial: 'emulator-5556', package: 'com.example.quickbuild',
        pid: 4711, port: 8700, state: 'suspended', commands: 3,
        startedAt: NOW, uptimeMs: 12000, lastEvent: 'breakpoint hit',
      }]
      if (body.action === 'attach') {
        if (options.debugAttachFailure !== undefined) return reply({ ok: false, message: options.debugAttachFailure }, 400)
        return reply({ ok: true, sessionId: 'dbg-1', pid: 4711, port: 8700, message: '已附加到 com.example.quickbuild。' })
      }
      if (body.action === 'list') return reply({ ok: true, sessions: debugSessions, jdbPath: 'C:\\jdk\\bin\\jdb.exe', message: '' })
      if (body.action === 'status') return reply({ ok: true, session: debugSessions[0], message: '' })
      if (body.action === 'crash') {
        return reply({
          ok: true, text: 'E AndroidRuntime: FATAL EXCEPTION: main',
          entries: [
            { level: 'E', tag: 'AndroidRuntime', message: 'FATAL EXCEPTION: main' },
            { level: 'W', tag: 'Choreographer', message: 'Skipped 32 frames' },
          ],
          message: '',
        })
      }
      if (body.action === 'stop') return reply({ ok: true, message: '已断开。', cleanup: true })
      const outputs = {
        break: 'Set breakpoint com.example.MainActivity:42',
        resume: 'Breakpoint hit at com.example.MainActivity:42',
        locals: 'this = {count=3}',
        print: 'result = 42',
      }
      return reply({
        ok: true, output: outputs[body.action] ?? `${body.action} ok`, message: '',
        command: body.action, suspended: body.action !== 'resume', thread: 'main', error: undefined,
      })
    }    if (text.includes('/file?')) {
      if (options.downloadFailure !== undefined) return reply({ ok: false, error: options.downloadFailure }, 404)
      return reply({ ok: true })
    }
    if (text.includes('/files')) {
      if (body === null) return reply({ ok: false, error: 'files needs a body' }, 400)
      if (body.action === 'list') {
        if (options.filesFailure !== undefined) return reply({ ok: false, message: options.filesFailure }, 400)
        if (options.filesSoftFailure !== undefined) return reply({ ok: false, message: options.filesSoftFailure }, 200)
        const listing = body.path === '/sdcard'
          ? [
              { name: 'Download', path: '/sdcard/Download', type: 'dir', size: 0, bytes: 0, mtime: NOW },
              { name: 'notes.txt', path: '/sdcard/notes.txt', type: 'file', size: 12, bytes: 12, mtime: NOW },
            ]
          : [
              { name: 'build.log', path: '/sdcard/Download/build.log', type: 'file', size: 2048, bytes: 2048, mtime: NOW },
            ]
        const entries = options.filesEmpty === true ? [] : listing
        return reply({
          ok: true, path: body.path, parent: body.path === '/sdcard' ? '/' : '/sdcard',
          entries, count: entries.length,
          space: { totalKb: 1000000, usedKb: 400000, freeKb: 600000 }, message: '',
        })
      }
      if (body.action === 'mkdir') return reply({ ok: true, path: body.path, message: '已创建' })
      if (body.action === 'remove') {
        if (options.filesSoftActionFailure !== undefined) return reply({ ok: false, message: options.filesSoftActionFailure }, 200)
        return reply({ ok: true, message: '已删除' })
      }
      if (body.action === 'rename') return reply({ ok: true, message: '已重命名' })
      if (body.action === 'upload') return reply({ ok: true, path: `${body.path}/${body.name}`, bytes: 3, message: '' })
      return reply({ ok: false, error: `unknown files action ${body.action}` }, 400)
    }    if (text.includes('/perf')) {
      const host = options.perf ?? perfStub()
      if (body === null) return reply({ ok: false, error: 'perf needs a body' }, 400)
      if (body.action === 'snapshot') return reply(host.snapshot)
      if (body.action === 'monitor-start') {
        return reply({ ok: true, sessionId: 'sess-live', taskId: 'task-perf-1', message: '开始采样。' })
      }
      if (body.action === 'monitor-stop') {
        return reply({ ok: true, sessionId: body.sessionId, status: 'stopped', sampleCount: host.summary.count })
      }
      if (body.action === 'sessions') return reply({ ok: true, sessions: host.sessions })
      if (body.action === 'report') {
        return reply({
          ok: true, sessionId: body.sessionId, summary: host.summary, samples: host.samples,
          csvPath: 'C:\\work\\android-forge\\perf\\perf-sess-a.csv', csvBytes: 4096, message: '',
        })
      }
      if (body.action === 'compare') {
        return reply({
          ok: true,
          base: { ...host.summary },
          target: {
            ...host.summary,
            cpu: { avg: 10.4, p95: 18, max: 21 },
            pss: { avg: 206000, p95: 214000, max: 219000 },
            fps: { avg: 59.2, min: 52 },
            jank: { avg: 1.8, max: 4 },
          },
          delta: { cpuAvg: -3.8, pssAvg: -12400, fpsAvg: 1.4, jankAvg: -1.3 },
          verdict: '目标版本 CPU 更低、帧率更高、掉帧更少。',
        })
      }
      if (body.action === 'trace') {
        return reply({ ok: true, path: 'C:\\work\\android-forge\\perf\\trace-171234.json', bytes: 5242880, seconds: body.seconds, message: '' })
      }
      return reply({ ok: false, error: 'unknown perf action ' + body.action }, 400)
    }    if (text.includes('/toolchain')) {
      if (body === null || body.action === 'state') return reply(toolchain.state)
      if (body.action === 'versions') return reply(toolchain.versions)
      if (body.action === 'use') {
        for (const entry of toolchain.state.jdks) entry.inUse = body.kind === 'jdk' && entry.home === body.path
        for (const entry of toolchain.state.gradles) entry.inUse = body.kind === 'gradle' && entry.path === body.path
        toolchain.state.inUse = {
          ...toolchain.state.inUse,
          ...(body.kind === 'jdk' ? { javaHome: body.path } : { gradle: body.path }),
        }
        return reply({ ok: true, message: '已切换。', settings: state.settings })
      }
      if (body.action === 'install') {
        toolchain.state.running = [{ taskId: 'task-tool-1', kind: body.kind, version: body.version, percent: 42, message: '正在下载 42%…' }]
        return reply({ ok: true, taskId: 'task-tool-1', message: '开始下载。' })
      }
      if (body.action === 'cancel') {
        toolchain.state.running = []
        return reply({ ok: true, message: '已取消' })
      }
      if (body.action === 'remove') {
        toolchain.state.installs = toolchain.state.installs.filter(entry => !(entry.kind === body.kind && entry.version === body.version))
        return reply({ ok: true, message: '已删除。' })
      }
      return reply({ ok: false, error: `unknown toolchain action ${body.action}` }, 400)
    }
    if (text.includes('/settings')) {
      if (options.settingsFailure !== undefined) return reply({ ok: false, code: options.settingsFailure.code, error: options.settingsFailure.error }, 400)
      const next = JSON.parse(JSON.stringify(state))
      if (body.section !== undefined) next.settings[body.section] = { ...next.settings[body.section], ...body.patch }
      else Object.assign(next.settings, body.patch)
      return reply({ ok: true, settings: next.settings })
    }
    if (text.includes('/avd')) {
      const avdBody = body ?? {}
      if (avdBody.action === 'config') {
        if (options.avdConfigFailure !== undefined) return reply({ ok: false, message: options.avdConfigFailure }, 400)
        return reply({
          ok: true, name: avdBody.avd, path: `C:\\Users\\me\\.android\\avd\\${avdBody.avd}.avd`,
          values: { ramMb: 2048, cores: 2, gpu: 'auto', diskSize: '8G', headless: false },
          editable: [
            { key: 'ramMb', label: 'RAM (MB)', kind: 'number', min: 512, max: 8192, unit: 'MB', current: 2048, description: 'Guest memory' },
            { key: 'cores', label: 'CPU cores', kind: 'number', min: 1, max: 8, current: 2 },
            { key: 'gpu', label: 'GPU mode', kind: 'enum', values: ['auto', 'host', 'swiftshader_indirect', 'off'], current: 'auto' },
            { key: 'diskSize', label: 'Disk size', kind: 'size', current: '8G' },
            { key: 'headless', label: 'Headless', kind: 'boolean', current: false },
          ],
          message: '',
        })
      }
      if (avdBody.action === 'config-set') {
        if (options.avdConfigSetFailure !== undefined) return reply({ ok: false, message: options.avdConfigSetFailure }, 400)
        return reply({ ok: true, name: avdBody.avd, applied: Object.keys(avdBody.config ?? {}).length, message: '需要重启后生效。' })
      }
      if (avdBody.action === 'snapshots') {
        return reply({
          ok: true, name: avdBody.avd, path: `C:\\Users\\me\\.android\\avd\\${avdBody.avd}.avd\\snapshots`,
          items: [
            { name: 'snap-a', bytes: 209715200, mtimeMs: NOW - 3600000, current: true },
            { name: 'snap-b', bytes: 104857600, mtimeMs: NOW - 7200000, current: false },
          ],
          totalBytes: 314572800,
          message: '',
        })
      }
      if (avdBody.action === 'snapshot-save' || avdBody.action === 'snapshot-load' || avdBody.action === 'snapshot-delete') {
        return reply({
          ok: true, name: avdBody.avd, message: `${avdBody.action} ok`,
          ...(avdBody.action === 'snapshot-load' ? { booted: true } : {}),
        })
      }
      return reply({ ok: true, profiles: [{ id: 'pixel_7', name: 'Pixel 7', oem: 'google' }] })
    }
    if (text.includes('/device')) {
      if (options.deviceFailure !== undefined) return reply({ ok: false, message: options.deviceFailure })
      if (body !== null && body.action === 'current') {
        return reply({
          ok: true,
          focus: 'com.example.quickbuild/.MainActivity',
          package: 'com.example.quickbuild',
          component: 'com.example.quickbuild/.MainActivity',
          message: 'com.example.quickbuild',
        })
      }
      if (body !== null && body.action === 'record') {
        return reply({
          ok: true, path: 'C:\\work\\android-forge\\android-forge\\shots\\screen-20261207-1740.mp4',
          bytes: 1048576, seconds: body.seconds, durationMs: 10000, message: '已录制。',
        })
      }
      return reply({ ok: true, message: 'started', taskId: 'task-boot-1' })
    }
    if (text.includes('/external')) return reply({ ok: true, message: 'connected' })
    if (text.includes('/task')) {
      if (options.taskCancelFailure !== undefined && body?.action === 'cancel') {
        return reply({ ok: false, code: 'task/not-cancelable', error: options.taskCancelFailure }, 200)
      }
      return reply({ ok: true, task: state.tasks[0] })
    }
    if (text.includes('/adb')) {
      if (options.connectOutput !== undefined) return reply({ ok: true, stdout: options.connectOutput, stderr: '', code: 0 })
      return reply({ ok: true, stdout: 'ok\n', stderr: '', code: 0 })
    }
    return reply({ ok: false, error: `unknown route ${text}` }, 404)
  }
  return {
    calls,
    toolchain,
    restore() { globalThis.fetch = previous },
  }
}

/** Mount the plugin with a fake context and return its registrations. */
function mount(seed) {
  const runtime = createRuntime()
  const ReactDOM = createReactDom()
  const registrations = []
  const tabTypes = []
  const openedTabs = []
  const dictionaries = {}
  const locale = {
    register(_ns, id, dictionary) {
      dictionaries[id] = dictionary
      return () => {}
    },
    bind: () => key => (dictionaries.en ?? {})[key] ?? key,
  }
  const sidebarRightTabs = {
    register(config) {
      tabTypes.push(config)
      return () => {}
    },
    get(id) {
      return tabTypes.find(entry => entry.id === id || entry.kind === id)
    },
  }
  const sidebarRight = {
    openTab(kind, options) {
      openedTabs.push({ kind, options })
    },
  }
  const ctx = {
    get(name) {
      if (name === 'locale') return locale
      if (name === 'layout') return { selectPanel() {} }
      if (name === 'sidebarRight') return sidebarRight
      if (name === 'sidebarRightTabs') return sidebarRightTabs
      return undefined
    },
    effect(callback) { callback(); return () => {} },
    sidebarRight,
    sidebarRightTabs,
    slots: {
      inject: (_name, callback) => { callback(); return () => {} },
      register: (registration, component) => { registrations.push({ registration, component }); return () => {} },
    },
  }
  runtimes.add(runtime)
  const plugin = captured.definition.factory(name => {
    if (name === 'react') return runtime.React
    if (name === 'react-dom') return ReactDOM
    throw new Error(`unexpected require(${name})`)
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'])
  plugin.apply(ctx)
  // Seed the frame the poller would have delivered: the first render of a real
  // mount can already see data because the store caches the last answer.
  plugin.__store.__setFrame(seed ?? frame())
  const of = slot => registrations.filter(entry => entry.registration.name === slot)
  const sectionWith = id => of('settings.section').find(entry => entry.registration.id === id)
  const iconWith = id => of('settings.section.icon').find(entry => entry.registration.id === id)
  return {
    runtime,
    plugin,
    registrations,
    render: runtime.render,
    unmount: runtime.unmount,
    sections: of('settings.section'),
    icons: of('settings.section.icon'),
    mains: of('main'),
    sidebars: of('sidebar.panellist'),
    rightPanels: of('sidebar.right.pane.tab'),
    headerActions: of('conversation.session.header.actions'),
    tabTypes,
    openedTabs,
    sectionIcon: id => iconWith(id)?.component,
    page: of('main').find(entry => entry.registration.key === 'android-forge')?.component,
    console: of('main').find(entry => entry.registration.key === 'android-forge-console')?.component,
    rightPanel: of('sidebar.right.pane.tab')[0]?.component,
    headerAction: of('conversation.session.header.actions')[0]?.component,
    settings: sectionWith('android-forge')?.component,
    toolchain: sectionWith('android-forge-toolchain')?.component,
    controlSettings: sectionWith('android-forge-control')?.component,
    sidebar: of('sidebar.panellist').find(entry => entry.registration.id === 'android-forge'),
    consoleSidebar: of('sidebar.panellist').find(entry => entry.registration.id === 'android-forge-console'),
    settingsIcon: iconWith('android-forge')?.component,
  }
}

// ------------------------------------------------------------- tree helpers

function strings(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) strings(child, out)
    return out
  }
  if (typeof node === 'object' && node.props !== undefined) strings(node.props.children, out)
  return out
}

function find(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (predicate(node)) return node
  return find(node.props?.children, predicate)
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.props?.children, predicate, out)
  return out
}

const byClass = name => node => node.props?.className === name
function buttonWithText(node, label) {
  return find(node, element => element.type === 'button' && strings(element.props?.children).join('').trim() === label)
}
function inputWithLabel(node, label) {
  return find(node, element => element.type === 'input' && element.props?.['aria-label'] === label)
}
/** A tab button by its label prefix: the visible text carries a count chip too. */
function tabWithPrefix(node, prefix) {
  return find(node, element => element.type === 'button'
    && element.props?.role === 'tab'
    && strings(element.props?.children).join('').startsWith(prefix))
}
const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * The viewer picture with a fixed 400×400 box and an 800×1600 device screen.
 * Letterbox math: scale 0.25, offsetX 100, offsetY 0 — so device (400, 800)
 * sits at client (200, 200).
 */
function viewerStage(tree) {
  const img = find(tree, element => element.type === 'img' && String(element.props?.className ?? '').includes('daf-viewer-img'))
  if (img === undefined) return undefined
  // A 400x400 stage showing a 720x1600 JPEG of a 1080x2400 phone:
  // scale = min(400/720, 400/1600) = 0.25, offsetX = (400 - 720*0.25)/2 = 110.
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400 })
  img.naturalWidth = 720
  img.naturalHeight = 1600
  return img
}

/** Client coordinates for one *device* pixel of the stage above. */
function clientAt(x, y) {
  return { clientX: 110 + (x * 720 / 1080) * 0.25, clientY: (y * 1600 / 2400) * 0.25 }
}

/** viewerFrame() with a custom `settings.control` block. */
function controlFrame(control) {
  const base = viewerFrame()
  return { ...base, settings: { ...base.settings, control } }
}

/** Open the viewer, switch it to the inspector, and select one node by path. */
async function selectByPath(view, path) {
  const { tree } = await openInspector(view)
  const result = resultButtons(tree).find(button => strings(button).join('').includes(path))
  assert.ok(result !== undefined, `no result for path ${path}`)
  result.props.onClick()
  return view.render(view.page, {})
}
/** Open the live viewer from the first device card. */
function openViewer(view) {
  let tree = view.render(view.page, {})
  const control = buttonWithText(findAll(tree, byClass('daf-device'))[0], 'Control')
  assert.ok(control !== undefined, 'the Control action is missing from the card')
  control.props.onClick()
  tree = view.render(view.page, {})
  const img = viewerStage(tree)
  assert.ok(img !== undefined, 'the viewer picture is missing')
  return { tree, img }
}

// -------------------------------------------------------------------- tests

await test('the module registers both pages, both sidebar entries, three settings sections and their icons', async () => {
  const view = mount()
  assert.equal(view.registrations.length, 14)
  assert.equal(view.mains.length, 3, 'workshop page + console page + App Studio')
  assert.equal(view.sidebars.length, 3, 'workshop entry + console entry + App Studio')
  assert.equal(view.sections.length, 3, 'device page + toolchain page + control page')
  assert.equal(view.icons.length, 3)
  assert.equal(view.rightPanels.length, 1, 'right-sidebar tab body')
  assert.equal(view.headerActions.length, 1, 'session-header button')
  assert.equal(view.tabTypes.length, 1, 'right-sidebar tab type')

  const page = view.registrations.find(entry => entry.registration.name === 'main').registration
  assert.equal(page.key, 'android-forge')
  assert.equal(page.locale, 'android-forge')

  const tabType = view.tabTypes[0]
  assert.equal(tabType.id, 'dsh-android-forge')
  assert.equal(tabType.kind, 'android-forge')
  assert.equal(tabType.title(), 'Android')
  assert.equal(tabType.guide[0].id, 'android-forge')
  const rightPanel = view.rightPanels[0].registration
  assert.equal(rightPanel.name, 'sidebar.right.pane.tab')
  assert.equal(rightPanel.key, 'dsh-android-forge')
  assert.equal(typeof view.rightPanel, 'function')

  const sidebar = view.sidebar.registration
  assert.equal(sidebar.id, 'android-forge')
  assert.equal(sidebar.order, 12)
  assert.equal(typeof sidebar.label, 'function')
  assert.equal(sidebar.label(), 'Android workshop')
  assert.equal(typeof view.sidebar.component, 'function')

  const section = view.sections.find(entry => entry.registration.id === 'android-forge').registration
  assert.equal(section.order, 30)
  assert.equal(typeof section.label, 'function')
  assert.equal(section.label(), 'Android workshop')

  const toolchain = view.sections.find(entry => entry.registration.id === 'android-forge-toolchain').registration
  assert.equal(toolchain.order, 31)
  assert.equal(toolchain.locale, 'android-forge')
  assert.equal(typeof toolchain.label, 'function')
  assert.equal(toolchain.label(), 'Toolchain')
  assert.equal(typeof view.toolchain, 'function')

  const icon = view.icons.find(entry => entry.registration.id === 'android-forge').registration
  assert.equal(icon.id, 'android-forge')
  assert.equal(typeof view.settingsIcon, 'function')
  // The icon receives `{ size, active }` and must draw in currentColor.
  const iconTree = view.render(view.settingsIcon, { size: 16, active: true })
  assert.equal(iconTree.type, 'svg')
  assert.equal(iconTree.props.width, 16)
  assert.equal(iconTree.props.stroke, 'currentColor')

  const toolchainIcon = view.sectionIcon('android-forge-toolchain')
  assert.equal(typeof toolchainIcon, 'function')
  const toolchainTree = view.render(toolchainIcon, { size: 16, active: false })
  assert.equal(toolchainTree.type, 'svg')
  assert.equal(toolchainTree.props.stroke, 'currentColor')

  // Second sidebar entry + its main registration: the console page.
  const consoleMain = view.mains.find(entry => entry.registration.key === 'android-forge-console').registration
  assert.equal(consoleMain.name, 'main')
  assert.equal(typeof view.console, 'function')
  const consoleSidebar = view.consoleSidebar.registration
  assert.equal(consoleSidebar.id, 'android-forge-console')
  assert.equal(consoleSidebar.order, 13)
  assert.equal(consoleSidebar.label(), 'Control desk')

  const control = view.sections.find(entry => entry.registration.id === 'android-forge-control').registration
  assert.equal(control.order, 32)
  assert.equal(control.label(), 'Controls')
  const controlIcon = view.sectionIcon('android-forge-control')
  assert.equal(typeof controlIcon, 'function')
  assert.equal(view.render(controlIcon, { size: 16 }).type, 'svg')
})

await test('the right sidebar tab shows the running device and opens from the header', async () => {
  const view = mount()
  const tree = view.render(view.rightPanel, {})
  const text = strings(tree).join('\n')
  assert.ok(text.includes('Pixel_9_API_35'), `the running device must be listed:\n${text}`)
  assert.ok(text.includes('Refresh') || text.includes('刷新'), 'the refresh control is missing')
  const select = find(tree, element => element.type === 'select')
  assert.ok(select !== undefined, 'no device picker in the sidebar pane')

  const inject = view.headerActions[0].registration.inject()
  assert.equal(typeof inject.open, 'function')
  inject.open()
  assert.deepEqual(view.openedTabs, [{ kind: 'android-forge', options: undefined }])
  view.unmount()
})

await test('the page lists one device card per device, with the provider badge and status pill', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    const tree = view.render(view.page, {})
    const cards = findAll(tree, byClass('daf-device'))
    assert.equal(cards.length, 3, 'three devices in the frame')
    assert.equal(findAll(tree, byClass('daf-device'))[0].props['data-status'], 'running')

    const text = strings(tree).join('\n')
    assert.ok(text.includes('Pixel_9_API_35'), 'device name missing')
    assert.ok(text.includes('MuMu'), 'provider badge missing')
    assert.ok(text.includes('Running') && text.includes('Booting'), 'status pills missing')
    assert.ok(text.includes('emulator-5556'), 'serial missing')
    assert.ok(text.includes('API 35'), 'api level missing')
    // The blocked card states its reason inline instead of silently disabling.
    assert.ok(text.includes('正在启动，等它启动完成再操作。'), 'disabled reason missing')

    // Every action button is present on the first card.
    const first = cards[0]
    const labels = findAll(first, element => element.type === 'button').map(button => strings(button.props.children).join('').trim())
    for (const label of ['Start', 'Stop', 'Cold boot', 'Wipe data', 'Delete', 'Screenshot', 'Install APK', 'adb command']) {
      assert.ok(labels.includes(label), `missing action ${label}: ${labels.join(', ')}`)
    }
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('pressing Start posts the documented device action', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    const tree = view.render(view.page, {})
    const card = findAll(tree, byClass('daf-device'))[0]
    const start = buttonWithText(card, 'Start')
    assert.ok(start !== undefined, 'start button missing')
    start.props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.method === 'POST' && call.url.includes('/device'))
    assert.ok(post !== undefined, 'no device POST')
    assert.deepEqual(post.body, { action: 'start', id: 'avd:Pixel_9_API_35' })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a cold boot sends the same action with coldBoot, and delete needs one confirmation', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    const card = findAll(tree, byClass('daf-device'))[0]

    buttonWithText(card, 'Delete').props.onClick()
    const asked = view.render(view.page, {})
    const askedText = strings(asked).join('\n')
    assert.ok(askedText.includes('Confirm delete'), 'delete must ask once')
    assert.ok(askedText.includes('Deletes the AVD and its disk images. This cannot be undone.'), 'delete warning missing')
    assert.equal(stub.calls.filter(call => call.method === 'POST').length, 0, 'first click must not post')

    const confirming = findAll(asked, byClass('daf-device'))[0]
    buttonWithText(confirming, 'Confirm delete').props.onClick()
    await settle(30)
    const del = stub.calls.find(call => call.method === 'POST' && call.body?.action === 'delete')
    assert.ok(del !== undefined, 'confirm must post delete')
    assert.deepEqual(del.body, { action: 'delete', id: 'avd:Pixel_9_API_35' })

    tree = view.render(view.page, {})
    buttonWithText(findAll(tree, byClass('daf-device'))[0], 'Cold boot').props.onClick()
    await settle(30)
    const cold = stub.calls.filter(call => call.method === 'POST' && call.body?.action === 'start').pop()
    assert.deepEqual(cold.body, { action: 'start', id: 'avd:Pixel_9_API_35', coldBoot: true })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused device action surfaces the Host sentence on the card', async () => {
  const stub = stubFetch({ deviceFailure: '设备没在运行，无法截图。' })
  try {
    const view = mount()
    const tree = view.render(view.page, {})
    buttonWithText(findAll(tree, byClass('daf-device'))[0], 'Screenshot').props.onClick()
    await settle(30)
    const after = view.render(view.page, {})
    const text = strings(after).join('\n')
    assert.ok(text.includes('Failed: 设备没在运行，无法截图。'), `Host sentence missing:\n${text}`)
    view.unmount()
  } finally {
    stub.restore()
  }
})

/** One running AVD: the viewer tests drive exactly one card, so the shared-hook
 *  renderer has one card instance and the picture ref always points at it. */
function viewerFrame() {
  const base = frame()
  const device = {
    ...base.devices[0],
    // Device pixels of the touch space; the encoded frame may be smaller.
    stream: { active: true, fps: 8, at: NOW, width: 1080, height: 2400, watchers: 1, mediaType: 'image/jpeg', error: '' },
  }
  return { ...base, devices: [device], tasks: [] }
}
await test('the Control action opens the live viewer on the stream picture', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { tree, img } = openViewer(view)
    assert.ok(find(tree, byClass('daf-viewer')) !== undefined, 'the viewer overlay is missing')
    assert.ok(img.props.src.includes('/stream?id=avd%3APixel_9_API_35'), `stream src missing: ${img.props.src}`)
    assert.equal(img.props.draggable, false, 'the picture must not be draggable')
    assert.ok(strings(tree).join('\n').includes('emulator-5556'), 'header metadata missing')

    await settle(30)
    const after = view.render(view.page, {})
    const text = strings(after).join('\n')
    assert.ok(text.includes('8 fps'), `fps badge missing from /stream-status: ${text}`)
    assert.ok(text.includes('live'), 'live badge missing')
    // The status poll is the only reader of /stream-status, and it is a GET.
    const status = stub.calls.filter(call => call.url.includes('/stream-status'))
    assert.ok(status.length >= 1)
    assert.equal(status[0].method, 'GET')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a tap on the stage streams DOWN and UP in device pixels', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    // down and up inside the 8 px / 400 ms window: one tap at the pressed point.
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerUp(clientAt(540, 1200))
    await settle(80)
    const posts = stub.calls.filter(call => call.method === 'POST' && call.url.includes('/control'))
    const touches = posts.filter(call => call.body?.action === 'touch' && call.body?.phase !== 'warm')
    assert.deepEqual(touches.map(call => call.body.phase), ['begin', 'end'])
    assert.deepEqual([touches[0].body.x, touches[0].body.y], [540, 1200])
    assert.deepEqual([touches[1].body.x, touches[1].body.y], [540, 1200])
    // The press feedback is a rendered ripple at the press point.
    const tapped = view.render(view.page, {})
    const ripple = find(tapped, byClass('daf-viewer-ripple'))
    assert.ok(ripple !== undefined, 'no press ripple')
    assert.ok(Number.parseFloat(ripple.props.style.left) > 0)
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a pointer inside the letterbox is not a device tap', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    // clientX 40 is left of the drawn area (offsetX 110).
    img.props.onPointerDown({ clientX: 40, clientY: 200 })
    img.props.onPointerUp({ clientX: 40, clientY: 200 })
    await settle(30)
    assert.equal(stub.calls.filter(call => call.method === 'POST' && call.url.includes('/control') && call.body?.phase !== 'warm').length, 0)
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a drag streams DOWN, MOVE and UP while the finger moves', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerMove(clientAt(900, 1200))
    // The drag line is drawn while the finger is down.
    const dragging = view.render(view.page, {})
    const line = find(dragging, element => element.type === 'line')
    assert.ok(line !== undefined, 'no drag line while dragging')
    assert.ok(Number(line.props.x2) > Number(line.props.x1), 'the drag line did not follow the pointer')
    viewerStage(dragging)
    img.props.onPointerUp(clientAt(900, 1200))
    await settle(80)
    const touches = stub.calls
      .filter(call => call.method === 'POST' && call.url.includes('/control'))
      .map(call => call.body)
      .filter(body => body?.action === 'touch' && body?.phase !== 'warm')
    assert.deepEqual(touches.map(body => body.phase), ['begin', 'move', 'end'])
    assert.deepEqual([touches[0].x, touches[0].y], [540, 1200])
    assert.deepEqual([touches[1].x, touches[1].y], [900, 1200])
    assert.deepEqual([touches[2].x, touches[2].y], [900, 1200])
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('an old Host without the live channel falls back to tap and gesture', async () => {
  const stub = stubFetch({ frame: viewerFrame(), touchUnavailable: true })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerUp(clientAt(540, 1200))
    await settle(80)
    const posts = stub.calls.filter(call => call.method === 'POST' && call.url.includes('/control')).map(call => call.body)
    assert.ok(posts.some(body => body?.action === 'tap'), 'the fallback tap is missing')
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerMove(clientAt(900, 1200))
    img.props.onPointerUp(clientAt(900, 1200))
    await settle(80)
    const drag = stub.calls
      .filter(call => call.method === 'POST' && call.url.includes('/control'))
      .map(call => call.body)
      .find(body => body?.action === 'gesture')
    assert.ok(drag !== undefined, 'the fallback gesture is missing')
    assert.ok(drag.points.length >= 2)
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a toolbar key posts its raw key, and typed text posts the line', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let { tree } = openViewer(view)
    buttonWithText(tree, 'Back').props.onClick()
    await settle(20)
    const keyPost = stub.calls.filter(call => call.method === 'POST' && call.url.includes('/control')).pop()
    assert.deepEqual(keyPost.body, { id: 'avd:Pixel_9_API_35', action: 'key', key: 'back' })

    inputWithLabel(tree, 'Text to type').props.onChange({ target: { value: 'hello' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Send').props.onClick()
    await settle(20)
    const textPost = stub.calls.filter(call => call.method === 'POST' && call.url.includes('/control')).pop()
    assert.deepEqual(textPost.body, { id: 'avd:Pixel_9_API_35', action: 'text', text: 'hello' })
    tree = view.render(view.page, {})
    assert.equal(inputWithLabel(tree, 'Text to type').props.value, '', 'a sent line clears')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused text keeps what was typed and says why', async () => {
  const stub = stubFetch({ frame: viewerFrame(), controlFailure: '没有找到焦点输入框，请先点一下输入框。' })
  try {
    const view = mount(viewerFrame())
    let { tree } = openViewer(view)
    inputWithLabel(tree, 'Text to type').props.onChange({ target: { value: '你好' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Send').props.onClick()
    await settle(30)
    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Action failed: 没有找到焦点输入框，请先点一下输入框。'), `failure text missing:\n${text}`)
    assert.equal(inputWithLabel(tree, 'Text to type').props.value, '你好', 'the draft must survive a refusal')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the element overlay posts /ui and a box click taps its device point', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { tree } = openViewer(view)
    buttonWithText(tree, 'Elements').props.onClick()
    await settle(30)
    const after = view.render(view.page, {})
    const uiCall = stub.calls.find(call => call.method === 'POST' && call.url.includes('/ui'))
    assert.ok(uiCall !== undefined, 'no /ui POST')
    assert.deepEqual(uiCall.body, { id: 'avd:Pixel_9_API_35' })

    const box = find(after, byClass('daf-viewer-box'))
    assert.ok(box !== undefined, 'no element box drawn')
    // device → image (x0.6667) → stage (x0.25), plus offsetX 110:
    // left = 110 + 140/6 = 133.33, width = 800/6 = 133.33,
    // top = 1120/6 = 186.67, height = 160/6 = 26.67.
    const near = (actual, expected) => Math.abs(Number.parseFloat(actual) - expected) < 0.05
    assert.ok(near(box.props.style.left, 133.33), `left was ${box.props.style.left}`)
    assert.ok(near(box.props.style.top, 186.67), `top was ${box.props.style.top}`)
    assert.ok(near(box.props.style.width, 133.33), `width was ${box.props.style.width}`)
    assert.ok(near(box.props.style.height, 26.67), `height was ${box.props.style.height}`)
    assert.equal(box.props.title, '开始构建')

    box.props.onClick()
    await settle(20)
    const post = stub.calls.filter(call => call.method === 'POST' && call.url.includes('/control')).pop()
    assert.deepEqual(post.body, { id: 'avd:Pixel_9_API_35', action: 'tap', x: 540, y: 1200 })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('closing the viewer removes the picture and stops the status poll', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { tree } = openViewer(view)
    await settle(30)
    const before = stub.calls.filter(call => call.url.includes('/stream-status')).length
    assert.ok(before >= 1)

    buttonWithText(tree, 'Close').props.onClick()
    const closed = view.render(view.page, {})
    assert.equal(find(closed, byClass('daf-viewer')), undefined, 'the overlay stayed open')
    const picture = find(closed, element => element.type === 'img' && String(element.props?.className ?? '').includes('daf-viewer-img'))
    assert.equal(picture, undefined, 'the stream <img> must be removed on close')

    view.unmount()
    const atUnmount = stub.calls.filter(call => call.url.includes('/stream-status')).length
    await settle(2300)
    const atEnd = stub.calls.filter(call => call.url.includes('/stream-status')).length
    assert.equal(atUnmount, before, `a status call slipped between close and unmount: ${atUnmount} vs ${before}`)
    assert.equal(atEnd, before, `the status poll kept running: ${atEnd} vs ${before}`)
  } finally {
    stub.restore()
  }
})

await test('a stream error shows the Host sentence with retry and the static fallback', async () => {
  const stub = stubFetch({ frame: viewerFrame(), streamStatus: { ok: false, error: '画面流已断开：设备没有响应。' } })
  try {
    const view = mount(viewerFrame())
    openViewer(view)
    await settle(30)
    const after = view.render(view.page, {})
    const text = strings(after).join('\n')
    assert.ok(text.includes('Live screen failed'), `failure title missing:\n${text}`)
    assert.ok(text.includes('画面流已断开：设备没有响应。'), `Host sentence missing:\n${text}`)
    assert.ok(buttonWithText(after, 'Retry') !== undefined, 'retry button missing')
    assert.ok(buttonWithText(after, 'Static screenshot') !== undefined, 'static fallback missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a device that is not running says so instead of blaming the stream', async () => {
  const stub = stubFetch({ frame: viewerFrame(), streamStatus: { ok: false, code: 'stream/no-device', error: '设备没有在运行。' } })
  try {
    const view = mount(viewerFrame())
    openViewer(view)
    await settle(30)
    const after = view.render(view.page, {})
    const text = strings(after).join('\n')
    assert.ok(text.includes('The device is not running'), `not-running title missing:\n${text}`)
    assert.ok(text.includes('Start it from the device card'), 'not-running body missing')
    assert.ok(!text.includes('Live screen failed'), 'a stopped device is not a stream failure')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the adb console posts its arguments with the device serial', async () => {  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    buttonWithText(findAll(tree, byClass('daf-device'))[0], 'adb command').props.onClick()
    tree = view.render(view.page, {})
    const input = inputWithLabel(tree, 'adb arguments')
    assert.ok(input !== undefined, 'adb input missing')
    input.props.onChange({ target: { value: 'shell getprop ro.product.model' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Run').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.method === 'POST' && call.url.includes('/adb'))
    assert.ok(post !== undefined, 'no adb POST')
    assert.deepEqual(post.body, { args: ['shell', 'getprop', 'ro.product.model'], serial: 'emulator-5556' })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the settings section writes through the settings route after a debounce', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.settings, { close() {} })
    const cores = inputWithLabel(tree, 'CPU cores')
    assert.ok(cores !== undefined, 'CPU cores field missing')
    assert.equal(cores.props.value, '2', 'field starts from the Host document')
    cores.props.onChange({ target: { value: '6' } })
    tree = view.render(view.settings, { close() {} })
    assert.equal(inputWithLabel(tree, 'CPU cores').props.value, '6', 'draft is shown immediately')
    assert.equal(stub.calls.filter(call => call.method === 'POST').length, 0, 'write is debounced')
    await settle(600)
    const post = stub.calls.find(call => call.method === 'POST' && call.url.includes('/settings'))
    assert.ok(post !== undefined, 'no settings POST')
    assert.deepEqual(post.body, { section: 'emulator', patch: { cores: 6 } })
    tree = view.render(view.settings, { close() {} })
    assert.ok(strings(tree).join('\n').includes('Saved.'), 'saved notice missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused settings write shows the failure and keeps what was typed', async () => {
  const stub = stubFetch({ settingsFailure: { code: 'invalid-value', error: '内存必须在 0 到 64000 之间。' } })
  try {
    const view = mount()
    let tree = view.render(view.settings, { close() {} })
    const ram = inputWithLabel(tree, 'Memory (MB)')
    ram.props.onChange({ target: { value: '999999' } })
    tree = view.render(view.settings, { close() {} })
    await settle(600)
    tree = view.render(view.settings, { close() {} })
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Could not save: 内存必须在 0 到 64000 之间。'), `failure text missing:\n${text}`)
    assert.equal(inputWithLabel(tree, 'Memory (MB)').props.value, '999999', 'the draft must survive a refused write')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the settings section renders every group and field', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    const tree = view.render(view.settings, { close() {} })
    const text = strings(tree).join('\n')
    for (const heading of ['Toolchain', 'Detected tools', 'Path overrides', 'Emulator defaults', 'External emulators', 'Build defaults', 'Interface', 'Live screen']) {
      assert.ok(text.includes(heading), `missing group ${heading}`)
    }
    for (const label of ['SDK directory', 'JAVA_HOME', 'emulator', 'avdmanager', 'sdkmanager', 'android CLI', 'gradle']) {
      assert.ok(text.includes(label), `missing path field ${label}`)
    }
    assert.ok(text.includes('E:\\AndroidSDK'), 'detected SDK path missing')
    assert.ok(text.includes('acceleration available'), 'acceleration state missing')
    assert.ok(text.includes('Re-detect'), 're-detect button missing')
    // Every interactive control the contract lists.
    assert.equal(findAll(tree, element => element.type === 'select').length, 1, 'the gpu select')
    assert.equal(findAll(tree, element => element.props?.role === 'switch').length, 4, 'headless, two external enable switches, preview')
    assert.equal(findAll(tree, element => element.props?.role === 'radio').length, 3, 'three toolchains')
    assert.equal(findAll(tree, element => element.type === 'input').length, 22, '8 paths + 13 numeric/text fields + the host:port box')
    assert.ok(text.includes('MuMu') && text.includes('LDPlayer 9'), 'external emulator list missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the create tab offers the images, the profiles and the external emulators', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    tabWithPrefix(tree, 'New').props.onClick()
    tree = view.render(view.page, {})
    await settle(30)
    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('New emulator'), 'create card missing')
    assert.ok(text.includes('API 35 · google_apis · x86_64'), 'system image option missing')
    assert.ok(text.includes('Any (default profile)'), 'profile picker missing')
    assert.ok(text.includes('Pixel 7'), 'profile list from the avd route missing')
    assert.ok(text.includes('Connect an external emulator'), 'external card missing')
    assert.ok(text.includes('127.0.0.1:16384'), 'detected external address missing')
    // A name that breaks the AVD rule is refused before anything is posted.
    const name = inputWithLabel(tree, 'Name')
    name.props.onChange({ target: { value: 'bad name!' } })
    tree = view.render(view.page, {})
    assert.ok(strings(tree).join('\n').includes('Use 1–64 letters'), 'name validation missing')
    const create = buttonWithText(tree, 'Create')
    assert.equal(create.props.disabled, true, 'create must stay disabled for an invalid name')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused manual adb connect is not painted as success', async () => {
  const stub = stubFetch({ connectOutput: 'cannot connect to 127.0.0.1:5555: 由于目标计算机积极拒绝，无法连接。 (10061)' })
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    tabWithPrefix(tree, 'New').props.onClick()
    tree = view.render(view.page, {})
    inputWithLabel(tree, 'Manual connect').props.onChange({ target: { value: '127.0.0.1:5555' } })
    tree = view.render(view.page, {})
    const connectButtons = findAll(tree, element => element.type === 'button' && strings(element.props?.children).join('') === 'Connect')
    assert.ok(connectButtons.length > 0, 'no Connect button')
    connectButtons[connectButtons.length - 1].props.onClick()
    await settle(50)
    const text = strings(view.render(view.page, {})).join('\n')
    assert.ok(text.includes('cannot connect'), `the adb sentence must be shown:\n${text}`)
    assert.ok(!text.includes('Connected'), 'a refused connect must not say Connected')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the logs tab lists tasks with progress, status and a log tail', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    tabWithPrefix(tree, 'Logs').props.onClick()
    tree = view.render(view.page, {})
    const tasks = findAll(tree, byClass('daf-task'))
    assert.equal(tasks.length, 2, 'one row per task')
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Running') && text.includes('Done'), 'task statuses missing')
    assert.ok(text.includes('等待 sys.boot_completed…'), 'task message missing')
    assert.equal(findAll(tree, element => element.props?.role === 'progressbar').length, 2, 'progress bars missing')

    buttonWithText(tasks[0], 'Logs').props.onClick()
    tree = view.render(view.page, {})
    assert.ok(strings(tree).join('\n').includes('emulator: port 5558'), 'log tail missing')

    // Cancel asks once before it posts.
    const cancel = buttonWithText(findAll(tree, byClass('daf-task'))[0], 'Cancel')
    assert.ok(cancel !== undefined, 'cancel button missing')
    cancel.props.onClick()
    tree = view.render(view.page, {})
    assert.ok(strings(tree).join('\n').includes('Confirm cancel'), 'cancel must ask once')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused cancel is reported instead of disappearing', async () => {
  const stub = stubFetch({ taskCancelFailure: '任务已经结束，取消不了。' })
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    tabWithPrefix(tree, 'Logs').props.onClick()
    tree = view.render(view.page, {})
    buttonWithText(findAll(tree, byClass('daf-task'))[0], 'Cancel').props.onClick()
    tree = view.render(view.page, {})
    buttonWithText(findAll(tree, byClass('daf-task'))[0], 'Confirm cancel').props.onClick()
    await settle(40)
    const text = strings(view.render(view.page, {})).join('\n')
    assert.ok(text.includes('任务已经结束'), `the refusal must be visible:\n${text}`)
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('an SDK-less machine explains itself instead of showing an empty page', async () => {
  const base = frame()
  const broken = frame({
    env: {
      ...base.env,
      sdkValid: false,
      sdkDir: '',
      health: {
        level: 'error',
        problems: [{
          code: 'sdk-missing',
          level: 'error',
          message: '没有找到 Android SDK。',
          fix: '在设置里把 SDK 目录指向 E:\\AndroidSDK，或用 Android Studio 安装。',
        }],
      },
    },
    devices: [],
  })
  const stub = stubFetch({ frame: broken })
  try {
    const view = mount(broken)
    const tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Android SDK not found'), 'SDK empty state missing')
    assert.ok(text.includes('Fix: 在设置里把 SDK 目录指向 E:\\AndroidSDK，或用 Android Studio 安装。'), 'exact fix text missing')
    assert.ok(text.includes('Settings → Android workshop'), 'settings hint missing')
    assert.equal(findAll(tree, byClass('daf-device')).length, 0)
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the poller runs while a surface is mounted and stops when the last one unmounts', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    assert.equal(view.plugin.__store.__running(), false, 'no polling before a surface mounts')
    view.render(view.page, {})
    assert.equal(view.plugin.__store.__running(), true, 'the page must start the poller')
    view.unmount()
    assert.equal(view.plugin.__store.__running(), false, 'unmounting the last surface stops the poller')

    // A hidden document skips the request but keeps the timer armed.
    const view2 = mount()
    const second = mount()
    void second
    view2.render(view2.settings, { close() {} })
    assert.equal(view2.plugin.__store.__running(), true)
    documentStub.visibilityState = 'hidden'
    const before = stub.calls.length
    await settle(40)
    assert.equal(stub.calls.length, before, 'a hidden document must not poll')
    documentStub.visibilityState = 'visible'
    view2.unmount()
    assert.equal(view2.plugin.__store.__running(), false)
  } finally {
    stub.restore()
  }
})

/** Render the toolchain page against a fresh fake Host (state and catalogue are fetched on mount). */
async function renderToolchain(options) {
  const stub = stubFetch(options)
  const view = mount()
  view.render(view.toolchain, { close() {} })
  await settle(20)
  const tree = view.render(view.toolchain, { close() {} })
  return { stub, view, tree }
}

/** A toolchain row (JDK, Gradle or install) whose text contains `marker`. */
function toolchainRowWith(node, marker) {
  return findAll(node, element => String(element.props?.className ?? '').includes('daf-tc-entry'))
    .find(row => strings(row).join('\n').includes(marker))
}

await test('the toolchain page lists every JDK and Gradle, with paths and notes', async () => {
  const { view, tree } = await renderToolchain()
  try {
    const text = strings(tree).join('\n')
    assert.ok(text.includes('JDK 21.0.5'), `JDK 21 row missing:\n${text}`)
    assert.ok(text.includes('JDK 27') && text.includes('JDK 17.0.12'), 'other JDK rows missing')
    assert.ok(text.includes('Gradle 8.11.1') && text.includes('Gradle 8.5'), 'Gradle rows missing')
    assert.ok(text.includes('C:\\Program Files\\Java\\jdk-21'), 'JDK path missing')
    assert.ok(text.includes('in use'), 'in-use mark missing')
    assert.ok(text.includes('JAVA_HOME') && text.includes('registry'), 'source badges missing')
    assert.ok(text.includes('Gradle 8.11 不支持 JDK 27'), 'incompatible note missing')
    assert.ok(text.includes('javac missing'), 'javac warning missing')
    assert.ok(text.includes('unknown'), 'the undecidable compatibility badge missing')
    assert.ok(text.includes('wrapper cache') && text.includes('on PATH'), 'Gradle kind badges missing')
    assert.ok(text.includes('C:\\Users\\me\\.dsh\\android-forge\\toolchains'), 'install directory missing')
    assert.ok(text.includes('installed here'), 'the installs list is missing')
  } finally {
    view.unmount()
  }
})

await test('使用 on a JDK row posts its home path, and the row turns in-use', async () => {
  const { stub, view, tree } = await renderToolchain()
  try {
    const row = toolchainRowWith(tree, 'JDK 27')
    assert.ok(row !== undefined, 'JDK 27 row missing')
    buttonWithText(row, 'Use').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.body?.action === 'use')
    assert.ok(post !== undefined, 'no use POST')
    assert.deepEqual(post.body, { action: 'use', kind: 'jdk', path: 'C:\\Program Files\\Java\\latest\\jdk-27' })

    const after = view.render(view.toolchain, {})
    const updated = toolchainRowWith(after, 'JDK 27')
    assert.ok(String(updated.props.className).includes('is-in-use'), 'the used row must mark itself')
    assert.equal(buttonWithText(updated, 'Use'), undefined, 'an in-use row has no Use button')
  } finally {
    view.unmount()
  }
})

await test('使用 on a Gradle row posts the gradle path', async () => {
  const { stub, view, tree } = await renderToolchain()
  try {
    buttonWithText(toolchainRowWith(tree, 'Gradle 8.5'), 'Use').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.body?.action === 'use')
    assert.deepEqual(post.body, { action: 'use', kind: 'gradle', path: 'C:\\Gradle\\gradle-8.5\\bin\\gradle.bat' })
  } finally {
    view.unmount()
  }
})

await test('installing a JDK posts kind and version and shows the running task', async () => {
  const { stub, view, tree } = await renderToolchain()
  try {
    const selects = findAll(tree, element => element.type === 'select')
    assert.equal(selects.length, 2, 'one catalogue per kind')
    assert.ok(strings(selects[0]).join('\n').includes('Eclipse Temurin 21.0.5'), 'the JDK catalogue labels missing')
    selects[0].props.onChange({ target: { value: '17' } })
    let next = view.render(view.toolchain, {})
    buttonWithText(next, 'Download and install').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'install')
    assert.ok(post !== undefined, 'no install POST')
    assert.deepEqual(post.body, { action: 'install', kind: 'jdk', version: '17' })

    next = view.render(view.toolchain, {})
    const bars = findAll(next, element => element.props?.role === 'progressbar')
    assert.ok(bars.length >= 1, 'no progress bar while the task runs')
    assert.equal(bars[0].props['aria-valuenow'], 42)
    assert.ok(strings(next).join('\n').includes('正在下载 42%…'), 'the task message missing')
  } finally {
    view.unmount()
  }
})

await test('cancelling an install posts the task id', async () => {
  const { stub, view, tree } = await renderToolchain()
  try {
    buttonWithText(tree, 'Download and install').props.onClick()
    await settle(40)
    let next = view.render(view.toolchain, {})
    buttonWithText(next, 'Cancel').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.body?.action === 'cancel')
    assert.ok(post !== undefined, 'no cancel POST')
    assert.deepEqual(post.body, { action: 'cancel', taskId: 'task-tool-1' })
    next = view.render(view.toolchain, {})
    assert.equal(findAll(next, element => element.props?.role === 'progressbar').length, 0, 'the bar must stop after cancel')
  } finally {
    view.unmount()
  }
})

await test('deleting an install asks once and posts once', async () => {
  const { stub, view, tree } = await renderToolchain()
  try {
    const row = toolchainRowWith(tree, 'installed here')
    assert.ok(row !== undefined, 'the installs row missing')
    buttonWithText(row, 'Delete').props.onClick()
    const asked = view.render(view.toolchain, {})
    assert.ok(strings(asked).join('\n').includes('Confirm delete'), 'no confirmation step')
    assert.ok(strings(asked).join('\n').includes('Deletes the downloaded files'), 'no delete warning')
    assert.equal(stub.calls.filter(call => call.body?.action === 'remove').length, 0, 'the first click must not post')

    buttonWithText(toolchainRowWith(asked, 'installed here'), 'Confirm delete').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.body?.action === 'remove')
    assert.deepEqual(post.body, { action: 'remove', kind: 'jdk', version: '21', path: 'C:\\Users\\me\\.dsh\\android-forge\\toolchains\\jdks\\jdk-21' })
  } finally {
    view.unmount()
  }
})

await test('an incompatible JDK in use shows its note and the JDK 21 shortcut', async () => {
  const host = toolchainStub()
  host.state.jdks[0].inUse = false
  host.state.jdks[1].inUse = true
  host.state.inUse = { ...host.state.inUse, javaHome: host.state.jdks[1].home }
  const { stub, view, tree } = await renderToolchain({ toolchain: host })
  try {
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Gradle 8.11 不支持 JDK 27'), `the incompatibility must be prominent:\n${text}`)
    const shortcut = buttonWithText(tree, 'Install JDK 21')
    assert.ok(shortcut !== undefined, 'the JDK 21 shortcut is missing')
    shortcut.props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'install')
    assert.deepEqual(post.body, { action: 'install', kind: 'jdk', version: '21-ms' })
  } finally {
    view.unmount()
  }
})

await test('the install directory saves through the toolchains settings section', async () => {
  const { stub, view, tree } = await renderToolchain()
  try {
    const input = inputWithLabel(tree, 'Install directory')
    assert.ok(input !== undefined, 'the directory field is missing')
    input.props.onChange({ target: { value: 'D:\\forge-tools' } })
    const typed = view.render(view.toolchain, {})
    buttonWithText(typed, 'Save').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.url.includes('/settings') && call.body?.section === 'toolchains')
    assert.ok(post !== undefined, 'no toolchains settings POST')
    assert.deepEqual(post.body, { section: 'toolchains', patch: { dir: 'D:\\forge-tools' } })
  } finally {
    view.unmount()
  }
})

await test('a machine without a JDK explains itself instead of showing an empty list', async () => {
  const host = toolchainStub({ jdks: [], inUse: { javaHome: '', gradle: '', javaVersion: '', gradleVersion: '' } })
  const { view, tree } = await renderToolchain({ toolchain: host })
  try {
    const text = strings(tree).join('\n')
    assert.ok(text.includes('No JDK found'), `empty state title missing:\n${text}`)
    assert.ok(text.includes('install one with the download panel'), 'the empty state must point at the install panel')
    assert.ok(text.includes('No JDK is in use'), 'the current card must say nothing is in use')
  } finally {
    view.unmount()
  }
})

await test('a fallback version catalogue says so', async () => {
  const host = toolchainStub()
  host.versions = { ...host.versions, source: 'fallback' }
  const { view, tree } = await renderToolchain({ toolchain: host })
  try {
    assert.ok(strings(tree).join('\n').includes('built-in catalogue'), 'the fallback label is missing')
  } finally {
    view.unmount()
  }
})
/** Open the perf tab and let its first state fetches (sessions) land. */
async function openPerfTab(view) {
  let tree = view.render(view.page, {})
  tabWithPrefix(tree, 'Perf').props.onClick()
  view.render(view.page, {})
  await settle(20)
  return view.render(view.page, {})
}
/** A frame where no device is running (perf's empty state). */
function idleFrame() {
  const base = frame()
  return {
    ...base,
    devices: base.devices.map(device => ({ ...device, status: 'stopped', startable: true, stoppable: false })),
  }
}

await test('the page has a Perf tab that shows the performance sections', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    const tabs = findAll(tree, element => element.props?.role === 'tab')
    assert.equal(tabs.length, 5, 'devices / new / perf / tests / logs')
    assert.ok(strings(tabs[2]).join('').startsWith('Perf'), 'the third tab is Perf')
    tabWithPrefix(tree, 'Perf').props.onClick()
    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Device and app'), 'device/app section missing')
    assert.ok(text.includes('Snapshot') && text.includes('Take snapshot'), 'snapshot section missing')
    assert.ok(text.includes('Continuous monitoring') && text.includes('Start monitoring'), 'monitor section missing')
    assert.ok(text.includes('Sessions') && text.includes('Compare'), 'sessions section missing')
    assert.ok(text.includes('Perfetto trace') && text.includes('Capture trace'), 'trace section missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a snapshot posts the device and package and fills the tiles', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = await openPerfTab(view)
    inputWithLabel(tree, 'Package').props.onChange({ target: { value: 'com.example.quickbuild' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Take snapshot').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'snapshot')
    assert.ok(post !== undefined, 'no snapshot POST')
    assert.deepEqual(post.body, { action: 'snapshot', serial: 'emulator-5556', package: 'com.example.quickbuild' })

    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('23.4%'), `app cpu tile missing:\n${text}`)
    assert.ok(text.includes('213.3 MB'), 'PSS in MB missing')
    assert.ok(text.includes('3.4%'), 'jank tile missing')
    assert.ok(text.includes('1.82 / 1.44 / 1.21'), 'load average missing')
    assert.ok(text.includes('轻度升温'), 'thermal label missing')
    assert.ok(text.includes('87%'), 'battery tile missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('monitoring posts its settings, draws three sparklines and stops with a summary', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = await openPerfTab(view)
    buttonWithText(tree, 'Start monitoring').props.onClick()
    await settle(40)
    const start = stub.calls.find(call => call.body?.action === 'monitor-start')
    assert.ok(start !== undefined, 'no monitor-start POST')
    assert.deepEqual(start.body, {
      action: 'monitor-start', serial: 'emulator-5556', intervalMs: 1000, durationMs: 0,
    })

    // The first live report arrives on the render after the session is set.
    tree = view.render(view.page, {})
    await settle(50)
    tree = view.render(view.page, {})
    const lines = findAll(tree, element => element.type === 'polyline')
    assert.equal(lines.length, 3, 'one sparkline per metric')
    assert.ok(String(lines[0].props.points).split(' ').length > 1, `sparkline points missing: ${lines[0].props.points}`)
    const areas = findAll(tree, element => element.type === 'polygon')
    assert.equal(areas.length, 3, 'each sparkline draws its area')

    buttonWithText(tree, 'Stop').props.onClick()
    await settle(50)
    const stop = stub.calls.find(call => call.body?.action === 'monitor-stop')
    assert.ok(stop !== undefined, 'no monitor-stop POST')
    assert.deepEqual(stop.body, { action: 'monitor-stop', sessionId: 'sess-live' })

    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Metric') && text.includes('peak'), `summary table missing:\n${text}`)
    assert.ok(text.includes('27.9%'), 'CPU peak missing')
    assert.ok(text.includes('C:\\work\\android-forge\\perf\\perf-sess-a.csv'), 'csv path missing')
    assert.equal(findAll(tree, element => element.type === 'polyline').length, 3, 'the recorded run keeps its curves')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the session list renders and Compare posts both ids and the verdict', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = await openPerfTab(view)
    const text = strings(tree).join('\n')
    assert.ok(text.includes('v1 · com.example.quickbuild') && text.includes('v2 · com.example.quickbuild'), 'sessions missing')
    assert.ok(text.includes('recording'), 'the running session badge missing')

    findAll(tree, element => element.type === 'select' && element.props?.['aria-label'] === 'Baseline')[0]
      .props.onChange({ target: { value: 'sess-a' } })
    tree = view.render(view.page, {})
    findAll(tree, element => element.type === 'select' && element.props?.['aria-label'] === 'Target')[0]
      .props.onChange({ target: { value: 'sess-b' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Compare').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'compare')
    assert.ok(post !== undefined, 'no compare POST')
    assert.deepEqual(post.body, { action: 'compare', baseId: 'sess-a', targetId: 'sess-b' })

    tree = view.render(view.page, {})
    const after = strings(tree).join('\n')
    assert.ok(after.includes('目标版本 CPU 更低'), 'verdict missing')
    assert.ok(after.includes('↓') && after.includes('↑'), 'delta arrows missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a session Report shows its summary and csv path inline', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = await openPerfTab(view)
    const sessionRow = findAll(tree, element => String(element.props?.className ?? '') === 'daf-perf-session')[0]
    buttonWithText(sessionRow, 'Report').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'report' && call.body?.sessionId === 'sess-a')
    assert.ok(post !== undefined, 'no report POST')
    tree = view.render(view.page, {})
    assert.ok(strings(tree).join('\n').includes('perf-sess-a.csv'), 'the inline report is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('capturing a trace posts the seconds and shows the saved path', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = await openPerfTab(view)
    findAll(tree, element => element.type === 'select' && element.props?.['aria-label'] === 'Seconds')[0]
      .props.onChange({ target: { value: '30' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Capture trace').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'trace')
    assert.ok(post !== undefined, 'no trace POST')
    assert.deepEqual(post.body, { action: 'trace', serial: 'emulator-5556', seconds: 30 })
    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('trace-171234.json'), 'trace path missing')
    assert.ok(text.includes('5 MB'), 'trace size missing')
    assert.ok(text.includes('ui.perfetto.dev'), 'the Perfetto hint is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('reading the foreground app fills the package field', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = await openPerfTab(view)
    buttonWithText(tree, 'Current app').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'current')
    assert.ok(post !== undefined, 'no device current POST')
    assert.deepEqual(post.body, { action: 'current', id: 'avd:Pixel_9_API_35' })
    tree = view.render(view.page, {})
    assert.equal(inputWithLabel(tree, 'Package').props.value, 'com.example.quickbuild', 'the package field must be filled')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('without a running device the perf tab explains what to do', async () => {
  const stub = stubFetch({ frame: idleFrame() })
  try {
    const view = mount(idleFrame())
    let tree = await openPerfTab(view)
    const text = strings(tree).join('\n')
    assert.ok(text.includes('No device is running'), `empty state missing:\n${text}`)
    assert.ok(text.includes('Performance sampling needs a running device'), 'the explanation must say what to do')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the card Perf action opens the tab with that device selected', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.page, {})
    const cards = findAll(tree, byClass('daf-device'))
    assert.ok(cards.length >= 3)
    buttonWithText(cards[2], 'Perf').props.onClick()
    tree = view.render(view.page, {})
    const perfTab = tabWithPrefix(tree, 'Perf')
    assert.equal(perfTab.props['aria-selected'], 'true', 'the perf tab must become active')
    const deviceSelect = findAll(tree, element => element.type === 'select' && element.props?.['aria-label'] === 'Device')[0]
    assert.equal(deviceSelect.props.value, 'ext:mumu-0', 'the card device must be preselected')
    view.unmount()
  } finally {
    stub.restore()
  }
})
/** Open the viewer and switch it to the layout inspector. */
async function openInspector(view) {
  const opened = openViewer(view)
  const toggle = buttonWithText(opened.tree, 'Inspect')
  assert.ok(toggle !== undefined, 'the Inspect toggle is missing')
  toggle.props.onClick()
  view.render(view.page, {})
  await settle(30)
  const tree = view.render(view.page, {})
  viewerStage(tree)
  return { tree, img: opened.img }
}

const boxesIn = node => findAll(node, element => element.type === 'button' && String(element.props?.className ?? '').includes('daf-viewer-box'))
const resultButtons = node => findAll(node, element => element.type === 'button' && String(element.props?.className ?? '').includes('daf-inspect-result'))

await test('the inspector asks for the flattened tree with paths', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { tree } = await openInspector(view)
    const call = stub.calls.find(entry => entry.body?.tree === true)
    assert.ok(call !== undefined, 'no tree request')
    assert.deepEqual(call.body, { id: 'avd:Pixel_9_API_35', tree: true, all: true })
    assert.equal(boxesIn(tree).length, 3, 'one box per node')
    assert.ok(strings(tree).join('\n').includes('3 nodes'), 'the node count badge is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('clicking a box in the inspector selects it instead of tapping', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { tree } = await openInspector(view)
    const box = boxesIn(tree).find(candidate => candidate.props.title === '开始构建')
    assert.ok(box !== undefined, 'the build button box is missing')
    box.props.onClick()
    const after = view.render(view.page, {})
    const panel = find(after, byClass('daf-viewer-panel'))
    assert.ok(panel !== undefined, 'the inspector panel did not open')
    const text = strings(panel).join('\n')
    assert.ok(text.includes('Button'), `class missing:\n${text}`)
    assert.ok(text.includes('btn_build'), 'id missing')
    assert.ok(text.includes('开始构建'), 'text missing')
    assert.ok(text.includes('0/2/1'), 'path missing')
    assert.ok(text.includes('72,1276 – 1008,1421'), 'bounds missing')
    assert.equal(stub.calls.filter(call => call.method === 'POST' && call.url.includes('/control') && call.body?.phase !== 'warm').length, 0, 'a select must not tap')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the inspector search filters nodes and a result selects its box', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let { tree } = await openInspector(view)
    inputWithLabel(tree, 'Search text, id or class').props.onChange({ target: { value: 'build' } })
    tree = view.render(view.page, {})
    const results = resultButtons(tree)
    assert.equal(results.length, 1, `search should keep only the build button: ${results.length}`)
    assert.ok(strings(results[0]).join('').includes('Button'), 'the result shows the short class')
    results[0].props.onClick()
    tree = view.render(view.page, {})
    const panel = find(tree, byClass('daf-viewer-panel'))
    assert.ok(strings(panel).join('\n').includes('btn_build'), 'the selection did not follow the search result')
    const selected = boxesIn(tree).filter(box => String(box.props.className).includes('is-selected'))
    assert.equal(selected.length, 1, 'the selected node must be outlined')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('Tap it posts the selected device point', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let { tree } = await openInspector(view)
    inputWithLabel(tree, 'Search text, id or class').props.onChange({ target: { value: 'btn_build' } })
    tree = view.render(view.page, {})
    resultButtons(tree)[0].props.onClick()
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Tap it').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.method === 'POST' && call.url.includes('/control') && call.body?.phase !== 'warm')
    assert.deepEqual(post.body, { id: 'avd:Pixel_9_API_35', action: 'tap', x: 540, y: 1348 })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('「Clickable only」 refetches with all:false', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let { tree } = await openInspector(view)
    const toggle = findAll(tree, element => element.props?.role === 'switch')[0]
    assert.ok(toggle !== undefined, 'the clickable-only switch is missing')
    toggle.props.onClick()
    await settle(30)
    const calls = stub.calls.filter(entry => entry.body?.tree === true)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].body, { id: 'avd:Pixel_9_API_35', tree: true, all: false })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('switching back to 元素 makes a box click tap the device again', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let { tree } = await openInspector(view)
    buttonWithText(tree, 'Elements').props.onClick()
    tree = view.render(view.page, {})
    await settle(30)
    tree = view.render(view.page, {})
    const box = boxesIn(tree).find(candidate => candidate.props.title === '开始构建')
    assert.ok(box !== undefined, 'the element box is missing after switching back')
    box.props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.method === 'POST' && call.url.includes('/control') && call.body?.phase !== 'warm')
    assert.deepEqual(post.body, { id: 'avd:Pixel_9_API_35', action: 'tap', x: 540, y: 1200 })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the inspector copies a node text to the clipboard', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  const copied = []
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: value => { copied.push(value); return Promise.resolve() } } },
  })
  try {
    const view = mount(viewerFrame())
    let { tree } = await openInspector(view)
    inputWithLabel(tree, 'Search text, id or class').props.onChange({ target: { value: 'btn_build' } })
    tree = view.render(view.page, {})
    resultButtons(tree)[0].props.onClick()
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Copy text').props.onClick()
    await settle(20)
    assert.deepEqual(copied, ['开始构建'])
    view.unmount()
  } finally {
    stub.restore()
    if (previous === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', previous)
  }
})

await test('the signing group shows the current keystore, alias and password sources', async () => {
  const { stub, view, tree } = await renderToolchain()
  try {
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Release signing is ready.'), `status line missing:\n${text}`)
    assert.ok(text.includes('C:\\Users\\me\\.dsh\\android-forge\\release.keystore'), 'keystore path missing')
    assert.ok(text.includes('env:FORGE_STORE_PASS'), 'env source badge missing')
    assert.ok(text.includes('settings file'), 'settings source badge missing')
    assert.ok(text.includes('exists'), 'keystore-exists badge missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('editing the keystore path saves through the signing section', async () => {
  const { stub, view, tree: initial } = await renderToolchain()
  try {
    let tree = initial
    inputWithLabel(tree, 'Keystore').props.onChange({ target: { value: 'D:\\keys\\forge.keystore' } })
    tree = view.render(view.toolchain, { close() {} })
    await settle(600)
    const post = stub.calls.find(call => call.body?.section === 'signing' && call.body?.patch?.keystore !== undefined)
    assert.ok(post !== undefined, 'no signing settings POST')
    assert.deepEqual(post.body, { section: 'signing', patch: { keystore: 'D:\\keys\\forge.keystore' } })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a typed password is sent alone and never rides along with other fields', async () => {
  const { stub, view, tree: initial } = await renderToolchain()
  try {
    let tree = initial
    const field = inputWithLabel(tree, 'Store password (write to change)')
    assert.equal(field.props.value, '', 'the password field starts empty')
    assert.equal(field.props.placeholder, '••••••', 'the masked value is the placeholder')
    field.props.onChange({ target: { value: 's3cret' } })
    await settle(600)
    const passwordPost = stub.calls.find(call => call.body?.section === 'signing' && call.body?.patch?.storePassword !== undefined)
    assert.ok(passwordPost !== undefined, 'the typed password was not saved')
    assert.deepEqual(passwordPost.body, { section: 'signing', patch: { storePassword: 's3cret' } })

    tree = view.render(view.toolchain, { close() {} })
    inputWithLabel(tree, 'Alias').props.onChange({ target: { value: 'release2' } })
    await settle(600)
    const aliasPost = stub.calls.find(call => call.body?.section === 'signing' && call.body?.patch?.alias !== undefined)
    assert.ok(aliasPost !== undefined, 'the alias was not saved')
    assert.deepEqual(aliasPost.body, { section: 'signing', patch: { alias: 'release2' } }, 'saving the alias must not carry a password')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('generating a keystore posts its fields and shows the path', async () => {
  const { stub, view, tree: initial } = await renderToolchain()
  try {
    let tree = initial
    buttonWithText(tree, 'Generate a keystore').props.onClick()
    tree = view.render(view.toolchain, { close() {} })
    const form = find(tree, byClass('daf-sign-generate'))
    assert.ok(form !== undefined, 'the generator form did not open')
    const inputs = findAll(form, element => element.type === 'input')
    assert.equal(inputs.length, 6, 'path, alias, store, key, validity, dname')
    inputs[1].props.onChange({ target: { value: 'release2' } })
    inputs[2].props.onChange({ target: { value: 's3cret' } })
    tree = view.render(view.toolchain, { close() {} })
    buttonWithText(tree, 'Generate').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'generate')
    assert.ok(post !== undefined, 'no generate POST')
    assert.equal(post.body.storePassword, 's3cret')
    assert.equal(post.body.alias, 'release2')
    tree = view.render(view.toolchain, { close() {} })
    assert.ok(strings(tree).join('\n').includes('Generated'), 'the result notice is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('Verify posts describe and lists the aliases', async () => {
  const { stub, view, tree: initial } = await renderToolchain()
  try {
    let tree = initial
    buttonWithText(tree, 'Verify').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'describe')
    assert.ok(post !== undefined, 'no describe POST')
    assert.equal(post.body.keystore, 'C:\\Users\\me\\.dsh\\android-forge\\release.keystore')
    tree = view.render(view.toolchain, { close() {} })
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Keystore read; 1 alias(es).'), 'the verify notice is missing')
    assert.ok(findAll(tree, element => String(element.props?.className ?? '').includes('daf-tc-tag')).some(tag => strings(tag).join('') === 'release'), 'the alias chip is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})
await test('a refused tap surfaces the Host sentence instead of failing silently', async () => {
  const stub = stubFetch({ frame: viewerFrame(), controlFailure: '设备忙，稍后再试。' })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerUp(clientAt(540, 1200))
    await settle(30)
    const tree = view.render(view.page, {})
    assert.ok(strings(tree).join('\n').includes('设备忙，稍后再试。'), 'the refusal message is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a tap before the picture is ready is refused with a hint', async () => {
  const stub = stubFetch({
    frame: viewerFrame(),
    streamStatus: { ok: true, serial: 'emulator-5556', active: false, fps: 0, at: 0, width: 0, height: 0, watchers: 0, error: '' },
  })
  try {
    const view = mount(viewerFrame())
    let tree = view.render(view.page, {})
    buttonWithText(findAll(tree, byClass('daf-device'))[0], 'Control').props.onClick()
    tree = view.render(view.page, {})
    await settle(30) // let the status poll report the stream as inactive
    tree = view.render(view.page, {})
    const img = find(tree, element => element.type === 'img' && String(element.props?.className ?? '').includes('daf-viewer-img'))
    assert.ok(img !== undefined, 'the picture is missing')
    img.props.onPointerDown({ clientX: 200, clientY: 200 })
    img.props.onPointerUp({ clientX: 200, clientY: 200 })
    await settle(30)
    assert.equal(stub.calls.filter(call => call.body?.action === 'tap').length, 0, 'a not-ready tap must not be sent')
    tree = view.render(view.page, {})
    assert.ok(strings(tree).join('\n').includes('The picture is not ready yet'), 'the ready hint is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a hold streams DOWN immediately and UP on release', async () => {
  const frameWithControl = controlFrame({
    longPressMs: 1500, tapMovePx: 10, wheelScroll: true, scrollSpeed: 0.6, dragMode: 'gesture', showRipple: true,
  })
  const stub = stubFetch({ frame: frameWithControl })
  try {
    const view = mount(frameWithControl)
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    await settle(900)
    // The device already has DOWN: a hold is a native long-press, not a
    // synthetic command after a timer.
    const begin = stub.calls.find(call => call.body?.action === 'touch' && call.body.phase === 'begin')
    assert.ok(begin !== undefined, 'the DOWN must be streamed immediately')
    assert.equal(stub.calls.filter(call => call.body?.action === 'long_press').length, 0)
    await settle(800)
    img.props.onPointerUp(clientAt(540, 1200))
    await settle(60)
    const end = stub.calls.find(call => call.body?.action === 'touch' && call.body.phase === 'end')
    assert.ok(end !== undefined, 'release must send UP')
    assert.equal(stub.calls.filter(call => call.body?.action === 'tap').length, 0, 'a hold must not also tap')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the long-press threshold is used when the Host falls back to adb', async () => {
  const frameWithControl = controlFrame({
    longPressMs: 1500, tapMovePx: 10, wheelScroll: true, scrollSpeed: 0.6, dragMode: 'gesture', showRipple: true,
  })
  const stub = stubFetch({ frame: frameWithControl, touchUnavailable: true })
  try {
    const view = mount(frameWithControl)
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    await settle(900)
    assert.equal(stub.calls.filter(call => call.body?.action === 'long_press').length, 0, '900 ms is below the 1500 ms threshold')
    await settle(800)
    const post = stub.calls.find(call => call.body?.action === 'long_press')
    assert.ok(post !== undefined, 'no long_press after the threshold')
    assert.equal(post.body.durationMs, 1500, 'the threshold from settings must be used')
    img.props.onPointerUp(clientAt(540, 1200))
    await settle(30)
    assert.equal(stub.calls.filter(call => call.body?.action === 'tap').length, 0, 'releasing a fired hold must not also tap')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused gesture falls back to one swipe', async () => {
  const stub = stubFetch({
    frame: viewerFrame(),
    touchUnavailable: true,
    controlReply: body => (body.action === 'gesture'
      ? { ok: false, message: 'gesture is not supported by this Host' }
      : { ok: true, message: 'ok' }),
  })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerMove(clientAt(900, 1200))
    const dragging = view.render(view.page, {})
    viewerStage(dragging)
    img.props.onPointerUp(clientAt(900, 1200))
    await settle(60)
    const actions = stub.calls
      .filter(call => call.method === 'POST' && call.url.includes('/control'))
      .map(call => call.body.action)
      .filter(action => action !== 'touch')
    assert.deepEqual(actions, ['gesture', 'swipe'], 'the drag must retry as a swipe')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the wheel posts one bounded scroll per window', async () => {
  const frameWithControl = controlFrame({
    longPressMs: 700, tapMovePx: 10, wheelScroll: true, scrollSpeed: 0.8, dragMode: 'gesture', showRipple: true,
  })
  const stub = stubFetch({ frame: frameWithControl })
  try {
    const view = mount(frameWithControl)
    const { tree } = openViewer(view)
    const stage = find(tree, byClass('daf-viewer-stage'))
    assert.ok(stage !== undefined, 'the stage is missing')
    stage.props.onWheel({ deltaY: 120, deltaX: 0, shiftKey: false, preventDefault() {} })
    await settle(120)
    const post = stub.calls.find(call => call.body?.action === 'scroll')
    assert.ok(post !== undefined, 'no scroll POST')
    assert.equal(post.body.direction, 'down')
    assert.ok(post.body.amount >= 0.04 && post.body.amount <= 0.6, `scroll amount must stay bounded: ${post.body.amount}`)
    assert.equal(post.body.durationMs, 120)
    // A second notch inside the same window must not produce a second POST.
    const posts = stub.calls.filter(call => call.body?.action === 'scroll')
    assert.equal(posts.length, 1)
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('two fast clicks stream two DOWN/UP pairs', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerUp(clientAt(540, 1200))
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerUp(clientAt(540, 1200))
    await settle(80)
    const phases = stub.calls
      .filter(call => call.body?.action === 'touch' && call.body?.phase !== 'warm')
      .map(call => call.body.phase)
    assert.deepEqual(phases, ['begin', 'end', 'begin', 'end'])
    assert.equal(stub.calls.filter(call => call.body?.action === 'double_tap').length, 0, 'native taps already express a double tap')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('an old Host still gets a synthetic double_tap', async () => {
  const stub = stubFetch({ frame: viewerFrame(), touchUnavailable: true })
  try {
    const view = mount(viewerFrame())
    const { img } = openViewer(view)
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerUp(clientAt(540, 1200))
    img.props.onPointerDown(clientAt(540, 1200))
    img.props.onPointerUp(clientAt(540, 1200))
    await settle(80)
    const taps = stub.calls.filter(call => call.body?.action === 'tap')
    const doubles = stub.calls.filter(call => call.body?.action === 'double_tap')
    assert.equal(taps.length, 1, 'the first click is a tap')
    assert.equal(doubles.length, 1, 'the second click is a double tap')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the console page renders the same control surface with a device', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    const tree = view.render(view.console, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('Control desk'), 'the console title is missing')
    assert.ok(text.includes('Click = tap'), 'the interaction hint is missing')
    const devices = findAll(tree, element => element.type === 'select' && element.props?.['aria-label'] === 'Device')
    assert.equal(devices.length, 1, 'the device picker is missing')
    assert.ok(findAll(devices[0], element => element.type === 'option').length >= 2, 'only running devices are listed')
    assert.ok(findAll(tree, byClass('daf-cs')).length === 1, 'the control surface is missing')
    assert.ok(findAll(tree, byClass('daf-viewer-stage')).length === 1, 'the picture stage is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the console page explains when no device is running', async () => {
  const stub = stubFetch({ frame: idleFrame() })
  try {
    const view = mount(idleFrame())
    const tree = view.render(view.console, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('No device is running'), `empty state missing:\n${text}`)
    assert.ok(findAll(tree, byClass('daf-viewer-stage')).length === 0, 'no picture without a device')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the control settings page saves interaction and stream values', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.controlSettings, {})
    inputWithLabel(tree, 'Long-press threshold (ms)').props.onChange({ target: { value: '1200' } })
    await settle(600)
    const controlPost = stub.calls.find(call => call.body?.section === 'control')
    assert.ok(controlPost !== undefined, 'no control settings POST')
    assert.deepEqual(controlPost.body, { section: 'control', patch: { longPressMs: 1200 } })

    tree = view.render(view.controlSettings, {})
    inputWithLabel(tree, 'Frame width (px)').props.onChange({ target: { value: '800' } })
    await settle(600)
    const streamPost = stub.calls.find(call => call.body?.section === 'stream' && call.body?.patch?.maxWidth !== undefined)
    assert.ok(streamPost !== undefined, 'no stream settings POST from the control page')
    assert.deepEqual(streamPost.body, { section: 'stream', patch: { maxWidth: 800 } })

    tree = view.render(view.controlSettings, {})
    const dragButtons = findAll(tree, element => element.props?.role === 'radio')
    assert.equal(dragButtons.length, 2, 'the drag mode segmented control is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})
/** One running AVD card, the device the modal tests drive. */
function singleAvdFrame() {
  return viewerFrame()
}

/** One *stopped* AVD card. */
function stoppedAvdFrame() {
  const base = viewerFrame()
  return {
    ...base,
    devices: base.devices.map(device => ({ ...device, status: 'stopped', startable: true, stoppable: false })),
  }
}

/** Open a device-card modal by its button label and return the rendered tree. */
async function openCardModal(view, frame, label) {
  let tree = view.render(view.page, {})
  buttonWithText(findAll(tree, byClass('daf-device'))[0], label).props.onClick()
  view.render(view.page, {})
  await settle(30)
  tree = view.render(view.page, {})
  return tree
}

/** The modal panel: is-wide modals carry an extra class, so match on role + class. */
const modalIn = node => find(node, element => element.props?.role === 'dialog' && String(element.props?.className ?? '').includes('daf-modal'))

await test('recording posts the chosen seconds and reports the saved path', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    const { tree } = openViewer(view)
    const select = find(tree, element => element.type === 'select' && element.props?.['aria-label'] === 'Recording length')
    assert.ok(select !== undefined, 'the recording-length select is missing')
    select.props.onChange({ target: { value: '5' } })
    let next = view.render(view.page, {})
    buttonWithText(next, 'Record').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'record')
    assert.ok(post !== undefined, 'no record POST')
    assert.deepEqual(post.body, { action: 'record', id: 'avd:Pixel_9_API_35', seconds: 5 })
    next = view.render(view.page, {})
    assert.ok(strings(next).join('\n').includes('screen-20261207-1740.mp4'), 'the saved path is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the AVD config modal shows the fields and posts only the changed keys', async () => {
  const stub = stubFetch({ frame: singleAvdFrame() })
  try {
    const view = mount(singleAvdFrame())
    let tree = await openCardModal(view, singleAvdFrame(), 'Config')
    const modal = modalIn(tree)
    assert.ok(modal !== undefined, 'the config modal did not open')
    const text = strings(modal).join('\n')
    assert.ok(text.includes('Hardware of Pixel_9_API_35'), `title missing:\n${text}`)
    assert.ok(text.includes('RAM (MB)') && text.includes('GPU mode') && text.includes('Disk size'), 'fields missing')
    assert.ok(text.includes('The AVD is running'), 'the restart hint is missing')

    inputWithLabel(modal, 'RAM (MB)').props.onChange({ target: { value: '4096' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Save').props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.body?.action === 'config-set')
    assert.ok(post !== undefined, 'no config-set POST')
    assert.deepEqual(post.body, { action: 'config-set', avd: 'Pixel_9_API_35', config: { ramMb: 4096 } })
    tree = view.render(view.page, {})
    const after = strings(modalIn(tree)).join('\n')
    assert.ok(after.includes('Applied 1 change'), 'the applied count is missing')
    assert.ok(after.includes('需要重启后生效。'), 'the Host message is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the snapshot modal saves, loads and deletes with one confirmation', async () => {
  const stub = stubFetch({ frame: singleAvdFrame() })
  try {
    const view = mount(singleAvdFrame())
    let tree = await openCardModal(view, singleAvdFrame(), 'Snapshots')
    let modal = modalIn(tree)
    assert.ok(modal !== undefined, 'the snapshot modal did not open')
    const text = strings(modal).join('\n')
    assert.ok(text.includes('snap-a') && text.includes('snap-b'), 'the snapshot list is missing')
    assert.ok(text.includes('current'), 'the current badge is missing')

    inputWithLabel(modal, 'Snapshot name').props.onChange({ target: { value: 'snap-test' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Save the current state').props.onClick()
    await settle(30)
    const save = stub.calls.find(call => call.body?.action === 'snapshot-save')
    assert.deepEqual(save.body, { action: 'snapshot-save', avd: 'Pixel_9_API_35', snapshot: 'snap-test' })

    tree = view.render(view.page, {})
    modal = modalIn(tree)
    buttonWithText(modal, 'Load').props.onClick()
    await settle(30)
    const load = stub.calls.find(call => call.body?.action === 'snapshot-load')
    assert.deepEqual(load.body, { action: 'snapshot-load', avd: 'Pixel_9_API_35', snapshot: 'snap-a' })

    tree = view.render(view.page, {})
    modal = modalIn(tree)
    buttonWithText(modal, 'Delete').props.onClick()
    tree = view.render(view.page, {})
    modal = modalIn(tree)
    assert.ok(strings(modal).join('\n').includes('Confirm delete'), 'no confirmation step')
    assert.equal(stub.calls.filter(call => call.body?.action === 'snapshot-delete').length, 0, 'the first click must not delete')
    buttonWithText(modal, 'Confirm delete').props.onClick()
    await settle(30)
    const del = stub.calls.find(call => call.body?.action === 'snapshot-delete')
    assert.deepEqual(del.body, { action: 'snapshot-delete', avd: 'Pixel_9_API_35', snapshot: 'snap-a' })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a stopped AVD can be started from a snapshot', async () => {
  const stub = stubFetch({ frame: stoppedAvdFrame() })
  try {
    const view = mount(stoppedAvdFrame())
    const tree = await openCardModal(view, stoppedAvdFrame(), 'Snapshots')
    const modal = modalIn(tree)
    const startButton = buttonWithText(modal, 'Start from this')
    assert.ok(startButton !== undefined, 'the start-from-snapshot action is missing')
    startButton.props.onClick()
    await settle(30)
    const post = stub.calls.find(call => call.body?.action === 'start')
    assert.deepEqual(post.body, { action: 'start', id: 'avd:Pixel_9_API_35', snapshot: 'snap-a' })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the file browser lists, navigates, creates folders and links downloads', async () => {
  const stub = stubFetch({ frame: singleAvdFrame() })
  try {
    const view = mount(singleAvdFrame())
    let tree = await openCardModal(view, singleAvdFrame(), 'Files')
    let modal = modalIn(tree)
    assert.ok(modal !== undefined, 'the file browser did not open')
    const list = stub.calls.find(call => call.body?.action === 'list')
    assert.deepEqual(list.body, { action: 'list', id: 'avd:Pixel_9_API_35', path: '/sdcard' })
    const text = strings(modal).join('\n')
    assert.ok(text.includes('Download') && text.includes('notes.txt'), 'entries missing')

    const downloadButton = find(modal, element => element.type === 'button' && String(element.props?.className ?? '').includes('daf-file-download'))
    assert.ok(downloadButton !== undefined, 'no download button')
    assert.equal(typeof downloadButton.props.onClick, 'function', 'download must go through fetch, not a bare link')

    // Dirs sort first, so the first row is Download.
    findAll(modal, byClass('daf-file-main'))[0].props.onClick()
    await settle(30)
    tree = view.render(view.page, {})
    modal = modalIn(tree)
    const navigated = stub.calls.filter(call => call.body?.action === 'list').pop()
    assert.equal(navigated.body.path, '/sdcard/Download')
    assert.ok(strings(modal).join('\n').includes('build.log'), 'the folder contents are missing')

    inputWithLabel(modal, 'Folder name').props.onChange({ target: { value: 'newdir' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'New folder').props.onClick()
    await settle(30)
    const mkdir = stub.calls.find(call => call.body?.action === 'mkdir')
    assert.deepEqual(mkdir.body, { action: 'mkdir', id: 'avd:Pixel_9_API_35', path: '/sdcard/Download/newdir' })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused download shows the Host sentence instead of saving JSON', async () => {
  const stub = stubFetch({ frame: singleAvdFrame(), downloadFailure: '设备掉线了' })
  try {
    const view = mount(singleAvdFrame())
    await openCardModal(view, singleAvdFrame(), 'Files')
    let tree = view.render(view.page, {})
    const row = findAll(modalIn(tree), byClass('daf-file')).find(entry => strings(entry).join('').includes('notes.txt'))
    assert.ok(row !== undefined, 'the notes row is missing')
    buttonWithText(row, 'Download').props.onClick()
    await settle(50)
    const text = strings(modalIn(view.render(view.page, {}))).join('\n')
    assert.ok(text.includes('设备掉线了'), `the refusal must be visible:\n${text}`)
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the file browser renames, deletes with one confirmation and uploads', async () => {
  const stub = stubFetch({ frame: singleAvdFrame() })
  const previousReader = globalThis.FileReader
  globalThis.FileReader = class FakeReader {
    readAsDataURL() {
      this.result = 'data:application/octet-stream;base64,AAEC'
      if (typeof this.onload === 'function') this.onload()
    }
  }
  try {
    const view = mount(singleAvdFrame())
    let tree = await openCardModal(view, singleAvdFrame(), 'Files')
    let modal = modalIn(tree)

    // Dirs sort first, so pick the notes.txt row explicitly.
    const notesRow = () => findAll(modalIn(view.render(view.page, {})), byClass('daf-file'))
      .find(row => strings(row).join('').includes('notes.txt'))
    buttonWithText(notesRow(), 'Rename').props.onClick()
    tree = view.render(view.page, {})
    modal = modalIn(tree)
    inputWithLabel(modal, 'Rename').props.onChange({ target: { value: 'renamed.txt' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'OK').props.onClick()
    await settle(30)
    const rename = stub.calls.find(call => call.body?.action === 'rename')
    assert.deepEqual(rename.body, {
      action: 'rename', id: 'avd:Pixel_9_API_35', from: '/sdcard/notes.txt', to: '/sdcard/renamed.txt',
    })

    tree = view.render(view.page, {})
    modal = modalIn(tree)
    buttonWithText(notesRow(), 'Delete').props.onClick()
    tree = view.render(view.page, {})
    modal = modalIn(tree)
    assert.ok(strings(modal).join('\n').includes('Confirm delete'), 'no delete confirmation')
    assert.equal(stub.calls.filter(call => call.body?.action === 'remove').length, 0, 'the first click must not delete')
    buttonWithText(modal, 'Confirm delete').props.onClick()
    await settle(30)
    const remove = stub.calls.find(call => call.body?.action === 'remove')
    assert.deepEqual(remove.body, { action: 'remove', id: 'avd:Pixel_9_API_35', path: '/sdcard/notes.txt', recursive: false })

    tree = view.render(view.page, {})
    modal = modalIn(tree)
    const input = findAll(modal, element => element.type === 'input' && element.props?.type === 'file')[0]
    assert.ok(input !== undefined, 'the upload input is missing')
    input.props.onChange({ target: { files: [{ name: 'notes.txt', size: 3 }] } })
    await settle(40)
    const upload = stub.calls.find(call => call.body?.action === 'upload')
    assert.ok(upload !== undefined, 'no upload POST')
    assert.deepEqual(upload.body, {
      action: 'upload', id: 'avd:Pixel_9_API_35', path: '/sdcard', name: 'notes.txt', dataBase64: 'AAEC',
    })
    view.unmount()
  } finally {
    stub.restore()
    if (previousReader === undefined) delete globalThis.FileReader
    else globalThis.FileReader = previousReader
  }
})

await test('the file browser shows the Host error and an empty folder differently', async () => {
  const failing = stubFetch({ frame: singleAvdFrame(), filesFailure: '没有权限访问 /data' })
  try {
    const view = mount(singleAvdFrame())
    const tree = await openCardModal(view, singleAvdFrame(), 'Files')
    const modal = modalIn(tree)
    assert.ok(strings(modal).join('\n').includes('没有权限访问 /data'), 'the Host error is missing')
    view.unmount()
  } finally {
    failing.restore()
  }
  const empty = stubFetch({ frame: singleAvdFrame(), filesEmpty: true })
  try {
    const view = mount(singleAvdFrame())
    const tree = await openCardModal(view, singleAvdFrame(), 'Files')
    assert.ok(strings(modalIn(tree)).join('\n').includes('This folder is empty'), 'the empty state is missing')
    view.unmount()
  } finally {
    empty.restore()
  }
})
await test('a 200 with ok:false from the file Host is a failure, not an empty folder', async () => {
  const soft = stubFetch({ frame: singleAvdFrame(), filesSoftFailure: '设备拒绝了列目录' })
  try {
    const view = mount(singleAvdFrame())
    const tree = await openCardModal(view, singleAvdFrame(), 'Files')
    const text = strings(modalIn(tree)).join('\n')
    assert.ok(text.includes('设备拒绝了列目录'), 'the Host message must be shown')
    assert.ok(!text.includes('This folder is empty'), 'a refusal is not an empty folder')
    view.unmount()
  } finally {
    soft.restore()
  }
})

await test('a refused delete does not report success', async () => {
  const soft = stubFetch({ frame: singleAvdFrame(), filesSoftActionFailure: '删除被拒绝' })
  try {
    const view = mount(singleAvdFrame())
    await openCardModal(view, singleAvdFrame(), 'Files')
    let tree = view.render(view.page, {})
    let modal = modalIn(tree)
    const row = findAll(modal, byClass('daf-file')).find(entry => strings(entry).join('').includes('notes.txt'))
    buttonWithText(row, 'Delete').props.onClick()
    tree = view.render(view.page, {})
    modal = modalIn(tree)
    buttonWithText(modal, 'Confirm delete').props.onClick()
    await settle(40)
    const text = strings(modalIn(view.render(view.page, {}))).join('\n')
    assert.ok(text.includes('删除被拒绝'), `the refusal must be visible:\n${text}`)
    assert.ok(!text.includes('Deleted'), 'a refused delete must not say it succeeded')
    view.unmount()
  } finally {
    soft.restore()
  }
})

/** Open the tests tab on the page. */
function openTestsTab(view) {
  let tree = view.render(view.page, {})
  tabWithPrefix(tree, 'Tests').props.onClick()
  return view.render(view.page, {})
}

await test('the tests tab runs unit tests, shows the counts and expands a failure', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = openTestsTab(view)
    assert.ok(strings(tree).join('\n').includes('No test run yet'), 'the empty state is missing')

    inputWithLabel(tree, 'Project directory').props.onChange({ target: { value: 'D:\\work\\quickbuild' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Run').props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'run')
    assert.ok(post !== undefined, 'no run POST')
    assert.deepEqual(post.body, { action: 'run', projectDir: 'D:\\work\\quickbuild', mode: 'unit' })

    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('passed') && text.includes('failed') && text.includes('skipped'), 'the count pills are missing')
    assert.ok(text.includes('divides') && text.includes('adds'), 'the case rows are missing')
    assert.ok(text.includes('3 个用例'), 'the Host message is missing')

    const failedRow = findAll(tree, element => element.type === 'button'
      && String(element.props?.className ?? '').includes('daf-case-main')
      && element.props?.disabled !== true)[0]
    assert.ok(failedRow !== undefined, 'no expandable failure row')
    failedRow.props.onClick()
    tree = view.render(view.page, {})
    const expanded = strings(tree).join('\n')
    assert.ok(expanded.includes('divide by zero'), 'the failure message is missing')
    assert.ok(expanded.includes('CalcTest.kt:42'), 'file:line is missing')

    inputWithLabel(tree, 'Filter (--tests)').props.onChange({ target: { value: 'com.example.CalcTest.adds' } })
    tree = view.render(view.page, {})
    findAll(tree, element => element.type === 'select' && element.props?.['aria-label'] === 'Mode')[0]
      .props.onChange({ target: { value: 'instrumented' } })
    tree = view.render(view.page, {})
    buttonWithText(tree, 'Run').props.onClick()
    await settle(40)
    const runs = stub.calls.filter(call => call.body?.action === 'run')
    assert.equal(runs.length, 2)
    assert.deepEqual(runs[1].body, {
      action: 'run', projectDir: 'D:\\work\\quickbuild', mode: 'instrumented', filter: 'com.example.CalcTest.adds',
    })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the tests tab shows the output tail and the report files', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = openTestsTab(view)
    buttonWithText(tree, 'Run').props.onClick()
    await settle(40)
    tree = view.render(view.page, {})
    const link = findAll(tree, element => element.type === 'button' && String(element.props?.className ?? '').includes('daf-link'))
      .find(button => strings(button).join('').includes('Show output'))
    assert.ok(link !== undefined, 'the output toggle is missing')
    link.props.onClick()
    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('3 tests completed, 1 failed'), 'the output tail is missing')
    assert.ok(text.includes('TEST-com.example.CalcTest.xml'), 'the report file is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the am panel posts the device, package and runner', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = openTestsTab(view)
    inputWithLabel(tree, 'Test package').props.onChange({ target: { value: 'com.example.quickbuild.test' } })
    tree = view.render(view.page, {})
    const runs = findAll(tree, element => element.type === 'button' && strings(element.props?.children).join('').trim() === 'Run')
    assert.equal(runs.length, 2, 'the main run button and the am run button')
    runs[1].props.onClick()
    await settle(40)
    const post = stub.calls.find(call => call.body?.action === 'am')
    assert.ok(post !== undefined, 'no am POST')
    assert.deepEqual(post.body, {
      action: 'am', serial: 'emulator-5556', package: 'com.example.quickbuild.test',
      runner: 'androidx.test.runner.AndroidJUnitRunner',
    })
    tree = view.render(view.page, {})
    const text = strings(tree).join('\n')
    assert.ok(text.includes('INSTRUMENTATION_STATUS'), 'the am output is missing')
    assert.ok(text.includes('12'), 'the am counts are missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused test run shows the Host sentence', async () => {
  const stub = stubFetch({ testsFailure: '项目里没有 Gradle wrapper' })
  try {
    const view = mount()
    const tree = openTestsTab(view)
    buttonWithText(tree, 'Run').props.onClick()
    await settle(40)
    const after = strings(view.render(view.page, {})).join('\n')
    assert.ok(after.includes('项目里没有 Gradle wrapper'), 'the Host message is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a test run that reports ok:false shows the reason and no zero-count result', async () => {
  const stub = stubFetch({ testsSoftFailure: '项目里没有 Gradle wrapper' })
  try {
    const view = mount()
    const tree = openTestsTab(view)
    buttonWithText(tree, 'Run').props.onClick()
    await settle(40)
    const after = strings(view.render(view.page, {})).join('\n')
    assert.ok(after.includes('项目里没有 Gradle wrapper'), 'the Host message is missing')
    assert.ok(!after.includes('个用例'), 'a failed run must not render a 0/0/0 result card')
    view.unmount()
  } finally {
    stub.restore()
  }
})

/** Open the debug modal of the first card. */
async function openDebugModal(view) {
  const tree = await openCardModal(view, viewerFrame(), 'Debug')
  return tree
}

await test('the debug panel attaches and runs break, resume, locals and print', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let tree = await openDebugModal(view)
    let modal = modalIn(tree)
    assert.ok(modal !== undefined, 'the debug modal did not open')
    let text = strings(modal).join('\n')
    assert.ok(text.includes('com.example.quickbuild @8700'), 'the session list is missing')
    assert.ok(text.includes('Attach, then set a breakpoint'), 'the output hint is missing')

    inputWithLabel(modal, 'Package').props.onChange({ target: { value: 'com.example.quickbuild' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Attach').props.onClick()
    await settle(40)
    const attach = stub.calls.find(call => call.body?.action === 'attach')
    assert.deepEqual(attach.body, { action: 'attach', serial: 'emulator-5556', package: 'com.example.quickbuild' })

    tree = view.render(view.page, {})
    modal = modalIn(tree)
    assert.ok(strings(modal).join('\n').includes('dbg-1'), 'the session line is missing')

    inputWithLabel(modal, 'Location').props.onChange({ target: { value: 'com.example.MainActivity:42' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Break').props.onClick()
    await settle(30)
    assert.deepEqual(stub.calls.find(call => call.body?.action === 'break').body, {
      action: 'break', sessionId: 'dbg-1', location: 'com.example.MainActivity:42',
    })

    tree = view.render(view.page, {})
    modal = modalIn(tree)
    buttonWithText(modal, 'Continue').props.onClick()
    buttonWithText(modal, 'Variables').props.onClick()
    inputWithLabel(modal, 'Expression').props.onChange({ target: { value: 'this.count' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Evaluate').props.onClick()
    await settle(40)
    assert.ok(stub.calls.some(call => call.body?.action === 'resume'), 'no resume POST')
    assert.ok(stub.calls.some(call => call.body?.action === 'locals'), 'no locals POST')
    assert.deepEqual(stub.calls.find(call => call.body?.action === 'print').body, {
      action: 'print', sessionId: 'dbg-1', expression: 'this.count',
    })
    const output = strings(modalIn(view.render(view.page, {}))).join('\n')
    assert.ok(output.includes('Breakpoint hit at com.example.MainActivity:42'), 'the resume output is missing')
    assert.ok(output.includes('result = 42'), 'the print output is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the debug panel reads the crash log and detaches', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let tree = await openDebugModal(view)
    let modal = modalIn(tree)

    buttonWithText(modal, 'Crash log').props.onClick()
    await settle(40)
    assert.deepEqual(stub.calls.find(call => call.body?.action === 'crash').body, {
      action: 'crash', serial: 'emulator-5556', lines: 200,
    })
    tree = view.render(view.page, {})
    modal = modalIn(tree)
    const crashed = strings(modal).join('\n')
    assert.ok(crashed.includes('FATAL EXCEPTION'), 'the crash entry is missing')
    assert.ok(crashed.includes('Choreographer'), 'the crash tags are missing')

    inputWithLabel(modal, 'Package').props.onChange({ target: { value: 'com.example.quickbuild' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Attach').props.onClick()
    await settle(40)
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Detach').props.onClick()
    await settle(40)
    const stop = stub.calls.find(call => call.body?.action === 'stop')
    assert.deepEqual(stop.body, { action: 'stop', sessionId: 'dbg-1' })
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('the debug panel fills the package from the foreground app', async () => {
  const stub = stubFetch({ frame: viewerFrame() })
  try {
    const view = mount(viewerFrame())
    let tree = await openDebugModal(view)
    buttonWithText(modalIn(tree), 'Current app').props.onClick()
    await settle(40)
    tree = view.render(view.page, {})
    assert.equal(inputWithLabel(modalIn(tree), 'Package').props.value, 'com.example.quickbuild', 'the package field must be filled')
    view.unmount()
  } finally {
    stub.restore()
  }
})

await test('a refused debug attach shows the Host sentence', async () => {
  const stub = stubFetch({ frame: viewerFrame(), debugAttachFailure: 'com.example.other 的进程不是 debuggable' })
  try {
    const view = mount(viewerFrame())
    let tree = await openDebugModal(view)
    let modal = modalIn(tree)
    inputWithLabel(modal, 'Package').props.onChange({ target: { value: 'com.example.other' } })
    tree = view.render(view.page, {})
    buttonWithText(modalIn(tree), 'Attach').props.onClick()
    await settle(40)
    const text = strings(modalIn(view.render(view.page, {}))).join('\n')
    assert.ok(text.includes('不是 debuggable'), 'the Host sentence is missing')
    view.unmount()
  } finally {
    stub.restore()
  }
})
await test('the Gradle user home field saves through the build section', async () => {
  const stub = stubFetch()
  try {
    const view = mount()
    let tree = view.render(view.settings, { close() {} })
    inputWithLabel(tree, 'Gradle user home').props.onChange({ target: { value: 'D:\\gradle-home' } })
    tree = view.render(view.settings, { close() {} })
    await settle(600)
    const post = stub.calls.find(call => call.body?.section === 'build' && call.body?.patch?.gradleUserHome !== undefined)
    assert.ok(post !== undefined, 'no build settings POST for gradleUserHome')
    assert.deepEqual(post.body, { section: 'build', patch: { gradleUserHome: 'D:\\gradle-home' } })
    view.unmount()
  } finally {
    stub.restore()
  }
})
await test('the shared style block keeps host tokens and never shadows the global CSS object', async () => {
  const view = mount()
  const tree = view.render(view.page, {})
  const style = find(tree, element => element.type === 'style')
  const css = strings(style).join('')
  assert.ok(!/const\s+CSS\b/.test(css))
  const withoutTokens = css.replace(/var\([^)]*\)/g, '')
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(withoutTokens), `literal colors outside token fallbacks:\n${withoutTokens}`)
  assert.match(css, /\.daf-page\s*\{[^}]*height:\s*100%/s, 'the page fills the main panel')
  assert.match(css, /\.daf-body\s*\{[^}]*overflow-y:\s*auto/s, 'the page body scrolls')
  assert.match(css, /\.daf-row\s*\{[^}]*border-bottom:\s*0\.5px solid var\(--dsw-alias-border-l2\)/s, 'settings rows use the host separator')
  assert.match(css, /\.daf-switch\[aria-checked='true'\]/, 'switch state is styled')
  assert.match(css, /@media \(max-width: 700px\)/, 'narrow layout rule missing')
  view.unmount()
})

// Fake Document listeners must not keep the process alive either.
for (const set of docListeners.values()) set.clear()

if (failures.length > 0) {
  console.error(`\n${failures.length} client test(s) failed`)
  process.exit(1)
} else {
  console.log('\nALL PASS')
  // The plugin arms real timers (poll schedule, debounce); a test run exits
  // explicitly instead of waiting for the event loop to drain.
  process.exit(0)
}


















