/**
 * Creating, deleting, and wiping Android Virtual Devices.
 *
 * An AVD is a pair of files (`<name>.ini` in an AVD home plus a `.avd`
 * directory holding `config.ini`), and the only supported way to produce a
 * complete one on Windows is `avdmanager.bat create avd`, which:
 *
 * - is a batch file that must be launched through `cmd.exe` (process.js does
 *   that), and needs the SDK location and a JDK on its environment;
 * - asks `Do you wish to create a custom hardware profile? [no]` on stdin and
 *   hangs forever when nobody answers;
 * - reports almost everything on stdout, including the license failure that
 *   is the most common reason a create does nothing;
 * - accepts a device profile by id (`medium_phone`), but the page has profile
 *   names, so they have to be resolved through `avdmanager list device`.
 *
 * This module owns all of that, plus the two destructive operations. Both of
 * them refuse to touch an AVD whose emulator is running, because deleting the
 * files of a live emulator corrupts its disk image and leaves a locked folder
 * behind on Windows. The "is it running" answer comes from the emulator module
 * through `isRunning` so there is one source of truth (the durable emulator
 * state file), not a second guess here.
 *
 * It also owns the hardware editor: `config()` reads an AVD's `config.ini` and
 * types the curated keys, `updateConfig()` validates every requested change
 * before writing any of them. `config.ini` is the only place RAM, heap, camera
 * and sensor settings live (`avdmanager create` has no flags for them), and the
 * file is written by several generations of tools, so edits patch the existing
 * text instead of regenerating it — see {@link applyConfigOverrides}.
 *
 * @module dsh-android-forge/lib/avd
 */

import { existsSync } from 'node:fs'
import { readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { AVD_DATA_FILES, parseIni, primaryAvdHome, scanAvdFiles } from 'dsh-android-forge/lib/avd-files.js'
import { oneLineOrEmpty, runProcess } from 'dsh-android-forge/lib/process.js'
import { clampInt, oneLine } from 'dsh-android-forge/lib/util.js'

/** AVD names the emulator tool itself accepts. */
export const AVD_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/** Device profile definitions do not change while the page is open. */
const DEVICE_PROFILES_TTL_MS = 10 * 60_000

/** `avdmanager create` is slow on a cold JVM but must never hang forever. */
const CREATE_TIMEOUT_MS = 180_000

/** Listing profiles is a JVM start plus a long table. */
const PROFILE_TIMEOUT_MS = 60_000

/** Keep a broken avdmanager from flooding the task log. */
const OUTPUT_LIMIT = 200_000

/** Deleting on Windows can lose a race with the emulator writing its shutdown state. */
const DELETE_ATTEMPTS = 3

/** Pause between delete attempts. */
const DELETE_RETRY_MS = 700

/**
 * Validate an AVD name before it reaches the filesystem or a command line.
 *
 * @param {unknown} input
 * @returns {{ ok: boolean, name: string, message: string }}
 */
export function validateAvdName(input) {
  const name = typeof input === 'string' ? input.trim() : ''
  if (name === '') {
    return { ok: false, name: '', message: '需要先给 AVD 起一个名字，例如 forge_phone（字母、数字、点、下划线、连字符）。' }
  }
  if (name === '.' || name === '..' || !AVD_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      name,
      message: `AVD 名称「${oneLine(name, 80)}」不合法：只能用字母、数字、点、下划线、连字符，长度 1–64。`,
    }
  }
  return { ok: true, name, message: '' }
}

/**
 * Split an image reference into its package components.
 *
 * Accepted spellings on purpose, because the value can arrive from the page
 * picker, from an agent that copied a `report.sdk.systemImages` entry, from
 * `sdkmanager --list`, or from a path in a bug report:
 *
 * - `system-images;android-35;google_apis;x86_64` (package id)
 * - `android-35;google_apis;x86_64` (the `id` field of an image record)
 * - `system-images/android-35/google_apis/x86_64`
 * - `%ANDROID_HOME%\system-images\android-35\google_apis\x86_64\`
 * - a bare `android-35` or `google_apis` (prefix filter, resolved later)
 *
 * @param {unknown} input
 * @returns {{ raw: string, packageId: string, apiPart: string, tag: string, abi: string, segments: string[] }}
 */
export function parseImageSpec(input) {
  const raw = typeof input === 'string' ? input.trim().replace(/^"(.*)"$/, '$1') : ''
  if (raw === '') {
    return { raw: '', packageId: '', apiPart: '', tag: '', abi: '', segments: [] }
  }
  let parts = raw.split(/[\\/;]+/).filter(part => part !== '' && part !== '.')
  // Tolerate a full path: everything before the `system-images` folder is noise.
  const marker = parts.findIndex(part => part.toLowerCase() === 'system-images')
  if (marker >= 0) parts = parts.slice(marker + 1)
  const [apiPart = '', tag = '', abi = ''] = parts
  const segments = parts.slice(0, 3)
  // Only claim a package id when it cannot be ambiguous; a partial id is for
  // matching against the installed list, never for passing to avdmanager.
  const packageId = parts.length >= 3
    ? ['system-images', apiPart, tag, abi].join(';')
    : ''
  return { raw, packageId, apiPart, tag, abi, segments }
}

/** Render installed images as one bounded line for a message. */
function formatImageList(images, limit = 6) {
  const rows = images.slice(0, limit).map(image => {
    const spec = parseImageSpec(image.packageId)
    return `${spec.apiPart || `api ${image.apiLevel}`} · ${spec.tag || image.tag || '?'} · ${spec.abi || image.abi || '?'}`
  })
  const more = images.length > limit ? ` 等 ${images.length} 个` : ''
  return `${rows.join('；')}${more}`
}

/** Rank candidate images so the most useful one comes first. */
function rankImages(images) {
  const tagRank = tag => {
    if (tag === 'google_apis') return 0
    if (tag === 'default') return 1
    if (tag === 'google_apis_playstore') return 2
    return 3
  }
  const abiRank = abi => (abi === 'x86_64' ? 0 : abi === 'x86' ? 1 : 2)
  return [...images].sort((left, right) => {
    const api = (right.apiLevel ?? 0) - (left.apiLevel ?? 0)
    if (api !== 0) return api
    const tag = tagRank(left.tag) - tagRank(right.tag)
    if (tag !== 0) return tag
    return abiRank(left.abi) - abiRank(right.abi)
  })
}

/**
 * Pick the installed system image a create should use.
 *
 * The image has to be installed: `avdmanager create` downloads nothing, and a
 * wrong id otherwise fails with an opaque "Package path is not valid".
 *
 * @param {Array<{ id?: string, packageId?: string, path?: string, apiLevel?: number, tag?: string, abi?: string }>} images
 * @param {unknown} input
 * @returns {{ ok: boolean, image?: any, candidates: any[], message: string }}
 */
export function resolveImageSpec(images, input) {
  const list = Array.isArray(images) ? images.filter(image => image !== null && typeof image === 'object' && image.packageId) : []
  if (list.length === 0) {
    return {
      ok: false,
      candidates: [],
      message: '没有已安装的系统镜像，创建不了 AVD。用 android_sdk（action=install，packages=["system-images;android-35;google_apis;x86_64"]）先装一个。',
    }
  }
  const spec = parseImageSpec(input)
  if (spec.raw === '') {
    if (list.length === 1) return { ok: true, image: list[0], candidates: [list[0]], message: '' }
    return {
      ok: false,
      candidates: list,
      message: `需要指定系统镜像。已安装：${formatImageList(rankImages(list))}`,
    }
  }

  // 1. An exact package id / id / filesystem path wins.
  const lower = spec.raw.toLowerCase()
  const exact = list.find(image => String(image.packageId ?? '').toLowerCase() === lower
    || String(image.id ?? '').toLowerCase() === lower
    || String(image.path ?? '').toLowerCase() === lower
    || `system-images;${String(image.id ?? '').toLowerCase()}` === lower)
  if (exact !== undefined) return { ok: true, image: exact, candidates: [exact], message: '' }

  // 2. A prefix of the package id (`android-35`, `android-35;google_apis`, …).
  const prefixMatches = list.filter(image => {
    const imageSpec = parseImageSpec(image.packageId)
    const imageSegments = imageSpec.segments
    if (spec.segments.length > imageSegments.length) return false
    return spec.segments.every((segment, index) => segment.toLowerCase() === String(imageSegments[index] ?? '').toLowerCase())
  })

  // 3. A single token that names a tag or an ABI rather than an API level.
  const tokens = /^android-\d+$/i.test(spec.segments[0] ?? '')
    ? prefixMatches
    : list.filter(image => {
        const imageSpec = parseImageSpec(image.packageId)
        const token = String(spec.segments[0] ?? '').toLowerCase()
        return token !== '' && (imageSpec.tag.toLowerCase() === token || imageSpec.abi.toLowerCase() === token)
      })

  const matches = prefixMatches.length > 0 ? prefixMatches : tokens
  if (matches.length === 0) {
    return {
      ok: false,
      candidates: list,
      message: `没有找到匹配「${oneLine(spec.raw, 120)}」的已安装系统镜像。已安装：${formatImageList(rankImages(list))}`,
    }
  }
  const ranked = rankImages(matches)
  return { ok: true, image: ranked[0], candidates: ranked, message: '' }
}

/**
 * Parse the blocks printed by `avdmanager list device`.
 *
 * Example block:
 * `id: 15 or "medium_phone"` / `    Name: Medium Phone` / `    OEM : Google` /
 * `    Tag : `
 *
 * The command writes a lot of `Loading local repository` progress before the
 * table, so leading noise has to be ignored instead of erroring.
 *
 * @param {string} text
 * @returns {Array<{ id: string, name: string, oem: string, tag: string }>}
 */
export function parseDeviceList(text) {
  /** @type {Array<{ id: string, name: string, oem: string, tag: string }>} */
  const devices = []
  /** @type {{ id: string, name: string, oem: string, tag: string } | undefined} */
  let current
  const flush = () => {
    if (current !== undefined && current.id !== '') devices.push(current)
    current = undefined
  }
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    if (/^-{3,}$/.test(line)) {
      flush()
      continue
    }
    const idLine = /^id\s*:\s*(.+)$/i.exec(line)
    if (idLine !== null) {
      flush()
      const quoted = /or\s+"([^"]+)"/i.exec(idLine[1])
      const id = (quoted?.[1] ?? idLine[1]).replace(/^"|"$/g, '').trim()
      current = { id, name: '', oem: '', tag: '' }
      continue
    }
    if (current === undefined) continue
    const field = /^(Name|OEM|Tag)\s*:\s*(.*)$/i.exec(line)
    if (field === null) continue
    const key = field[1].toLowerCase()
    const value = field[2].trim()
    if (key === 'name') current.name = value
    else if (key === 'oem') current.oem = value
    else current.tag = value
  }
  flush()
  return devices.filter(device => device.id !== '')
}

/**
 * Resolve a device profile id from what a user typed.
 *
 * `avdmanager -d` accepts an id or an index, not a display name; the settings
 * page and the agent both work with ids, but a human may paste a name.
 *
 * @param {unknown} device
 * @param {Array<{ id: string, name: string }>} [profiles]
 */
export function resolveDeviceProfile(device, profiles = []) {
  const raw = typeof device === 'string' ? device.trim() : ''
  if (raw === '') return ''
  const lower = raw.toLowerCase()
  const byId = profiles.find(profile => profile.id.toLowerCase() === lower)
  if (byId !== undefined) return byId.id
  const byName = profiles.find(profile => profile.name.toLowerCase() === lower)
  if (byName !== undefined) return byName.id
  // An index (`-d 15`) or a profile id the cached list does not know yet.
  return raw
}

/**
 * Patch keys of an AVD `config.ini` while keeping every other line intact.
 *
 * The config is a flat key=value file written by more than one tool, so the
 * replacement must preserve ordering and comments; only the keys asked for may
 * change, and missing keys are appended.
 *
 * @param {string} text
 * @param {Record<string, string | number>} overrides
 * @returns {string}
 */
export function applyConfigOverrides(text, overrides = {}) {
  const entries = Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
  if (entries.length === 0) return String(text ?? '')
  const wanted = new Map(entries.map(([key, value]) => [key, String(value)]))
  const seen = new Set()
  /** @type {string[]} */
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const index = line.indexOf('=')
    if (index > 0) {
      const key = line.slice(0, index).trim()
      if (wanted.has(key)) {
        out.push(`${key}=${wanted.get(key)}`)
        seen.add(key)
        continue
      }
    }
    out.push(line)
  }
  for (const [key, value] of wanted) if (!seen.has(key)) out.push(`${key}=${value}`)
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  return `${out.join('\n')}\n`
}

/**
 * The `config.ini` keys the hardware editor may change.
 *
 * `config.ini` has hundreds of keys; only the ones a user can reason about are
 * exposed. Each entry carries everything a form needs (`kind`, range or allowed
 * values, a Chinese label and description), so neither the page nor an agent
 * has to know the file format.
 *
 * `kind` also decides the type of the `current` value and of an incoming one:
 *
 * - `number` — megabytes as an integer; a file that says `hw.ramSize=2G` is
 *   reported as `2048`, and a change is written as a plain number of MB. Both
 *   spellings are honoured by the emulator (measured on 37.3.10: plain `4096`
 *   and `4096M` both booted a 3920 MB guest), and the plain form is the one
 *   `create()` writes and `avdRecord.ramMb` can read back.
 * - `size` — a size string such as `800M` or `4G`; `min`/`max` are size
 *   strings too, and a change is normalised to `<mb>M` before it is written.
 * - `enum` — one of `values`.
 * - `boolean` — stored as `yes`/`no`, edited as `true`/`false`.
 *
 * `min`/`max` are deliberately conservative: the emulator accepts more, but a
 * typo (a 64 MB RAM AVD, a 1 TB data partition) breaks a boot in a way that is
 * hard to diagnose.
 */
export const CONFIG_FIELDS = [
  {
    key: 'hw.ramSize',
    label: '运行内存',
    kind: 'number',
    min: 512,
    max: 8192,
    unit: 'MB',
    description: '模拟器的 RAM。越大越流畅，但会占用主机内存；改完要重启模拟器才生效。新镜像可能自带更高的下限（实测 API 36 Play Store 镜像约 2.5GB，设更小会被自动抬高）。',
  },
  {
    key: 'vm.heapSize',
    label: 'Java 堆上限',
    kind: 'number',
    min: 16,
    max: 1024,
    unit: 'MB',
    description: '每个应用进程的 ART/Dalvik 堆上限。新版系统镜像可能用自己的 dalvik.vm.heapsize 覆盖它（实测 API 36 Play Store 镜像固定 576m）。',
  },
  {
    key: 'disk.dataPartition.size',
    label: '数据分区大小',
    kind: 'size',
    min: '256M',
    max: '64G',
    description: 'userdata 分区的大小，支持 800M、4G 这样的写法；改大以后旧镜像不会自动长大，需要清数据才会重建。',
  },
  {
    key: 'hw.camera.back',
    label: '后置摄像头',
    kind: 'enum',
    values: ['none', 'emulated', 'webcam0'],
    description: 'emulated 是模拟摄像头，webcam0 会把主机摄像头接进去；none 表示没有后摄。',
  },
  {
    key: 'hw.camera.front',
    label: '前置摄像头',
    kind: 'enum',
    values: ['none', 'emulated', 'webcam0'],
    description: '同上，前置。',
  },
  {
    key: 'hw.gps',
    label: 'GPS',
    kind: 'boolean',
    description: '是否提供定位硬件。',
  },
  {
    key: 'hw.keyboard',
    label: '硬件键盘',
    kind: 'boolean',
    description: '开：除了软键盘之外还接一个物理键盘；很多输入法/自动化脚本依赖它。',
  },
  {
    key: 'hw.audioInput',
    label: '麦克风输入',
    kind: 'boolean',
    description: '是否把主机麦克风接入模拟器。',
  },
  {
    key: 'hw.sensors.orientation',
    label: '方向传感器',
    kind: 'boolean',
    description: '屏幕旋转/方向传感器是否可用。',
  },
  {
    key: 'hw.sensors.proximity',
    label: '距离传感器',
    kind: 'boolean',
    description: '通话场景常用；某些应用在它缺失时会黑屏，可以关掉试试。',
  },
  {
    key: 'showDeviceFrame',
    label: '显示设备外框',
    kind: 'boolean',
    description: '启动时是否画手机外壳边框（只影响窗口外观）。',
  },
  {
    key: 'hw.gpu.enabled',
    label: '启用 GPU 加速',
    kind: 'boolean',
    description: '硬件 GPU 渲染开关；关掉走软件渲染，兼容性更好但慢。启动参数里的 -gpu 优先级更高。',
  },
]

/** Lookup table for {@link CONFIG_FIELDS}. */
const CONFIG_FIELD_BY_KEY = new Map(CONFIG_FIELDS.map(field => [field.key, field]))

/** Keys an "unknown key" error lists, so the caller can pick a valid one. */
const CONFIG_KEY_LIST = CONFIG_FIELDS.map(field => field.key).join('、')

/**
 * Parse a size (`4G`, `800M`, `1.5G`, `2048`) into megabytes.
 *
 * `config.ini` writes sizes with an optional K/M/G suffix, and the emulator
 * also accepts a bare number of megabytes, so both spellings are understood.
 *
 * @param {unknown} value
 * @returns {number | undefined} Whole megabytes, or `undefined` when not a size.
 */
export function parseSizeMb(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined
    return Math.round(value)
  }
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '') return undefined
  const match = /^(\d+(?:\.\d+)?)\s*([KMGT]?)B?$/i.exec(text)
  if (match === null) return undefined
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const unit = (match[2] || 'M').toUpperCase()
  const factor = unit === 'K' ? 1 / 1024 : unit === 'M' ? 1 : unit === 'G' ? 1024 : 1024 * 1024
  return Math.round(amount * factor)
}

/**
 * Check and normalise one requested value for a curated field.
 *
 * @param {any} field
 * @param {unknown} value
 * @returns {{ value?: string, error?: string }} The `config.ini` spelling, or a Chinese reason.
 */
function coerceConfigValue(field, value) {
  if (field.kind === 'number') {
    const mb = parseSizeMb(value)
    if (mb === undefined) {
      return { error: `「${field.label}」（${field.key}）需要一个数字（单位 MB），收到「${oneLine(String(value ?? ''), 40)}」。` }
    }
    if (mb < field.min || mb > field.max) {
      return { error: `「${field.label}」（${field.key}）只支持 ${field.min}–${field.max}${field.unit}，收到 ${mb}${field.unit}。` }
    }
    return { value: String(mb) }
  }
  if (field.kind === 'size') {
    const mb = parseSizeMb(value)
    if (mb === undefined) {
      return { error: `「${field.label}」（${field.key}）需要一个大小，例如 800M、4G，收到「${oneLine(String(value ?? ''), 40)}」。` }
    }
    const minMb = parseSizeMb(field.min) ?? 0
    const maxMb = parseSizeMb(field.max) ?? Number.MAX_SAFE_INTEGER
    if (mb < minMb || mb > maxMb) {
      return { error: `「${field.label}」（${field.key}）只支持 ${field.min}–${field.max}，收到「${oneLine(String(value ?? ''), 40)}」。` }
    }
    return { value: `${mb}M` }
  }
  if (field.kind === 'enum') {
    const text = String(value ?? '').trim().toLowerCase()
    if (!field.values.includes(text)) {
      return { error: `「${field.label}」（${field.key}）只能是 ${field.values.join(' / ')}，收到「${oneLine(String(value ?? ''), 40)}」。` }
    }
    return { value: text }
  }
  if (typeof value === 'boolean') return { value: value ? 'yes' : 'no' }
  const text = String(value ?? '').trim().toLowerCase()
  if (text === 'yes' || text === 'true' || text === 'on' || text === '1') return { value: 'yes' }
  if (text === 'no' || text === 'false' || text === 'off' || text === '0') return { value: 'no' }
  return { error: `「${field.label}」（${field.key}）只能是 yes 或 no，收到「${oneLine(String(value ?? ''), 40)}」。` }
}

/**
 * Validate a whole set of `config.ini` changes before anything is written.
 *
 * All-or-nothing on purpose: a half-applied hardware profile (new RAM but old
 * heap, camera switched on with an invalid mode rejected) is a configuration
 * nobody asked for, and a boot with it is hard to explain.
 *
 * @param {unknown} changes A `{ key: value }` object.
 * @returns {{ ok: boolean, cleaned: Record<string, string>, errors: Array<{ key: string, message: string }> }}
 */
export function validateConfigChanges(changes) {
  if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) {
    return { ok: false, cleaned: {}, errors: [{ key: '', message: '需要一个 { 配置项: 新值 } 的对象。' }] }
  }
  const keys = Object.keys(changes)
  if (keys.length === 0) return { ok: false, cleaned: {}, errors: [{ key: '', message: '没有要修改的配置项。' }] }
  /** @type {Array<{ key: string, message: string }>} */
  const errors = []
  /** @type {Record<string, string>} */
  const cleaned = {}
  for (const key of keys) {
    const field = CONFIG_FIELD_BY_KEY.get(key)
    if (field === undefined) {
      errors.push({ key, message: `不认识的配置项「${oneLine(key, 60)}」，只能改：${CONFIG_KEY_LIST}。` })
      continue
    }
    const coerced = coerceConfigValue(field, /** @type {any} */ (changes)[key])
    if (coerced.error !== undefined) errors.push({ key, message: coerced.error })
    else if (coerced.value !== undefined) cleaned[key] = coerced.value
  }
  if (errors.length > 0) return { ok: false, cleaned: {}, errors }
  return { ok: true, cleaned, errors: [] }
}

/** The current value of a curated field, typed for a form. */
function currentConfigValue(field, raw) {
  if (raw === undefined || raw === null) return null
  const text = String(raw).trim()
  if (text === '') return null
  if (field.kind === 'number') {
    const mb = parseSizeMb(text)
    return mb === undefined ? null : mb
  }
  if (field.kind === 'size') return text
  if (field.kind === 'enum') return text.toLowerCase()
  const lower = text.toLowerCase()
  if (lower === 'yes' || lower === 'true') return true
  if (lower === 'no' || lower === 'false') return false
  return null
}

/** One curated field plus its current value, shaped for the page and tools. */
function configFieldView(field, values) {
  return {
    key: field.key,
    label: field.label,
    kind: field.kind,
    ...(field.values === undefined ? {} : { values: [...field.values] }),
    ...(field.min === undefined ? {} : { min: field.min }),
    ...(field.max === undefined ? {} : { max: field.max }),
    ...(field.unit === undefined ? {} : { unit: field.unit }),
    current: currentConfigValue(field, values?.[field.key]),
    description: field.description,
  }
}

/**
 * Replace a file in one step so an interrupted write cannot leave a truncated
 * `config.ini` behind (the emulator would then refuse to boot).
 *
 * @param {string} target
 * @param {string} text
 */
async function replaceFile(target, text) {
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, text, 'utf8')
  try {
    await rename(temporary, target)
  } catch (error) {
    try {
      await unlink(temporary)
    } catch {
      /* ignore */
    }
    throw error
  }
}

/** Sleep without importing anything else, bounded and abortable. */
function pause(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(ms, 10_000))))
}

/**
 * Create the AVD manager.
 *
 * @param {{
 *   env: ReturnType<import('./env.js').createEnvironment>,
 *   settings: ReturnType<import('./settings.js').createSettings>,
 *   tasks?: unknown,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   isRunning?: (name: string) => Promise<boolean> | boolean,
 * }} options
 */
export function createAvdManager(options) {
  const { env, settings } = options
  const logger = options.logger ?? {}
  const isRunning = typeof options.isRunning === 'function' ? options.isRunning : async () => false

  /** @type {{ at: number, list: Array<{ id: string, name: string, oem: string, tag: string }> }} */
  let profileCache = { at: 0, list: [] }
  /** @type {Promise<Array<{ id: string, name: string, oem: string, tag: string }>> | undefined} */
  let profileInFlight

  /** Settings snapshot after the document has had a chance to load. */
  async function config() {
    try {
      await settings.ready?.()
    } catch {
      /* a broken document keeps the defaults; env.probe reports the rest */
    }
    return settings.get()
  }

  /** Latest environment report. */
  async function report() {
    return await env.probe()
  }

  /** Environment variables avdmanager needs when the SDK is only in settings. */
  function toolEnv(envReport) {
    /** @type {Record<string, string>} */
    const patch = {}
    const sdkDir = envReport?.sdk?.dir ?? ''
    if (sdkDir !== '') {
      patch.ANDROID_HOME = sdkDir
      patch.ANDROID_SDK_ROOT = sdkDir
    }
    const javaHome = envReport?.java?.home ?? ''
    if (javaHome !== '') patch.JAVA_HOME = javaHome
    return patch
  }

  /** Scan the disk (not the 15 s probe cache) for one AVD. */
  async function findAvd(name) {
    const needle = String(name ?? '').toLowerCase()
    const records = await scanAvdFiles()
    return records.find(record => record.name.toLowerCase() === needle)
  }

  /** Ask the emulator module whether this AVD has a live emulator.
   *
   * Destructive callers use this as the only guard, so an unreadable state is
   * treated as "running" (fail closed) instead of allowing a delete. */
  async function running(name) {
    try {
      return (await isRunning(name)) === true
    } catch (error) {
      logger.warn?.(`android-forge: isRunning failed for ${name}: ${String(error)}`)
      return true
    }
  }

  /**
   * List hardware profiles, cached for ten minutes.
   * @param {{ refresh?: boolean }} [profileOptions]
   */
  async function deviceProfiles(profileOptions = {}) {
    if (profileOptions.refresh !== true && profileCache.list.length > 0 && Date.now() - profileCache.at < DEVICE_PROFILES_TTL_MS) {
      return profileCache.list
    }
    if (profileInFlight !== undefined) return await profileInFlight
    profileInFlight = (async () => {
      try {
        const envReport = await report()
        const avdmanager = envReport?.tools?.avdmanager ?? ''
        if (avdmanager === '') return profileCache.list
        const result = await runProcess(avdmanager, ['list', 'device'], {
          timeoutMs: PROFILE_TIMEOUT_MS,
          maxOutputChars: 400_000,
          env: toolEnv(envReport),
          mustSucceed: false,
        })
        const list = parseDeviceList(result.stdout)
        if (list.length > 0) {
          profileCache = { at: Date.now(), list }
          return list
        }
        logger.warn?.(`android-forge: avdmanager list device returned no profiles (exit ${result.code ?? '?'}): ${oneLineOrEmpty(result.stderr || result.stdout)}`)
        return profileCache.list
      } catch (error) {
        logger.warn?.(`android-forge: avdmanager list device failed: ${String(error)}`)
        return profileCache.list
      } finally {
        profileInFlight = undefined
      }
    })()
    return await profileInFlight
  }

  /** Turn a failed `avdmanager create` into a sentence with the next step. */
  function explainCreateFailure(result) {
    const text = `${result.stdout}\n${result.stderr}`.trim()
    if (result.timedOut) return `创建 AVD 超时（${CREATE_TIMEOUT_MS / 1000} 秒）：avdmanager 没有返回。请检查 JDK 是否可用，然后重试。`
    if (/license[\s\S]*not accepted|not accepted[\s\S]*license|licenses?/i.test(text)) {
      return `avdmanager 拒绝了创建：还有 Android SDK 许可没有接受。运行 sdkmanager --licenses 接受许可后重试。原始输出：${oneLine(text, 300)}`
    }
    if (/already exists/i.test(text)) {
      return `同名 AVD 已经存在。要覆盖请传 force=true。原始输出：${oneLine(text, 300)}`
    }
    if (/package path is not valid|not a valid|unknown package/i.test(text)) {
      return `avdmanager 不认识这个系统镜像：${oneLine(text, 300)}`
    }
    const detail = oneLineOrEmpty(text) || `退出码 ${result.code ?? result.signal ?? '未知'}`
    return `创建 AVD 失败：${detail}`
  }

  /** Remove a file or folder with a bounded retry for Windows file locks. */
  async function removeWithRetry(target) {
    let lastError
    for (let attempt = 0; attempt < DELETE_ATTEMPTS; attempt += 1) {
      try {
        await rm(target, { recursive: true, force: true })
        return undefined
      } catch (error) {
        lastError = error
        const code = String(/** @type {any} */ (error)?.code ?? '')
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') break
        await pause(DELETE_RETRY_MS)
      }
    }
    return lastError
  }

  return {
    /**
     * Every AVD the environment knows about.
     * @returns {Promise<Array<any>>}
     */
    async list() {
      const envReport = await report()
      return Array.isArray(envReport?.avds) ? envReport.avds : []
    },

    /**
     * Installed system images an AVD can be created from.
     * @returns {Promise<Array<any>>}
     */
    async images() {
      const envReport = await report()
      return Array.isArray(envReport?.sdk?.systemImages) ? envReport.sdk.systemImages : []
    },

    deviceProfiles,

    /**
     * Create one AVD from an installed system image.
     *
     * @param {{
     *   name: string,
     *   image?: string,
     *   device?: string,
     *   abi?: string,
     *   ramMb?: number,
     *   cores?: number,
     *   force?: boolean,
     *   sdCardMb?: number,
     *   startAfterCreate?: boolean,
     * }} input
     * @returns {Promise<{ ok: boolean, name: string, path?: string, iniPath?: string, image?: string, startAfterCreate?: boolean, message: string }>}
     */
    async create(input = {}) {
      const validated = validateAvdName(input.name)
      if (!validated.ok) return { ok: false, name: validated.name, message: validated.message }
      const name = validated.name
      const settingsSnapshot = await config()
      const envReport = await report()
      const avdmanager = envReport?.tools?.avdmanager ?? ''
      if (avdmanager === '') {
        return {
          ok: false,
          name,
          message: '没有找到 avdmanager：Android 命令行工具（cmdline-tools）没装好。安装 cmdline-tools 后重试，或在「安卓工坊 → 设置」里指定 avdmanager 路径。',
        }
      }
      const chosen = resolveImageSpec(envReport?.sdk?.systemImages ?? [], input.image ?? '')
      if (!chosen.ok || chosen.image === undefined) return { ok: false, name, message: chosen.message }

      const existing = await findAvd(name)
      if (existing !== undefined && input.force !== true) {
        return { ok: false, name, message: `AVD「${name}」已经存在。要覆盖它请传 force=true（会重建配置，用户数据另算）。` }
      }
      if (await running(name)) {
        return { ok: false, name, message: `AVD「${name}」正在运行，先停止它再创建或覆盖。` }
      }

      const profiles = await deviceProfiles()
      const profile = resolveDeviceProfile(input.device, profiles)
      const args = ['create', 'avd', '-n', name, '-k', chosen.image.packageId]
      if (profile !== '') args.push('-d', profile)
      const sdCardMb = clampInt(input.sdCardMb, 0, 65_536, 0)
      if (sdCardMb > 0) args.push('-c', `${sdCardMb}M`)
      if (input.force === true) args.push('--force')

      logger.debug?.(`android-forge: avdmanager create ${name} from ${chosen.image.packageId}`)
      const result = await runProcess(avdmanager, args, {
        // The classic interactive prompt. Without this the CLI blocks on stdin
        // until the timeout and leaves no AVD behind.
        input: 'no\n',
        timeoutMs: CREATE_TIMEOUT_MS,
        maxOutputChars: OUTPUT_LIMIT,
        env: toolEnv(envReport),
        mustSucceed: false,
        errorMessage: 'avdmanager 创建 AVD 失败。',
      })
      if (!result.ok) return { ok: false, name, message: explainCreateFailure(result) }

      const record = await findAvd(name)
      if (record === undefined) {
        const avdHome = primaryAvdHome()
        return {
          ok: false,
          name,
          message: `avdmanager 报成功，但没有在 AVD 目录里找到「${name}」。检查 ${avdHome} 是否可写，以及 avdmanager 的输出：${oneLine(result.stdout || result.stderr, 300)}`,
        }
      }

      // RAM and core count are not command-line options of `create`; they only
      // exist in config.ini, so patch the generated file.
      const overrides = {}
      const ramMb = clampInt(input.ramMb, 0, 65_536, 0) || clampInt(settingsSnapshot?.emulator?.ramMb, 0, 65_536, 0)
      const cores = clampInt(input.cores, 0, 32, 0) || clampInt(settingsSnapshot?.emulator?.cores, 0, 32, 0)
      if (ramMb > 0) overrides['hw.ramSize'] = String(ramMb)
      if (cores > 0) overrides['hw.cpu.ncore'] = String(cores)
      let patchNote = ''
      if (Object.keys(overrides).length > 0) {
        const configPath = path.join(record.path, 'config.ini')
        try {
          const before = await readFile(configPath, 'utf8')
          await writeFile(configPath, applyConfigOverrides(before, overrides), 'utf8')
          patchNote = `（${ramMb > 0 ? `内存 ${ramMb}MB` : ''}${ramMb > 0 && cores > 0 ? '，' : ''}${cores > 0 ? `${cores} 核` : ''}）`
        } catch (error) {
          logger.warn?.(`android-forge: cannot patch config.ini for ${name}: ${String(error)}`)
          patchNote = '（config.ini 写入失败，内存/核心数没有生效）'
        }
      }

      env.invalidate()
      const finalRecord = (await findAvd(name)) ?? record
      const startAfterCreate = input.startAfterCreate === true
        || (input.startAfterCreate === undefined && settingsSnapshot?.emulator?.startAfterCreate === true)
      return {
        ok: true,
        name,
        path: finalRecord.path,
        iniPath: finalRecord.iniPath,
        image: chosen.image.packageId,
        apiLevel: finalRecord.apiLevel,
        startAfterCreate,
        message: `已创建 AVD「${name}」${patchNote}：${finalRecord.path}`,
      }
    },

    /**
     * Delete an AVD, refusing while its emulator runs.
     *
     * @param {{ name: string, backup?: boolean }} input
     * @returns {Promise<{ ok: boolean, message: string, backupPath?: string }>}
     */
    async delete(input = {}) {
      const validated = validateAvdName(input.name)
      if (!validated.ok) return { ok: false, message: validated.message }
      const name = validated.name
      const record = await findAvd(name)
      if (record === undefined) return { ok: false, message: `没有找到名为「${name}」的 AVD。` }
      if (await running(name)) return { ok: false, message: `AVD「${name}」正在运行，先停止它再删除。` }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      if (input.backup === true) {
        const dirTarget = `${record.path}.deleted-${stamp}`
        const iniTarget = `${record.iniPath}.deleted-${stamp}`
        try {
          if (existsSync(record.path)) await rename(record.path, dirTarget)
          if (existsSync(record.iniPath)) await rename(record.iniPath, iniTarget)
        } catch (error) {
          return { ok: false, message: `备份 AVD 失败：${oneLine(/** @type {any} */ (error)?.message ?? error, 300)}` }
        }
        env.invalidate()
        return { ok: true, backupPath: dirTarget, message: `已删除 AVD「${name}」，备份留在 ${dirTarget}。` }
      }

      const dirError = await removeWithRetry(record.path)
      if (dirError !== undefined) {
        return {
          ok: false,
          message: `删除 AVD「${name}」失败：${oneLine(/** @type {any} */ (dirError)?.message ?? dirError, 300)}。文件可能被模拟器或 Android Studio 占用，关掉它们再试。`,
        }
      }
      try {
        if (existsSync(record.iniPath)) await unlink(record.iniPath)
      } catch (error) {
        logger.warn?.(`android-forge: cannot remove ${record.iniPath}: ${String(error)}`)
      }
      env.invalidate()
      return { ok: true, message: `已删除 AVD「${name}」。` }
    },

    /**
     * Delete the user-data files of a stopped AVD (never the config).
     *
     * @param {{ name: string }} input
     * @returns {Promise<{ ok: boolean, removed: string[], message: string }>}
     */
    async wipe(input = {}) {
      const validated = validateAvdName(input.name)
      if (!validated.ok) return { ok: false, removed: [], message: validated.message }
      const name = validated.name
      const record = await findAvd(name)
      if (record === undefined) return { ok: false, removed: [], message: `没有找到名为「${name}」的 AVD。` }
      if (await running(name)) return { ok: false, removed: [], message: `AVD「${name}」正在运行，先停止它再清空数据。` }

      /** @type {string[]} */
      const removed = []
      /** @type {string[]} */
      const failed = []
      for (const entry of AVD_DATA_FILES) {
        const target = path.join(record.path, entry)
        if (!existsSync(target)) continue
        const error = await removeWithRetry(target)
        if (error === undefined) removed.push(entry)
        else failed.push(entry)
      }
      if (removed.length === 0 && failed.length === 0) {
        return { ok: true, removed, message: `AVD「${name}」没有需要清理的用户数据（可能本来就干净）。` }
      }
      if (failed.length > 0) {
        return {
          ok: false,
          removed,
          message: `AVD「${name}」的数据只清掉了一部分：${removed.length} 个成功，${failed.join('、')} 删除失败（可能被占用）。`,
        }
      }
      return { ok: true, removed, message: `已清空 AVD「${name}」的用户数据（${removed.length} 项），下次启动是全新系统。` }
    },

    /**
     * Read an AVD's `config.ini`: the whole key/value map plus the curated,
     * typed fields a form can render.
     *
     * @param {{ name: string }} input
     * @returns {Promise<{
     *   ok: boolean, name: string, path: string,
     *   values: Record<string, string>,
     *   editable: Array<{ key: string, label: string, kind: string, values?: string[], min?: number | string, max?: number | string, unit?: string, current: unknown, description: string }>,
     *   message: string,
     * }>}
     */
    async config(input = {}) {
      const validated = validateAvdName(input.name)
      if (!validated.ok) return { ok: false, name: validated.name, path: '', values: {}, editable: [], message: validated.message }
      const name = validated.name
      const record = await findAvd(name)
      if (record === undefined) {
        return { ok: false, name, path: '', values: {}, editable: [], message: `没有找到名为「${name}」的 AVD。` }
      }
      const configPath = path.join(record.path, 'config.ini')
      let text
      try {
        text = await readFile(configPath, 'utf8')
      } catch (error) {
        const code = String(/** @type {any} */ (error)?.code ?? '')
        return {
          ok: false,
          name,
          path: configPath,
          values: {},
          editable: [],
          message: code === 'ENOENT'
            ? `AVD「${name}」没有 config.ini（${configPath}）：这个 AVD 不完整，删掉重建再改配置。`
            : `读取 AVD「${name}」的 config.ini 失败：${oneLine(/** @type {any} */ (error)?.message ?? error, 200)}`,
        }
      }
      const values = parseIni(text)
      const editable = CONFIG_FIELDS.map(field => configFieldView(field, values))
      const known = editable.filter(field => field.current !== null).length
      return {
        ok: true,
        name,
        path: configPath,
        values,
        editable,
        message: `AVD「${name}」的 config.ini 有 ${Object.keys(values).length} 个键，其中 ${known}/${editable.length} 个常用项有明确值。`,
      }
    },

    /**
     * Change curated hardware fields of a stopped AVD.
     *
     * Every key is validated first and nothing is written when one of them is
     * wrong. The rewrite patches the existing file (comments and unknown keys
     * survive), replaces it atomically, and leaves a one-time `.bak` of the
     * original next to it.
     *
     * @param {{ name: string, changes: Record<string, unknown> }} input
     * @returns {Promise<{ ok: boolean, name: string, applied: Record<string, string>, errors?: Array<{ key: string, message: string }>, message: string }>}
     */
    async updateConfig(input = {}) {
      const validated = validateAvdName(input.name)
      if (!validated.ok) return { ok: false, name: validated.name, applied: {}, message: validated.message }
      const name = validated.name
      const record = await findAvd(name)
      if (record === undefined) return { ok: false, name, applied: {}, message: `没有找到名为「${name}」的 AVD。` }
      if (await running(name)) {
        return {
          ok: false,
          name,
          applied: {},
          message: `AVD「${name}」正在运行：先停止它（android_emulator action=stop）再改硬件配置，改完要重启才生效。`,
        }
      }
      const checked = validateConfigChanges(input.changes)
      if (checked.ok !== true) {
        return {
          ok: false,
          name,
          applied: {},
          errors: checked.errors,
          message: `配置没有改动：${checked.errors.map(entry => entry.message).join('；')}`,
        }
      }

      const configPath = path.join(record.path, 'config.ini')
      let before
      try {
        before = await readFile(configPath, 'utf8')
      } catch (error) {
        const code = String(/** @type {any} */ (error)?.code ?? '')
        return {
          ok: false,
          name,
          applied: {},
          message: code === 'ENOENT'
            ? `AVD「${name}」没有 config.ini（${configPath}）：这个 AVD 不完整，删掉重建再改配置。`
            : `读取 AVD「${name}」的 config.ini 失败：${oneLine(/** @type {any} */ (error)?.message ?? error, 200)}。`,
        }
      }

      // The backup is the state before the *first* edit: later edits must not
      // overwrite it, or the original is gone after the second change.
      const backupPath = `${configPath}.bak`
      let backup = backupPath
      if (!existsSync(backupPath)) {
        try {
          await writeFile(backupPath, before, 'utf8')
        } catch (error) {
          logger.warn?.(`android-forge: cannot back up ${configPath}: ${String(error)}`)
          backup = ''
        }
      }

      try {
        await replaceFile(configPath, applyConfigOverrides(before, checked.cleaned))
      } catch (error) {
        return {
          ok: false,
          name,
          applied: {},
          message: `写入 config.ini 失败：${oneLine(/** @type {any} */ (error)?.message ?? error, 200)}。`,
        }
      }

      // Re-read instead of trusting the write: a silent encoding or a locked
      // file would otherwise be reported as a successful change.
      /** @type {Record<string, string>} */
      let after = {}
      try {
        after = parseIni(await readFile(configPath, 'utf8'))
      } catch {
        after = {}
      }
      const mismatched = Object.entries(checked.cleaned).filter(([key, value]) => after[key] !== value)
      if (mismatched.length > 0) {
        return {
          ok: false,
          name,
          applied: {},
          message: `config.ini 写完复核失败：${mismatched.map(([key]) => key).join('、')} 没有生效，检查文件是否被占用。`,
        }
      }

      // The list the page shows is cached by the environment probe; a RAM or
      // camera change has to be visible without waiting for the TTL.
      env.invalidate()
      const keys = Object.keys(checked.cleaned)
      return {
        ok: true,
        name,
        applied: checked.cleaned,
        message: `已更新 AVD「${name}」的 ${keys.length} 项配置（${keys.join('、')}）。改完的硬件配置要重启模拟器才生效${backup === '' ? '' : `；原始文件备份在 ${backup}`}。`,
      }
    },

    /** Internal: stable short id for a name, used to name backup folders. */
    sduuid(seed) {
      const text = String(seed ?? '')
      let hash = 2166136261
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 16777619) >>> 0
      }
      return hash.toString(16).padStart(8, '0')
    },
  }
}




