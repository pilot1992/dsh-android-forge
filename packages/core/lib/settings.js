/**
 * The plugin's own settings document.
 *
 * Settings live in `<DSH_HOME>/android-forge/settings.json` rather than in the
 * profile patch because this bundle cannot import `schemastery` from a profile
 * install (the profile only holds its own bundles), which is what the Loader
 * needs to project a live configuration form. Owning a small JSON document also
 * lets the browser page and the agent tools write the same values through the
 * same validation, and keeps a machine-specific SDK path out of the profile.
 *
 * Every field is optional: an empty string means "detect it", and the detector
 * in `env.js` fills the gap. Writes are serialized and published with an atomic
 * rename, and a corrupt document is quarantined instead of silently replaced.
 *
 * @module dsh-android-forge/lib/settings
 */

import { homedir } from 'node:os'
import path from 'node:path'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'

/** Document version; bump together with a migration in {@link normalizeSettings}. */
export const SETTINGS_VERSION = 1

/** Longest accepted configured path. */
const PATH_MAX_CHARS = 4096

/** Which toolchain preferences exist for the emulator/build layer. */
export const TOOLCHAINS = ['auto', 'android-cli', 'classic']

/** GPU modes accepted by the Google emulator, plus `auto`. */
export const GPU_MODES = ['auto', 'host', 'swiftshader_indirect', 'angle_indirect', 'off']

/** Known third-party emulator families the settings page can offer. */
export const EXTERNAL_KINDS = ['mumu', 'ldplayer', 'bluestacks', 'nox', 'genymotion', 'wsa', 'custom']

/** Default document: everything auto-detected, nothing pinned. */
export function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    /** Preferred toolchain; `auto` prefers the modern Android CLI where it is reliable. */
    toolchain: 'auto',
    paths: {
      sdkDir: '',
      javaHome: '',
      adb: '',
      emulator: '',
      avdmanager: '',
      sdkmanager: '',
      androidCli: '',
      gradle: '',
    },
    toolchains: {
      /** Where downloaded JDKs/Gradle distributions are unpacked ('' = default). */
      dir: '',
    },
    signing: {
      /** Release keystore ('' = quick builds use the plugin's debug keystore). */
      keystore: '',
      alias: '',
      /** Stored locally in this file; use the env fields to keep them out of it. */
      storePassword: '',
      keyPassword: '',
      storePasswordEnv: '',
      keyPasswordEnv: '',
    },
    emulator: {
      gpu: 'auto',
      headless: false,
      coldBoot: false,
      ramMb: 0,
      cores: 0,
      portStart: 5554,
      extraArgs: '',
      bootTimeoutMs: 300_000,
      /** Delete user data before the next start. */
      wipeOnStart: false,
      /** Automatically boot the AVD after creating it. */
      startAfterCreate: false,
    },
    /** Detected third-party emulators the user switched off, by stable id. */
    disabledExternal: [],
    /** Extra emulator records the user added by hand. */
    external: [],
    defaults: {
      /** Serial used when a tool call omits one. */
      serial: '',
      /** `-g` on install: grant runtime permissions immediately. */
      grantPermissions: true,
      /** Timeout for one adb device command. */
      adbTimeoutMs: 60_000,
    },
    build: {
      /** Default Gradle task list, space separated. */
      gradleTasks: 'assembleDebug',
      timeoutMs: 900_000,
      /** `--release` passed to javac in the quick pipeline; empty = auto. */
      javaRelease: '',
      minSdk: 24,
      targetSdk: 35,
      /** Debug keystore used by the quick pipeline; empty = the plugin's own. */
      keystore: '',
      /** Gradle user home override ('' = the system default, usually ~/.gradle). */
      gradleUserHome: '',
    },
    screenshots: {
      /** Extra directory to keep captures in; empty = `<cwd>/android-forge/shots`. */
      dir: '',
      /** Captures kept per device in the browser cache. */
      keep: 12,
    },
    ui: {
      /** Refresh cadence of the browser page, in seconds. */
      refreshSeconds: 5,
      /** Show a device screenshot preview on the page. */
      preview: true,
    },
    stream: {
      /** Target frames per second for the live control panel. */
      fps: 8,
      /** How long a device keeps streaming after the last viewer leaves. */
      idleSeconds: 20,
      /** Width large frames are scaled down to before JPEG encoding. */
      maxWidth: 720,
    },
    control: {
      /** Hold duration that turns a press into a long-press. */
      longPressMs: 700,
      /** Pointer travel (CSS px) that turns a press into a drag. */
      tapMovePx: 10,
      /** Mouse wheel scrolls the device. */
      wheelScroll: true,
      /** How much of the screen one wheel notch scrolls (0.1–1). */
      scrollSpeed: 0.6,
      /** Drag gestures use motionevent (finger-like) or a single swipe. */
      dragMode: 'gesture',
      /** Show the tap ripple on the picture. */
      showRipple: true,
    },
  }
}

/** Absolute default location of the settings document. */
export function defaultSettingsPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : path.join(homedir(), '.dsh')
  return path.join(home, 'android-forge', 'settings.json')
}

/** Coerce a configured path: trimmed, absolute-looking, bounded. */
function cleanPath(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '' || raw.length > PATH_MAX_CHARS) return ''
  return path.normalize(raw)
}

/** Coerce a string field with a length bound. */
function cleanString(value, max = 2048) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return raw.length > max ? raw.slice(0, max) : raw
}

/** Coerce an integer field within bounds, with a fallback. */
function cleanInt(value, min, max, fallback) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/** Coerce a floating point field within bounds, with a fallback. */
function cleanNumber(value, min, max, fallback) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (!Number.isFinite(parsed)) return fallback
  return Math.round(Math.min(max, Math.max(min, parsed)) * 1000) / 1000
}

/** Coerce a boolean field. */
function cleanBool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 1) return true
  if (value === 'false' || value === 0) return false
  return fallback
}

/** Keep only known keys from a plain object. */
function asObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

/**
 * Normalise one external emulator record.
 * @param {unknown} raw
 * @returns {object | undefined}
 */
export function normalizeExternal(raw) {
  const input = asObject(raw)
  const kind = EXTERNAL_KINDS.includes(input.kind) ? input.kind : 'custom'
  const address = cleanString(input.adbAddress, 300)
  const id = cleanString(input.id, 120) || `${kind}-${cleanString(input.name, 60) || address || 'custom'}`
  const name = cleanString(input.name, 120)
  if (name === '' && address === '') return undefined
  return {
    id,
    kind,
    name: name === '' ? address : name,
    enabled: cleanBool(input.enabled, true),
    adbAddress: address,
    installDir: cleanPath(input.installDir),
    managerPath: cleanPath(input.managerPath),
    exePath: cleanPath(input.exePath),
    instanceIndex: cleanInt(input.instanceIndex, 0, 999, 0),
    note: cleanString(input.note, 300),
  }
}

/**
 * Build a complete, validated settings value from any partial input.
 * Unknown keys are dropped; invalid values fall back to the defaults.
 * @param {unknown} input
 */
export function normalizeSettings(input) {
  const base = defaultSettings()
  const source = asObject(input)
  const paths = asObject(source.paths)
  const emulator = asObject(source.emulator)
  const defaults = asObject(source.defaults)
  const build = asObject(source.build)
  const screenshots = asObject(source.screenshots)
  const ui = asObject(source.ui)
  const external = Array.isArray(source.external)
    ? source.external.map(normalizeExternal).filter(entry => entry !== undefined)
    : []
  const disabled = Array.isArray(source.disabledExternal)
    ? [...new Set(source.disabledExternal.filter(value => typeof value === 'string' && value !== '').map(value => value.slice(0, 120)))]
    : []
  const seen = new Set()
  const dedupedExternal = []
  for (const record of external) {
    if (seen.has(record.id)) continue
    seen.add(record.id)
    dedupedExternal.push(record)
  }
  return {
    version: SETTINGS_VERSION,
    toolchain: TOOLCHAINS.includes(source.toolchain) ? source.toolchain : base.toolchain,
    paths: {
      sdkDir: cleanPath(paths.sdkDir),
      javaHome: cleanPath(paths.javaHome),
      adb: cleanPath(paths.adb),
      emulator: cleanPath(paths.emulator),
      avdmanager: cleanPath(paths.avdmanager),
      sdkmanager: cleanPath(paths.sdkmanager),
      androidCli: cleanPath(paths.androidCli),
      gradle: cleanPath(paths.gradle),
    },
    toolchains: {
      dir: cleanPath(asObject(source.toolchains).dir),
    },
    signing: {
      keystore: cleanPath(asObject(source.signing).keystore),
      alias: cleanString(asObject(source.signing).alias, 120),
      storePassword: cleanString(asObject(source.signing).storePassword, 200),
      keyPassword: cleanString(asObject(source.signing).keyPassword, 200),
      storePasswordEnv: cleanString(asObject(source.signing).storePasswordEnv, 120),
      keyPasswordEnv: cleanString(asObject(source.signing).keyPasswordEnv, 120),
    },
    emulator: {
      gpu: GPU_MODES.includes(emulator.gpu) ? emulator.gpu : base.emulator.gpu,
      headless: cleanBool(emulator.headless, base.emulator.headless),
      coldBoot: cleanBool(emulator.coldBoot, base.emulator.coldBoot),
      ramMb: cleanInt(emulator.ramMb, 0, 64_000, base.emulator.ramMb),
      cores: cleanInt(emulator.cores, 0, 32, base.emulator.cores),
      portStart: cleanInt(emulator.portStart, 5554, 5680, base.emulator.portStart),
      extraArgs: cleanString(emulator.extraArgs, 1000),
      bootTimeoutMs: cleanInt(emulator.bootTimeoutMs, 30_000, 1_800_000, base.emulator.bootTimeoutMs),
      wipeOnStart: cleanBool(emulator.wipeOnStart, base.emulator.wipeOnStart),
      startAfterCreate: cleanBool(emulator.startAfterCreate, base.emulator.startAfterCreate),
    },
    disabledExternal: disabled,
    external: dedupedExternal,
    defaults: {
      serial: cleanString(defaults.serial, 200),
      grantPermissions: cleanBool(defaults.grantPermissions, base.defaults.grantPermissions),
      adbTimeoutMs: cleanInt(defaults.adbTimeoutMs, 5_000, 1_800_000, base.defaults.adbTimeoutMs),
    },
    build: {
      gradleTasks: cleanString(build.gradleTasks, 300) || base.build.gradleTasks,
      timeoutMs: cleanInt(build.timeoutMs, 30_000, 3_600_000, base.build.timeoutMs),
      javaRelease: cleanString(build.javaRelease, 10),
      minSdk: cleanInt(build.minSdk, 1, 40, base.build.minSdk),
      targetSdk: cleanInt(build.targetSdk, 1, 40, base.build.targetSdk),
      keystore: cleanPath(build.keystore),
      gradleUserHome: cleanPath(build.gradleUserHome),
    },
    screenshots: {
      dir: cleanPath(screenshots.dir),
      keep: cleanInt(screenshots.keep, 1, 200, base.screenshots.keep),
    },
    ui: {
      refreshSeconds: cleanInt(ui.refreshSeconds, 2, 120, base.ui.refreshSeconds),
      preview: cleanBool(ui.preview, base.ui.preview),
    },
    stream: {
      fps: cleanInt(asObject(source.stream).fps, 2, 15, base.stream.fps),
      idleSeconds: cleanInt(asObject(source.stream).idleSeconds, 5, 300, base.stream.idleSeconds),
      maxWidth: cleanInt(asObject(source.stream).maxWidth, 240, 2400, base.stream.maxWidth),
    },
    control: {
      longPressMs: cleanInt(asObject(source.control).longPressMs, 300, 2000, base.control.longPressMs),
      tapMovePx: cleanInt(asObject(source.control).tapMovePx, 4, 40, base.control.tapMovePx),
      wheelScroll: cleanBool(asObject(source.control).wheelScroll, base.control.wheelScroll),
      scrollSpeed: cleanNumber(asObject(source.control).scrollSpeed, 0.1, 1, base.control.scrollSpeed),
      dragMode: asObject(source.control).dragMode === 'swipe' ? 'swipe' : 'gesture',
      showRipple: cleanBool(asObject(source.control).showRipple, base.control.showRipple),
    },
  }
}

/** Deep clone that is safe for plain settings data. */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Open the settings document.
 *
 * @param {{
 *   filePath?: string,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} [options]
 */
export function createSettings(options = {}) {
  const filePath = options.filePath ?? defaultSettingsPath()
  const logger = options.logger ?? {}
  /** @type {ReturnType<typeof defaultSettings>} */
  let current = defaultSettings()
  let loaded = false
  let degraded = false
  /** @type {Set<(value: any) => void>} */
  const listeners = new Set()
  let writeChain = Promise.resolve()

  /** Move an unreadable document aside so the user's data is not overwritten. */
  async function quarantine(reason) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const aside = `${filePath}.corrupt-${stamp}`
    try {
      await rename(filePath, aside)
      logger.warn?.(`android-forge: settings unreadable (${reason}); moved to ${aside}`)
    } catch (error) {
      logger.warn?.(`android-forge: settings unreadable (${reason}); starting from defaults: ${String(error)}`)
    }
  }

  /** Read the document once. */
  async function load() {
    if (loaded) return
    loaded = true
    try {
      const info = await stat(filePath)
      if (!info.isFile()) {
        degraded = true
        return
      }
      const text = await readFile(filePath, 'utf8')
      if (text.trim() === '') return
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        await quarantine(`JSON 解析失败：${String(/** @type {any} */ (error)?.message ?? error)}`)
        return
      }
      current = normalizeSettings(parsed)
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      if (code === 'ENOENT') return
      degraded = true
      logger.warn?.(`android-forge: cannot read settings at ${filePath}: ${String(error)}`)
    }
  }

  /** Publish the current value to subscribers. */
  function emit() {
    const snapshot = clone(current)
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        logger.warn?.(`android-forge: settings listener failed: ${String(error)}`)
      }
    }
  }

  /** Serialize one write behind the previous one. */
  function enqueue(task) {
    const next = writeChain.then(task, task)
    writeChain = next.then(() => undefined, () => undefined)
    return next
  }

  /** Write the document atomically. */
  async function write() {
    await mkdir(path.dirname(filePath), { recursive: true })
    const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`
    const body = `${JSON.stringify(current, null, 2)}\n`
    await writeFile(temporary, body, 'utf8')
    try {
      await rename(temporary, filePath)
    } catch (error) {
      try {
        await unlink(temporary)
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  return {
    filePath,
    /** Snapshot of the current settings. */
    get() {
      return clone(current)
    },
    /** One-time load (also triggered lazily by {@link get} consumers that await it). */
    async ready() {
      await load()
      return clone(current)
    },
    /** Whether the document could not be read but the plugin keeps running. */
    get degraded() {
      return degraded
    },
    /**
     * Merge a partial patch into the document.
     * @param {unknown} patch
     */
    async update(patch) {
      await load()
      return await enqueue(async () => {
        const merged = { ...current, ...asObject(patch) }
        current = normalizeSettings(merged)
        try {
          await write()
        } catch (error) {
          logger.warn?.(`android-forge: cannot save settings: ${String(error)}`)
          throw error
        }
        emit()
        return clone(current)
      })
    },
    /**
     * Deep-merge a section (`paths`, `emulator`, …) into the document.
     * @param {string} section
     * @param {Record<string, unknown>} patch
     */
    async updateSection(section, patch) {
      await load()
      return await enqueue(async () => {
        const currentSection = asObject(/** @type {any} */ (current)[section])
        current = normalizeSettings({ ...current, [section]: { ...currentSection, ...asObject(patch) } })
        await write()
        emit()
        return clone(current)
      })
    },
    /** Replace the whole document. */
    async replace(next) {
      await load()
      return await enqueue(async () => {
        current = normalizeSettings(next)
        await write()
        emit()
        return clone(current)
      })
    },
    /** Restore defaults (does not delete the file). */
    async reset() {
      return await this.replace(defaultSettings())
    },
    /**
     * Observe changes made through this process.
     * @param {(value: ReturnType<typeof defaultSettings>) => void} listener
     * @returns {() => void}
     */
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Resolve an emulator record by id, including detected ones supplied here. */
    externalById(id, fallbackList = []) {
      const own = current.external.find(record => record.id === id)
      if (own !== undefined) return own
      return fallbackList.find(record => record.id === id)
    },
  }
}


