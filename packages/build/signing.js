/**
 * Release signing for the workshop.
 *
 * Two things live here: creating a keystore the user owns, and resolving the
 * signing material that quick/Gradle builds should use. Passwords may be stored
 * in the plugin settings file (convenient, local-only) or named by environment
 * variable (kept out of the file); the env form always wins.
 *
 * @module dsh-android-forge/lib/build/signing
 */

import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { JAVA_ENV, runProcess } from 'dsh-android-forge/lib/process.js'
import { oneLine } from 'dsh-android-forge/lib/util.js'

/** Alias used when the user does not name one. */
export const DEFAULT_ALIAS = 'androidforge'

/** A keystore must be long-lived; Android's own guidance is 25+ years. */
const DEFAULT_VALIDITY_DAYS = 10_000

/**
 * Read a password from the configured environment variable, else the stored
 * value. Never logs or returns the variable name's value in diagnostics.
 * @param {string} stored
 * @param {string} envName
 */
export function resolvePassword(stored, envName) {
  const name = typeof envName === 'string' ? envName.trim() : ''
  if (name !== '' && typeof process.env[name] === 'string' && process.env[name] !== '') {
    return { value: String(process.env[name]), source: `env:${name}` }
  }
  if (typeof stored === 'string' && stored !== '') return { value: stored, source: 'settings' }
  return { value: '', source: 'none' }
}

/** Mask a password for display. */
export function maskPassword(value) {
  if (typeof value !== 'string' || value === '') return ''
  return value.length <= 2 ? '••' : `${'•'.repeat(Math.min(8, value.length))}`
}

/**
 * @param {{
 *   env: any,
 *   settings: any,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} services
 */
export function createSigning(services) {
  const { env, settings } = services
  const logger = services.logger ?? {}

  /** Resolve keytool and a JDK home from the environment report. */
  async function toolchain() {
    const report = await env.probe()
    const keytool = report?.java?.keytool ?? ''
    const javaHome = report?.java?.home ?? ''
    return { keytool, javaHome, javaVersion: report?.java?.version ?? '' }
  }

  /** Signing material currently configured, with secrets masked. */
  async function current() {
    const config = settings.get().signing
    const store = resolvePassword(config.storePassword, config.storePasswordEnv)
    const key = resolvePassword(config.keyPassword, config.keyPasswordEnv)
    const keystore = config.keystore
    const exists = keystore !== '' && existsSync(keystore)
    const { keytool } = await toolchain()
    return {
      ok: true,
      keystore,
      keystoreExists: exists,
      alias: config.alias || DEFAULT_ALIAS,
      storePasswordSource: store.source,
      keyPasswordSource: key.source,
      storePasswordMasked: maskPassword(store.value),
      keyPasswordMasked: maskPassword(key.value),
      keytool,
      ready: exists && store.value !== '' && key.value !== '',
      message: exists
        ? (store.value !== '' ? '签名已配置。' : 'keystore 存在，但还没有 store 密码（可用环境变量）。')
        : (keystore === '' ? '还没有配置 release keystore；quick 的 release 构建会用它签名。' : `keystore 不存在：${keystore}`),
    }
  }

  /**
   * Create a release keystore with keytool.
   * @param {{ path?: string, alias?: string, password?: string, keyPassword?: string, dname?: string, validityDays?: number, keySize?: number }} input
   */
  async function generate(input = {}) {
    const config = settings.get().signing
    const store = resolvePassword(input.password ?? config.storePassword, config.storePasswordEnv)
    const key = resolvePassword(input.keyPassword ?? config.keyPassword, config.keyPasswordEnv)
    if (store.value === '') {
      return { ok: false, message: '需要先确定 store 密码：可以在参数里给 password，或设置环境变量后在设置里填变量名。' }
    }
    const keyPassword = key.value === '' ? store.value : key.value
    const target = path.resolve(String(input.path ?? config.keystore ?? path.join(settings.filePath, '..', 'release.keystore')))
    if (!target.toLowerCase().endsWith('.keystore') && !target.toLowerCase().endsWith('.jks')) {
      return { ok: false, message: `keystore 路径要以 .keystore 或 .jks 结尾：${target}` }
    }
    if (existsSync(target)) {
      return { ok: false, message: `已经存在同名 keystore：${target}。换一个路径，或先删掉它（删掉后已签名的应用将无法升级）。` }
    }
    const alias = String(input.alias ?? config.alias ?? DEFAULT_ALIAS).trim() || DEFAULT_ALIAS
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(alias)) return { ok: false, message: `alias 只能用字母数字和 . _ -：${alias}` }
    const dname = String(input.dname ?? 'CN=Android Forge,O=Android,C=US')
    const validity = Number.isFinite(input.validityDays) ? Math.min(36_500, Math.max(365, Math.trunc(input.validityDays))) : DEFAULT_VALIDITY_DAYS
    const keySize = Number.isFinite(input.keySize) ? Math.min(4096, Math.max(2048, Math.trunc(input.keySize))) : 2048
    const { keytool, javaHome } = await toolchain()
    if (keytool === '') return { ok: false, message: '没有找到 keytool（需要 JDK）。先用 android_toolchain 装一个 JDK。' }
    await mkdir(path.dirname(target), { recursive: true })
    const result = await runProcess(keytool, [
      '-genkeypair',
      '-keystore', target,
      '-storepass', store.value,
      '-keypass', keyPassword,
      '-alias', alias,
      '-keyalg', 'RSA',
      '-keysize', String(keySize),
      '-validity', String(validity),
      '-dname', dname,
      '-storetype', 'PKCS12',
    ], {
      env: javaHome === '' ? JAVA_ENV : { ...JAVA_ENV, JAVA_HOME: javaHome },
      timeoutMs: 120_000,
      mustSucceed: false,
      maxOutputChars: 20_000,
    })
    if (!result.ok || !existsSync(target)) {
      const reason = oneLine(`${result.stderr}\n${result.stdout}`) || `退出码 ${result.code ?? '未知'}`
      return { ok: false, message: `keytool 生成 keystore 失败：${reason}` }
    }
    logger.debug?.(`android-forge: created release keystore ${target} (alias ${alias})`)
    return {
      ok: true,
      path: target,
      alias,
      validityDays: validity,
      keySize,
      message: `已生成 keystore：${target}（alias ${alias}，${validity} 天有效）。把它填进「设置 → 安卓工坊 → 发布签名」，密码建议用环境变量。`,
    }
  }

  /** Inspect an existing keystore (aliases + validity), for verification. */
  async function describe(input = {}) {
    const config = settings.get().signing
    const target = path.resolve(String(input.keystore ?? config.keystore ?? ''))
    if (target === '') return { ok: false, message: '没有配置 keystore。' }
    if (!existsSync(target)) return { ok: false, message: `keystore 不存在：${target}` }
    const store = resolvePassword(input.password ?? config.storePassword, config.storePasswordEnv)
    if (store.value === '') return { ok: false, message: '需要 store 密码才能读取 keystore。' }
    const { keytool, javaHome } = await toolchain()
    if (keytool === '') return { ok: false, message: '没有找到 keytool（需要 JDK）。' }
    const result = await runProcess(keytool, ['-list', '-v', '-keystore', target, '-storepass', store.value], {
      env: javaHome === '' ? JAVA_ENV : { ...JAVA_ENV, JAVA_HOME: javaHome },
      timeoutMs: 60_000,
      mustSucceed: false,
      maxOutputChars: 60_000,
    })
    if (!result.ok) return { ok: false, message: `读取 keystore 失败：${oneLine(result.stderr || result.stdout)}` }
    const aliases = [...result.stdout.matchAll(/Alias name:\s*(.+)/g)].map(match => match[1].trim())
    const entryTypes = [...result.stdout.matchAll(/Entry type:\s*(.+)/g)].map(match => match[1].trim())
    return { ok: true, path: target, aliases, entryTypes, message: aliases.length === 0 ? 'keystore 里没有条目。' : `keystore 有效，包含 ${aliases.length} 个条目。` }
  }

  /** Resolve the signing material a build should use (or undefined). */
  function material() {
    const config = settings.get().signing
    const store = resolvePassword(config.storePassword, config.storePasswordEnv)
    const key = resolvePassword(config.keyPassword, config.keyPasswordEnv)
    if (config.keystore === '' || !existsSync(config.keystore)) return undefined
    return {
      keystore: config.keystore,
      alias: config.alias || DEFAULT_ALIAS,
      storePassword: store.value,
      keyPassword: key.value === '' ? store.value : key.value,
      storePasswordSource: store.source,
    }
  }

  return { current, generate, describe, material, resolvePassword }
}


