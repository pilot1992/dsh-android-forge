/**
 * What this machine can actually do with Android.
 *
 * The plugin never guesses a tool path: SDK layouts differ between installers,
 * the `cmdline-tools` folder carries a version segment, the JDK may come from
 * Oracle, Temurin, or Android Studio, and Gradle arrives either as a project
 * wrapper or as a downloaded distribution. `probe()` resolves all of it once,
 * reports what is missing with a concrete fix, and caches the answer so the
 * device page can poll cheaply.
 *
 * Discovery order always is: explicit setting → environment variable → derived
 * from a located tool → well-known install directory → PATH.
 *
 * @module dsh-android-forge/lib/env
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { resolveExecutable, runProcess } from './process.js'
import { compareVersionsDesc } from './util.js'
import { avdSearchDirs, primaryAvdHome, scanAvdFiles } from './avd-files.js'

/** How long a probe stays fresh while the page polls. */
const PROBE_TTL_MS = 15_000

/** Directories that commonly contain a full SDK on Windows. */
const SDK_CANDIDATES = [
  'C:\\Android\\Sdk',
  'C:\\Android\\android-sdk',
  'C:\\AndroidSDK',
  'D:\\Android\\Sdk',
  'D:\\AndroidSDK',
  'E:\\AndroidSDK',
  'E:\\Android\\Sdk',
  'C:\\Users\\Public\\Android\\Sdk',
]

/** Directories that commonly contain a JDK on Windows. */
function jdkCandidates() {
  const home = homedir()
  const roots = [
    'C:\\Program Files\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Amazon Corretto',
    'C:\\Program Files\\Microsoft',
    'C:\\Program Files\\Zulu',
    'C:\\Program Files\\BellSoft',
    'C:\\Program Files\\Android\\Android Studio\\jbr',
    'C:\\Program Files\\JetBrains\\IntelliJ IDEA',
    'D:\\Program Files\\Java',
    path.join(home, '.jdks'),
  ]
  const out = []
  for (const root of roots) {
    if (/jbr$|IDEA/.test(root)) {
      out.push(path.join(root, 'bin', 'javac.exe'))
      out.push(path.join(root, 'jbr', 'bin', 'javac.exe'))
      continue
    }
    let entries = []
    try {
      entries = requireDirectory(root)
    } catch {
      entries = []
    }
    for (const entry of entries.sort(compareVersionsDesc)) out.push(path.join(root, entry, 'bin', 'javac.exe'))
  }
  return out
}

/** Directory listing that returns names only, sorted newest first. */
function requireDirectory(dir) {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
}

/** True when the path is an existing file. */
function isFile(target) {
  if (typeof target !== 'string' || target === '') return false
  try {
    return existsSync(target) && statSync(target).isFile()
  } catch {
    return false
  }
}

/** True when the path is an existing directory. */
function isDir(target) {
  if (typeof target !== 'string' || target === '') return false
  try {
    return existsSync(target) && statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** List directory names, newest-ish first when a comparator is supplied. */
async function listDir(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
  } catch {
    return []
  }
}

/** Run a version command and pull the first capture group out of its output. */
async function probeVersion(command, args, pattern, options = {}) {
  try {
    const result = await runProcess(command, args, {
      timeoutMs: options.timeoutMs ?? 15_000,
      mustSucceed: false,
      env: options.env,
    })
    const text = `${result.stdout}\n${result.stderr}`
    const match = pattern.exec(text)
    return { ok: result.ok, version: match?.[1] ?? '', text: text.trim() }
  } catch {
    return { ok: false, version: '', text: '' }
  }
}

/** Extract a Gradle version from a distribution directory name. */
function gradleVersionFromPath(target) {
  const match = /gradle-([0-9][0-9.]*)(?:-|\\|\/|$)/.exec(String(target ?? ''))
  return match?.[1] ?? ''
}

/** Find `gradle.bat`/`gradle` inside the wrapper cache. */
async function findWrapperGradle() {
  const userHome = typeof process.env.GRADLE_USER_HOME === 'string' && process.env.GRADLE_USER_HOME !== ''
    ? process.env.GRADLE_USER_HOME
    : path.join(homedir(), '.gradle')
  const dists = path.join(userHome, 'wrapper', 'dists')
  const candidates = []
  for (const distEntry of await listDir(dists)) {
    if (!distEntry.isDirectory()) continue
    const distPath = path.join(dists, distEntry.name)
    for (const hashEntry of await listDir(distPath)) {
      if (!hashEntry.isDirectory()) continue
      const hashPath = path.join(distPath, hashEntry.name)
      for (const versionEntry of await listDir(hashPath)) {
        if (!versionEntry.isDirectory()) continue
        const binDir = path.join(hashPath, versionEntry.name, 'bin')
        const bat = path.join(binDir, 'gradle.bat')
        const sh = path.join(binDir, 'gradle')
        if (isFile(bat)) candidates.push({ path: bat, version: gradleVersionFromPath(versionEntry.name), userHome })
        else if (isFile(sh)) candidates.push({ path: sh, version: gradleVersionFromPath(versionEntry.name), userHome })
      }
    }
  }
  return candidates.sort((left, right) => compareVersionsDesc(left.version, right.version))[0]
}

/**
 * Create the environment detector.
 *
 * @param {{
 *   settings: ReturnType<import('./settings.js').createSettings>,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} options
 */
export function createEnvironment(options) {
  const { settings } = options
  const logger = options.logger ?? {}
  /** @type {any} */
  let cached
  let cachedAt = 0
  let inFlight

  /** Resolve the SDK directory and where it came from. */
  function resolveSdkDir(config) {
    const explicit = config.paths.sdkDir
    if (explicit !== '' && isDir(explicit)) return { dir: explicit, source: 'setting' }
    for (const variable of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
      const value = process.env[variable]
      if (typeof value === 'string' && value !== '' && isDir(value)) return { dir: path.resolve(value), source: variable }
    }
    const adb = resolveExecutable([], ['adb'])
    if (adb !== '') {
      const derived = path.dirname(path.dirname(adb))
      if (isDir(path.join(derived, 'platform-tools')) || isDir(path.join(derived, 'build-tools'))) {
        return { dir: derived, source: 'adb-on-path' }
      }
    }
    for (const candidate of SDK_CANDIDATES) {
      if (isDir(candidate) && isDir(path.join(candidate, 'platform-tools'))) return { dir: candidate, source: 'search' }
    }
    const localAppData = process.env.LOCALAPPDATA
    if (typeof localAppData === 'string' && localAppData !== '') {
      const candidate = path.join(localAppData, 'Android', 'Sdk')
      if (isDir(candidate)) return { dir: candidate, source: 'search' }
    }
    return { dir: explicit, source: explicit === '' ? '' : 'setting-missing' }
  }

  /** Scan the SDK's versioned directories. */
  async function scanSdk(dir, config) {
    /** @type {any} */
    const sdk = {
      dir,
      source: '',
      valid: false,
      platformTools: { dir: '', adb: '' },
      cmdlineTools: { dir: '', avdmanager: '', sdkmanager: '', androidCli: '' },
      emulator: { path: '', version: '', installed: false, acceleration: { available: null, detail: '' } },
      buildTools: [],
      platforms: [],
      systemImages: [],
      ndk: { path: '', version: '' },
      licenses: false,
    }
    if (dir === '') return sdk
    sdk.valid = isDir(path.join(dir, 'platform-tools')) || isDir(path.join(dir, 'platforms')) || isDir(path.join(dir, 'build-tools'))

    // platform-tools
    const platformToolsDir = path.join(dir, 'platform-tools')
    const adbName = process.platform === 'win32' ? 'adb.exe' : 'adb'
    const adbFromSdk = path.join(platformToolsDir, adbName)
    sdk.platformTools.dir = platformToolsDir
    sdk.platformTools.adb = isFile(adbFromSdk) ? adbFromSdk : (config.paths.adb !== '' && isFile(config.paths.adb) ? config.paths.adb : resolveExecutable([], ['adb']))

    // cmdline-tools: `latest` first, then the highest version
    const cmdlineRoot = path.join(dir, 'cmdline-tools')
    const cmdlineEntries = (await listDir(cmdlineRoot))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort((left, right) => {
        if (left === 'latest') return -1
        if (right === 'latest') return 1
        return compareVersionsDesc(left, right)
      })
    for (const entry of cmdlineEntries) {
      const binDir = path.join(cmdlineRoot, entry, 'bin')
      const avdmanager = path.join(binDir, process.platform === 'win32' ? 'avdmanager.bat' : 'avdmanager')
      const sdkmanager = path.join(binDir, process.platform === 'win32' ? 'sdkmanager.bat' : 'sdkmanager')
      const androidCli = path.join(binDir, process.platform === 'win32' ? 'android.exe' : 'android')
      if (isFile(avdmanager) || isFile(sdkmanager) || isFile(androidCli)) {
        sdk.cmdlineTools = {
          dir: path.join(cmdlineRoot, entry),
          avdmanager: isFile(avdmanager) ? avdmanager : '',
          sdkmanager: isFile(sdkmanager) ? sdkmanager : '',
          androidCli: isFile(androidCli) ? androidCli : '',
        }
        break
      }
    }
    if (config.paths.avdmanager !== '' && isFile(config.paths.avdmanager)) sdk.cmdlineTools.avdmanager = config.paths.avdmanager
    if (config.paths.sdkmanager !== '' && isFile(config.paths.sdkmanager)) sdk.cmdlineTools.sdkmanager = config.paths.sdkmanager
    if (sdk.cmdlineTools.androidCli === '') {
      sdk.cmdlineTools.androidCli = resolveExecutable([], ['android'])
    }
    if (config.paths.androidCli !== '' && isFile(config.paths.androidCli)) sdk.cmdlineTools.androidCli = config.paths.androidCli

    // emulator
    const emulatorName = process.platform === 'win32' ? 'emulator.exe' : 'emulator'
    const emulatorPath = config.paths.emulator !== '' && isFile(config.paths.emulator)
      ? config.paths.emulator
      : path.join(dir, 'emulator', emulatorName)
    sdk.emulator.path = isFile(emulatorPath) ? emulatorPath : ''
    sdk.emulator.installed = sdk.emulator.path !== ''

    // build-tools
    const buildToolsRoot = path.join(dir, 'build-tools')
    const buildToolNames = (await listDir(buildToolsRoot))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort(compareVersionsDesc)
    for (const name of buildToolNames) {
      const base = path.join(buildToolsRoot, name)
      const exe = file => {
        const candidate = path.join(base, process.platform === 'win32' ? `${file}.exe` : file)
        if (isFile(candidate)) return candidate
        const bat = path.join(base, `${file}.bat`)
        return isFile(bat) ? bat : ''
      }
      sdk.buildTools.push({
        id: name,
        path: base,
        aapt: exe('aapt'),
        aapt2: exe('aapt2'),
        apksigner: exe('apksigner'),
        zipalign: exe('zipalign'),
        d8: exe('d8'),
        aidl: exe('aidl'),
      })
    }

    // platforms
    const platformRoot = path.join(dir, 'platforms')
    for (const entry of (await listDir(platformRoot)).filter(item => item.isDirectory())) {
      const base = path.join(platformRoot, entry.name)
      const jar = path.join(base, 'android.jar')
      const apiMatch = /android-(\d+)/.exec(entry.name)
      sdk.platforms.push({
        id: entry.name,
        apiLevel: apiMatch === null ? 0 : Number(apiMatch[1]),
        path: base,
        androidJar: isFile(jar) ? jar : '',
      })
    }
    sdk.platforms.sort((left, right) => right.apiLevel - left.apiLevel)

    // system images
    const imageRoot = path.join(dir, 'system-images')
    for (const apiEntry of (await listDir(imageRoot)).filter(item => item.isDirectory())) {
      const apiDir = path.join(imageRoot, apiEntry.name)
      for (const tagEntry of (await listDir(apiDir)).filter(item => item.isDirectory())) {
        const tagDir = path.join(apiDir, tagEntry.name)
        for (const abiEntry of (await listDir(tagDir)).filter(item => item.isDirectory())) {
          const abiDir = path.join(tagDir, abiEntry.name)
          const apiMatch = /^android-(\d+)$/.exec(apiEntry.name)
          if (apiMatch === null) continue
          sdk.systemImages.push({
            id: `${apiEntry.name};${tagEntry.name};${abiEntry.name}`,
            packageId: `system-images;${apiEntry.name};${tagEntry.name};${abiEntry.name}`,
            apiLevel: Number(apiMatch[1]),
            tag: tagEntry.name,
            abi: abiEntry.name,
            path: abiDir,
          })
        }
      }
    }
    sdk.systemImages.sort((left, right) => right.apiLevel - left.apiLevel || left.tag.localeCompare(right.tag))

    // ndk (informational)
    const ndkRoot = path.join(dir, 'ndk')
    const ndkEntries = (await listDir(ndkRoot)).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(compareVersionsDesc)
    if (ndkEntries.length > 0) {
      sdk.ndk = { path: path.join(ndkRoot, ndkEntries[0]), version: ndkEntries[0] }
    }

    sdk.licenses = isDir(path.join(dir, 'licenses'))
    return sdk
  }

  /** Resolve the JDK and its tools. */
  async function scanJava(config) {
    /** @type {any} */
    const java = { home: '', source: '', version: '', javac: '', java: '', jar: '', keytool: '', valid: false }
    const explicit = config.paths.javaHome
    const candidates = []
    if (explicit !== '') candidates.push(explicit)
    const fromEnv = process.env.JAVA_HOME
    if (typeof fromEnv === 'string' && fromEnv !== '') candidates.push(fromEnv)
    candidates.push(...jdkCandidates().map(candidate => path.dirname(path.dirname(candidate))))
    for (const home of candidates) {
      if (!isDir(home)) continue
      const bin = path.join(home, 'bin')
      const javac = path.join(bin, process.platform === 'win32' ? 'javac.exe' : 'javac')
      if (!isFile(javac)) continue
      java.home = home
      java.source = home === explicit ? 'setting' : home === fromEnv ? 'JAVA_HOME' : 'search'
      java.javac = javac
      java.java = isFile(path.join(bin, process.platform === 'win32' ? 'java.exe' : 'java')) ? path.join(bin, process.platform === 'win32' ? 'java.exe' : 'java') : ''
      java.jar = isFile(path.join(bin, process.platform === 'win32' ? 'jar.exe' : 'jar')) ? path.join(bin, process.platform === 'win32' ? 'jar.exe' : 'jar') : ''
      java.keytool = isFile(path.join(bin, process.platform === 'win32' ? 'keytool.exe' : 'keytool')) ? path.join(bin, process.platform === 'win32' ? 'keytool.exe' : 'keytool') : ''
      java.valid = true
      break
    }
    if (!java.valid) {
      // A JDK may still be reachable through PATH without JAVA_HOME.
      const javacOnPath = resolveExecutable([], ['javac'])
      if (javacOnPath !== '') {
        const bin = path.dirname(javacOnPath)
        java.home = path.dirname(bin)
        java.source = 'PATH'
        java.javac = javacOnPath
        java.java = resolveExecutable([path.join(bin, process.platform === 'win32' ? 'java.exe' : 'java')], ['java'])
        java.jar = resolveExecutable([path.join(bin, process.platform === 'win32' ? 'jar.exe' : 'jar')], ['jar'])
        java.keytool = resolveExecutable([path.join(bin, process.platform === 'win32' ? 'keytool.exe' : 'keytool')], ['keytool'])
        java.valid = true
      }
    }
    return java
  }

  /** Resolve a Gradle entry point. */
  async function scanGradle(config) {
    /** @type {any} */
    const gradle = { kind: 'none', path: '', version: '', userHome: '' }
    if (config.paths.gradle !== '' && isFile(config.paths.gradle)) {
      gradle.kind = 'setting'
      gradle.path = config.paths.gradle
      gradle.version = gradleVersionFromPath(config.paths.gradle)
      return gradle
    }
    const onPath = resolveExecutable([], ['gradle'])
    if (onPath !== '') {
      gradle.kind = 'system'
      gradle.path = onPath
      gradle.version = gradleVersionFromPath(onPath)
      return gradle
    }
    const wrapper = await findWrapperGradle()
    if (wrapper !== undefined) {
      gradle.kind = 'wrapper-cache'
      gradle.path = wrapper.path
      gradle.version = wrapper.version
      gradle.userHome = wrapper.userHome
    }
    return gradle
  }

  /** Probe the runtime versions that matter, in parallel. */
  async function probeVersions(sdk, java, gradle, config, deep) {
    const javaEnv = java.home === '' ? {} : { JAVA_HOME: java.home }
    const tasks = []
    if (sdk.platformTools.adb !== '') {
      tasks.push(probeVersion(sdk.platformTools.adb, ['version'], /Android Debug Bridge version\s+([^\s]+)/i).then(result => {
        sdk.platformTools.version = result.version
      }))
    }
    if (sdk.emulator.path !== '') {
      tasks.push(probeVersion(sdk.emulator.path, ['-version'], /Android emulator version\s+([^\s]+)/i, { timeoutMs: 30_000 }).then(result => {
        sdk.emulator.version = result.version
      }))
      tasks.push(probeVersion(sdk.emulator.path, ['-accel-check'], /([\s\S]*)/, { timeoutMs: 30_000 }).then(result => {
        const text = `${result.text}`
        const usable = /is installed and usable/i.test(text)
        const broken = /not (?:installed|usable)|failed|cannot|error/i.test(text)
        // The tool prints an "accel:" header, a numeric code, the verdict, and a
        // trailing "accel" marker; only the verdict is worth showing.
        const detailLines = text.split(/\r?\n/)
          .map(line => line.trim())
          .filter(line => line !== ''
            && !/^accel:?$/i.test(line)
            && !/^-?\d+$/.test(line)
            && !/^accel$/i.test(line))
        sdk.emulator.acceleration = {
          available: usable ? true : broken ? false : null,
          detail: detailLines.slice(0, 2).join(' · '),
        }
      }))
    }
    if (sdk.cmdlineTools.androidCli !== '') {
      tasks.push(probeVersion(sdk.cmdlineTools.androidCli, ['-V'], /([0-9][0-9.]*)/, { timeoutMs: 30_000 }).then(result => {
        sdk.cmdlineTools.version = result.version
      }))
    }
    if (java.valid) {
      tasks.push(probeVersion(java.javac, ['-version'], /javac\s+([^\s]+)/i).then(result => {
        java.version = result.version
      }))
    }
    if (deep && gradle.path !== '') {
      tasks.push(probeVersion(gradle.path, ['--version'], /Gradle\s+([0-9][^\s]*)/i, { timeoutMs: 60_000, env: javaEnv }).then(result => {
        if (result.version !== '') gradle.version = result.version
        gradle.verified = result.ok
      }))
    }
    await Promise.all(tasks)
    return { sdk, java, gradle }
  }

  /** Build the user-facing health list from a probe result. */
  function computeHealth(report) {
    /** @type {Array<{ code: string, level: string, message: string, fix: string }>} */
    const problems = []
    if (report.sdk.dir === '' || !report.sdk.valid) {
      problems.push({
        code: 'sdk/missing',
        level: 'error',
        message: '没有找到 Android SDK。',
        fix: '在「安卓工坊 → 设置」里填写 SDK 路径，或安装 Android 命令行工具并把 ANDROID_HOME 指向 SDK。',
      })
    }
    if (report.sdk.valid && report.sdk.platformTools.adb === '') {
      problems.push({
        code: 'sdk/platform-tools-missing',
        level: 'error',
        message: 'SDK 里没有 adb（platform-tools）。',
        fix: '运行 android_sdk（action=install，packages=["platform-tools"]）。',
      })
    }
    if (report.sdk.valid && !report.sdk.emulator.installed) {
      problems.push({
        code: 'emulator/missing',
        level: 'warn',
        message: '没有安装 Google 的模拟器组件（emulator）。',
        fix: '运行 android_sdk（action=install，packages=["emulator"]），之后就能创建并启动 AVD。',
      })
    } else if (report.sdk.emulator.acceleration.available === false) {
      problems.push({
        code: 'emulator/no-acceleration',
        level: 'warn',
        message: '模拟器没有可用的硬件加速，启动会很慢或失败。',
        fix: '在 BIOS 打开虚拟化，并启用 Windows Hypervisor Platform（或安装 AEHD 驱动）。',
      })
    }
    if (report.sdk.valid && report.sdk.systemImages.length === 0) {
      problems.push({
        code: 'sdk/system-image-missing',
        level: 'warn',
        message: '没有系统镜像，创建不了 AVD。',
        fix: '运行 android_sdk（action=install，packages=["system-images;android-35;google_apis;x86_64"]）。',
      })
    }
    if (report.sdk.valid && report.sdk.platforms.length === 0) {
      problems.push({
        code: 'sdk/platform-missing',
        level: 'warn',
        message: '没有安装任何 Android 平台（android.jar），构建会失败。',
        fix: '运行 android_sdk（action=install，packages=["platforms;android-35"]）。',
      })
    }
    if (report.sdk.valid && report.sdk.buildTools.length === 0) {
      problems.push({
        code: 'sdk/build-tools-missing',
        level: 'warn',
        message: '没有安装 build-tools，构建 APK 会失败。',
        fix: '运行 android_sdk（action=install，packages=["build-tools;35.0.0"]）。',
      })
    }
    if (!report.java.valid) {
      problems.push({
        code: 'java/missing',
        level: 'warn',
        message: '没有找到 JDK（javac），构建 APK 会失败。',
        fix: '安装 JDK 17 或更高版本，或在设置里填写 Java Home。',
      })
    }
    if (!report.gradle.available) {
      problems.push({
        code: 'gradle/missing',
        level: 'info',
        message: '没有找到 Gradle（项目里没有 gradlew，系统里也没有 gradle）。',
        fix: '用 Gradle 构建前先给项目加 wrapper，或在设置里指定 gradle 路径；快速构建不需要 Gradle。',
      })
    } else {
      // Gradle 8.x/9.x refuse class files from very new JDKs ("Unsupported class
      // file major version 71" on JDK 27). Say so before the user meets it in a
      // build log; the quick pipeline is unaffected.
      const javaMajor = Number(/^(\d+)/.exec(String(report.java.version ?? ''))?.[1] ?? 0)
      const gradleMajor = Number(/^(\d+)/.exec(String(report.gradle.version ?? ''))?.[1] ?? 0)
      if (report.java.valid && javaMajor >= 24 && gradleMajor > 0 && gradleMajor <= 9) {
        problems.push({
          code: 'java/gradle-incompatible',
          level: 'info',
          message: `当前 JDK ${javaMajor} 对 Gradle ${report.gradle.version} 可能太新（Gradle 8.x/9.x 通常支持到 JDK 17–23）。`,
          fix: 'Gradle 构建如果报 “Unsupported class file major version”，在设置里把 Java Home 指向 JDK 17 或 21；快速构建（android_build action=quick）不受影响。',
        })
      }
    }
    const level = problems.some(problem => problem.level === 'error')
      ? 'error'
      : problems.some(problem => problem.level === 'warn')
        ? 'warn'
        : 'ok'
    return { level, problems }
  }

  /** One probe pass. */
  async function probeOnce(deep) {
    const startedAt = Date.now()
    const config = settings.get()
    const sdkSource = resolveSdkDir(config)
    const [sdk, java, gradle] = await Promise.all([
      scanSdk(sdkSource.dir, config),
      scanJava(config),
      scanGradle(config),
    ])
    sdk.source = sdkSource.source
    await probeVersions(sdk, java, gradle, config, deep)
    const avds = await scanAvdFiles()
    const report = {
      at: Date.now(),
      durationMs: Date.now() - startedAt,
      platform: process.platform,
      arch: process.arch,
      sdk,
      java,
      gradle: { ...gradle, available: gradle.path !== '' },
      androidCli: {
        path: sdk.cmdlineTools.androidCli,
        version: sdk.cmdlineTools.version ?? '',
        available: sdk.cmdlineTools.androidCli !== '',
      },
      avds,
      avdHome: primaryAvdHome(),
      avdHomes: avdSearchDirs(),
      tools: {
        adb: sdk.platformTools.adb ?? '',
        emulator: sdk.emulator.path ?? '',
        avdmanager: sdk.cmdlineTools.avdmanager ?? '',
        sdkmanager: sdk.cmdlineTools.sdkmanager ?? '',
        androidCli: sdk.cmdlineTools.androidCli ?? '',
        javac: java.javac ?? '',
        java: java.java ?? '',
        jar: java.jar ?? '',
        keytool: java.keytool ?? '',
        gradle: gradle.path ?? '',
        aapt: sdk.buildTools[0]?.aapt ?? '',
        aapt2: sdk.buildTools[0]?.aapt2 ?? '',
        apksigner: sdk.buildTools[0]?.apksigner ?? '',
        zipalign: sdk.buildTools[0]?.zipalign ?? '',
        d8: sdk.buildTools[0]?.d8 ?? '',
      },
      capabilities: {
        adb: (sdk.platformTools.adb ?? '') !== '',
        emulator: sdk.emulator.installed === true,
        avdmanager: (sdk.cmdlineTools.avdmanager ?? '') !== '',
        sdkmanager: (sdk.cmdlineTools.sdkmanager ?? '') !== '',
        androidCli: (sdk.cmdlineTools.androidCli ?? '') !== '',
        systemImages: sdk.systemImages.length > 0,
        platforms: sdk.platforms.length > 0,
        buildTools: sdk.buildTools.length > 0,
        java: java.valid === true,
        gradle: gradle.path !== '',
        acceleration: sdk.emulator.acceleration?.available ?? null,
        canCreateAvd: sdk.systemImages.length > 0 && ((sdk.cmdlineTools.avdmanager ?? '') !== '' || (sdk.cmdlineTools.androidCli ?? '') !== ''),
        canBootEmulator: sdk.emulator.installed === true && avds.length > 0,
        canBuildQuick: java.valid === true && sdk.buildTools.length > 0 && sdk.platforms.length > 0,
        canBuildGradle: java.valid === true,
      },
    }
    report.health = computeHealth(report)
    return report
  }

  return {
    /** Last successful report, if any (may be undefined before the first probe). */
    get() {
      return cached
    },
    /** Force the next {@link probe} to recompute. */
    invalidate() {
      cachedAt = 0
    },
    /**
     * Probe the environment, reusing the cached report while it is fresh.
     * @param {{ refresh?: boolean, deep?: boolean }} [probeOptions]
     */
    async probe(probeOptions = {}) {
      const now = Date.now()
      if (probeOptions.refresh !== true && cached !== undefined && now - cachedAt < PROBE_TTL_MS) return cached
      if (inFlight !== undefined) return await inFlight
      inFlight = (async () => {
        try {
          cached = await probeOnce(probeOptions.deep === true)
          cachedAt = Date.now()
          logger.debug?.(`android-forge: probed environment in ${cached.durationMs}ms`)
          return cached
        } finally {
          inFlight = undefined
        }
      })()
      return await inFlight
    },
    /** Convenience: the resolved SDK directory. */
    async sdkDir() {
      const report = await this.probe()
      return report.sdk.dir
    },
    /** Convenience: an SDK toolmap entry or an empty string. */
    async tool(name) {
      const report = await this.probe()
      return report.tools[name] ?? ''
    },
    /** Remove every cache entry (used when settings change). */
    reset() {
      cached = undefined
      cachedAt = 0
    },
  }
}

/** Re-exported for callers that only need the stat helpers. */
export { isDir as isDirectory, isFile as isFilePresent }
