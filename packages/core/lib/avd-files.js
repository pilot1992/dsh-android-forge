/**
 * Reading AVD definitions from disk.
 *
 * An AVD is two files: `<avd home>/<name>.ini` pointing at a directory, and
 * `<name>.avd/config.ini` describing the device. `emulator -list-avds` only
 * gives names, so the plugin parses the files to show what each device is
 * (API level, ABI, resolution) and to know where its user data lives.
 *
 * Parsing is deliberately forgiving: these files are written by several
 * generations of tools, keys come and go, and a missing key must not hide an
 * AVD that `emulator` can still boot.
 *
 * @module dsh-android-forge/lib/avd-files
 */

import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Directories that may hold AVD definitions, most specific first. */
export function avdSearchDirs() {
  const home = homedir()
  const androidUserHome = typeof process.env.ANDROID_USER_HOME === 'string' && process.env.ANDROID_USER_HOME !== ''
    ? process.env.ANDROID_USER_HOME
    : ''
  const sdkHome = typeof process.env.ANDROID_SDK_HOME === 'string' && process.env.ANDROID_SDK_HOME !== ''
    ? process.env.ANDROID_SDK_HOME
    : ''
  const avdHome = typeof process.env.ANDROID_AVD_HOME === 'string' && process.env.ANDROID_AVD_HOME !== ''
    ? process.env.ANDROID_AVD_HOME
    : ''
  const dirs = []
  if (avdHome !== '') dirs.push(path.resolve(avdHome))
  if (androidUserHome !== '') dirs.push(path.join(path.resolve(androidUserHome), 'avd'))
  if (sdkHome !== '') dirs.push(path.join(path.resolve(sdkHome), '.android', 'avd'))
  dirs.push(path.join(home, '.android', 'avd'))
  return [...new Set(dirs)]
}

/** The directory new AVDs are written to. */
export function primaryAvdHome() {
  return avdSearchDirs()[0]
}

/**
 * Parse an INI-style file the way the Android tools write it: `key=value`,
 * comments start with `#`, and later keys win.
 * @param {string} text
 */
export function parseIni(text) {
  /** @type {Record<string, string>} */
  const map = {}
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const index = line.indexOf('=')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    const value = line.slice(index + 1).trim()
    if (key !== '') map[key] = value
  }
  return map
}

/**
 * Split `system-images/android-35/google_apis/x86_64/` into its parts.
 * @param {string} imageDir
 */
export function parseImageDir(imageDir) {
  const parts = String(imageDir ?? '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]+/)
    .filter(part => part !== '')
  const apiPart = parts.find(part => /^android-(\d+|[A-Za-z]+)$/.test(part)) ?? ''
  const apiIndex = apiPart === '' ? -1 : parts.indexOf(apiPart)
  const api = apiPart.replace(/^android-/, '')
  const tag = apiIndex >= 0 ? (parts[apiIndex + 1] ?? '') : ''
  const abi = apiIndex >= 0 ? (parts[apiIndex + 2] ?? '') : ''
  return {
    api,
    apiLevel: Number(api) || 0,
    tag,
    abi,
    packageId: api === '' ? '' : `system-images;android-${api};${tag};${abi}`,
  }
}

/**
 * Turn one AVD's ini and config maps into the record the plugin exposes.
 * @param {{ name: string, iniPath: string, dir: string, ini: Record<string, string>, config: Record<string, string> }} input
 */
export function avdRecord(input) {
  const { name, iniPath, dir, ini, config } = input
  const sysdir = config['image.sysdir.1'] ?? config['image.sysdir.2'] ?? ''
  const image = parseImageDir(sysdir)
  const target = ini.target ?? config['image.sysdir.1'] ?? ''
  const targetApi = /android-(\d+)/.exec(String(target))?.[1] ?? ''
  const abi = config['abi.type'] ?? config['hw.cpu.abi'] ?? image.abi
  const width = Number(config['hw.lcd.width'] ?? 0) || 0
  const height = Number(config['hw.lcd.height'] ?? 0) || 0
  const density = Number(config['hw.lcd.density'] ?? 0) || 0
  const ram = Number(config['hw.ramSize'] ?? 0) || 0
  const imagePath = sysdir === ''
    ? ''
    : path.isAbsolute(sysdir)
      ? sysdir
      : path.join(process.env.ANDROID_SDK_ROOT ?? process.env.ANDROID_HOME ?? '', sysdir.replace(/\\/g, path.sep))
  return {
    name,
    displayName: config['avd.ini.displayname'] ?? name,
    path: dir,
    iniPath,
    target: String(target),
    apiLevel: image.apiLevel || Number(targetApi) || 0,
    tag: config['tag.id'] ?? image.tag,
    tagDisplay: config['tag.display'] ?? '',
    abi,
    device: config['hw.device.name'] ?? '',
    manufacturer: config['hw.device.manufacturer'] ?? '',
    ramMb: ram,
    resolution: width > 0 && height > 0 ? `${width}x${height}` : '',
    width,
    height,
    density,
    gpuMode: config['hw.gpu.mode'] ?? '',
    gpuEnabled: config['hw.gpu.enabled'] === 'yes' || config['hw.gpu.enabled'] === 'true',
    imageSysdir: sysdir,
    imagePath,
    imageMissing: sysdir === '' ? true : !existsSync(imagePath),
    packageId: image.packageId,
    dataPartition: config['disk.dataPartition.size'] ?? '',
    skin: config['skin.name'] ?? config['SkinPath'] ?? '',
    fastbootColdBoot: config['fastboot.forceColdBoot'] === 'yes',
  }
}

/**
 * List AVDs by scanning every candidate directory.
 * @returns {Promise<Array<ReturnType<typeof avdRecord>>>}
 */
export async function scanAvdFiles() {
  /** @type {Map<string, ReturnType<typeof avdRecord>>} */
  const found = new Map()
  for (const dir of avdSearchDirs()) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.ini')) continue
      const name = entry.name.slice(0, -4)
      if (found.has(name)) continue
      const iniPath = path.join(dir, entry.name)
      let ini
      try {
        ini = parseIni(await readFile(iniPath, 'utf8'))
      } catch {
        continue
      }
      const declared = ini.path ?? ''
      const avdDir = declared !== ''
        ? (path.isAbsolute(declared) ? declared : path.join(dir, declared))
        : path.join(dir, `${name}.avd`)
      let config = {}
      const configPath = path.join(avdDir, 'config.ini')
      try {
        if ((await stat(configPath)).isFile()) config = parseIni(await readFile(configPath, 'utf8'))
      } catch {
        /* a broken AVD keeps its name; imageMissing reports the rest */
      }
      found.set(name, avdRecord({ name, iniPath, dir: avdDir, ini, config }))
    }
  }
  return [...found.values()].sort((left, right) => left.name.localeCompare(right.name))
}

/** Files inside one AVD directory that hold mutable user data. */
export const AVD_DATA_FILES = [
  'userdata-qemu.img',
  'userdata-qemu.img.qcow2',
  'userdata.img',
  'cache.img',
  'cache.img.qcow2',
  'snapshots',
  'sdcard.img',
  'sdcard.img.qcow2',
  'encryptionkey.img',
]
