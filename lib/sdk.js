/**
 * SDK package management: list, install, remove, license.
 *
 * Two tools can do this: Google's new `android sdk` CLI (no license prompts,
 * structured output) and the classic `sdkmanager` (older machines, prompts for
 * licenses on stdin). This module prefers the first, falls back to the second,
 * and always reports which one answered so the user can tell why an install
 * behaved differently from what they expected.
 *
 * Installations are tasks because a system image is a multi-gigabyte download.
 *
 * @module dsh-android-forge/lib/sdk
 */

import { clip, formatDuration, oneLine } from './util.js'
import { runProcess } from './process.js'

/** Package ids are `group;sub;sub` or `group:sub`; never a shell fragment. */
const PACKAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:[;:][A-Za-z0-9][A-Za-z0-9._-]*)*$/

/** A listing call may hit the network to refresh the repository index. */
const LIST_TIMEOUT_MS = 180_000

/** An install of a system image can take a long time on a slow line. */
const INSTALL_TIMEOUT_MS = 3_600_000

/** Parse `android sdk list` output. */
export function parseAndroidCliList(text) {
  /** @type {Array<{ id: string, version: string, latest: string, description: string, installed: boolean }>} */
  const rows = []
  let section = ''
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (/^Installed packages:?$/i.test(trimmed)) {
      section = 'installed'
      continue
    }
    if (/^Available packages:?$/i.test(trimmed)) {
      section = 'available'
      continue
    }
    if (/^\(no installed packages/i.test(trimmed) || /^\(no packages/i.test(trimmed)) continue
    if (/^[\-=]{3,}/.test(trimmed)) continue
    // `<path>  <version>  [->  <version>]  <description>`
    const match = /^(\S+)\s{2,}(\S+)(?:\s+->\s+(\S+))?\s{2,}(.*)$/.exec(trimmed)
    if (match !== null) {
      rows.push({
        id: match[1],
        version: match[2],
        latest: match[3] ?? '',
        description: match[4].trim(),
        installed: section === 'installed',
      })
      continue
    }
    const loose = /^(\S+)\s{2,}(\S+)\s*$/.exec(trimmed)
    if (loose !== null && /[;:]/.test(loose[1])) {
      rows.push({ id: loose[1], version: loose[2], latest: '', description: '', installed: section === 'installed' })
    }
  }
  return rows
}

/** Parse `sdkmanager --list` output (pipe-separated tables). */
export function parseSdkManagerList(text) {
  /** @type {Array<{ id: string, version: string, latest: string, description: string, installed: boolean }>} */
  const rows = []
  let section = ''
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (/^Installed packages:?$/i.test(trimmed)) {
      section = 'installed'
      continue
    }
    if (/^Available Packages:?$/i.test(trimmed)) {
      section = 'available'
      continue
    }
    if (/^Warning:/i.test(trimmed) || /^Loading/i.test(trimmed) || /^Fetch/i.test(trimmed)) continue
    if (!trimmed.includes('|')) continue
    const cells = trimmed.split('|').map(cell => cell.trim())
    if (cells.length < 2) continue
    if (/^-+$/.test(cells[0]) || /^Path$/i.test(cells[0])) continue
    const id = cells[0]
    if (!/[;:]/.test(id)) continue
    rows.push({
      id,
      version: cells[1] ?? '',
      latest: '',
      description: cells[2] ?? '',
      installed: section === 'installed',
    })
  }
  return rows
}

/**
 * @param {{
 *   env: any,
 *   settings: any,
 *   tasks: any,
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 * }} services
 */
export function createSdk(services) {
  const { env, settings, tasks } = services
  const logger = services.logger ?? {}

  /** Validate and normalise a package list. */
  function normalizePackages(input) {
    const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[\s,]+/) : []
    const packages = []
    for (const raw of list) {
      const value = String(raw ?? '').trim()
      if (value === '') continue
      if (!PACKAGE_PATTERN.test(value)) throw Object.assign(new Error(`包名不合法：${value}`), { code: 'sdk/package' })
      if (!packages.includes(value)) packages.push(value)
    }
    return packages
  }

  /** List installed and (optionally) available packages. */
  async function list(listOptions = {}) {
    const report = await env.probe({ refresh: listOptions.refresh === true })
    const pattern = typeof listOptions.pattern === 'string' ? listOptions.pattern.trim() : ''
    if (report.tools.androidCli !== '') {
      const args = ['sdk', 'list']
      if (listOptions.all === true) args.push('--all')
      if (listOptions.allVersions === true) args.push('--all-versions')
      if (pattern !== '') args.push(pattern)
      const result = await runProcess(report.tools.androidCli, args, {
        timeoutMs: LIST_TIMEOUT_MS,
        mustSucceed: false,
        maxOutputChars: 600_000,
      })
      const rows = parseAndroidCliList(result.stdout)
      if (rows.length > 0 || result.ok) {
        return {
          ok: result.ok,
          source: 'android-cli',
          installed: rows.filter(row => row.installed),
          available: rows.filter(row => !row.installed),
          message: result.ok ? '' : oneLine(result.stderr || result.stdout),
        }
      }
    }
    if (report.tools.sdkmanager !== '') {
      const args = ['--list']
      const result = await runProcess(report.tools.sdkmanager, args, {
        timeoutMs: LIST_TIMEOUT_MS,
        mustSucceed: false,
        maxOutputChars: 600_000,
        env: { JAVA_HOME: report.java.home || process.env.JAVA_HOME || '' },
      })
      const rows = parseSdkManagerList(result.stdout)
      return {
        ok: result.ok,
        source: 'sdkmanager',
        installed: rows.filter(row => row.installed),
        available: rows.filter(row => !row.installed),
        message: result.ok ? '' : oneLine(result.stderr || result.stdout),
      }
    }
    return {
      ok: false,
      source: 'none',
      installed: [],
      available: [],
      message: '找不到 sdkmanager 也找不到 android CLI，无法管理 SDK 包。',
    }
  }

  /** Install packages as a task, or wait for it. */
  async function install(installOptions) {
    const packages = normalizePackages(installOptions?.packages)
    if (packages.length === 0) return { ok: false, message: '需要给出要安装的包名，例如 system-images;android-35;google_apis;x86_64。' }
    const report = await env.probe()
    const cli = report.tools.androidCli
    const sdkmanager = report.tools.sdkmanager
    if (cli === '' && sdkmanager === '') return { ok: false, message: '找不到 sdkmanager 也找不到 android CLI，无法安装 SDK 包。' }
    const task = tasks.start({
      kind: 'sdk-install',
      title: `安装 ${packages.length} 个 SDK 包`,
      run: async control => {
        const results = []
        for (const pkg of packages) {
          control.log(`安装 ${pkg} …`)
          control.progress(Math.round((results.length / packages.length) * 100), pkg)
          if (cli !== '') {
            const result = await runProcess(cli, ['sdk', 'install', pkg], {
              timeoutMs: INSTALL_TIMEOUT_MS,
              mustSucceed: false,
              signal: control.signal,
              maxOutputChars: 800_000,
              onStdout: line => control.log(line),
              onStderr: line => control.log(line),
            })
            results.push({ package: pkg, ok: result.ok, exitCode: result.code, message: oneLine(result.stderr || result.stdout) })
            if (!result.ok) {
              control.log(`${pkg} 安装失败：${oneLine(result.stderr || result.stdout)}`)
            }
            continue
          }
          const result = await runProcess(sdkmanager, [pkg], {
            timeoutMs: INSTALL_TIMEOUT_MS,
            mustSucceed: false,
            signal: control.signal,
            maxOutputChars: 800_000,
            input: 'y\n'.repeat(40),
            env: { JAVA_HOME: report.java.home || process.env.JAVA_HOME || '' },
            onStdout: line => control.log(line),
            onStderr: line => control.log(line),
          })
          const ok = result.ok || /already installed|is up to date/i.test(`${result.stdout}\n${result.stderr}`)
          results.push({ package: pkg, ok, exitCode: result.code, message: oneLine(result.stderr || result.stdout) })
        }
        control.progress(100, '完成')
        env.invalidate()
        const failed = results.filter(entry => entry.ok !== true)
        if (failed.length > 0) {
          throw new Error(`${failed.length} 个包安装失败：${failed.map(entry => `${entry.package}（${entry.message}）`).join('；')}`)
        }
        return { packages, results, sdkDir: report.sdk.dir }
      },
    })
    if (installOptions?.wait === true) {
      const done = await tasks.wait(task.id, { timeoutMs: Number.isFinite(installOptions.timeoutMs) ? installOptions.timeoutMs : INSTALL_TIMEOUT_MS + 30_000, signal: installOptions.signal })
      if (done === undefined) return { ok: false, message: '任务不存在。' }
      if (done.timedOut === true) {
        return { ok: true, pending: true, taskId: task.id, message: `安装还在进行（${formatDuration(done.durationMs)}），用 android_task 继续等。` }
      }
      if (done.status !== 'succeeded') return { ok: false, taskId: task.id, message: done.error || '安装失败。' }
      return { ok: true, taskId: task.id, message: `已安装 ${packages.length} 个包。`, packages: done.result?.packages ?? packages }
    }
    return { ok: true, pending: true, taskId: task.id, message: `正在安装 ${packages.join(', ')}（任务 ${task.id}），用 android_task action=wait 等它完成。` }
  }

  /** Remove packages as a task. */
  async function remove(removeOptions) {
    const packages = normalizePackages(removeOptions?.packages)
    if (packages.length === 0) return { ok: false, message: '需要给出要删除的包名。' }
    const report = await env.probe()
    const cli = report.tools.androidCli
    const sdkmanager = report.tools.sdkmanager
    if (cli === '' && sdkmanager === '') return { ok: false, message: '找不到 sdkmanager 也找不到 android CLI。' }
    const results = []
    for (const pkg of packages) {
      const result = cli !== ''
        ? await runProcess(cli, ['sdk', 'remove', pkg], { timeoutMs: 300_000, mustSucceed: false, maxOutputChars: 200_000 })
        : await runProcess(sdkmanager, ['--uninstall', pkg], {
            timeoutMs: 300_000,
            mustSucceed: false,
            maxOutputChars: 200_000,
            input: 'y\n'.repeat(20),
            env: { JAVA_HOME: report.java.home || process.env.JAVA_HOME || '' },
          })
      results.push({ package: pkg, ok: result.ok, message: oneLine(result.stderr || result.stdout) })
    }
    env.invalidate()
    const failed = results.filter(entry => entry.ok !== true)
    return {
      ok: failed.length === 0,
      message: failed.length === 0
        ? `已删除 ${packages.length} 个包。`
        : `有 ${failed.length} 个包删除失败：${failed.map(entry => `${entry.package}（${entry.message}）`).join('；')}`,
      results,
    }
  }

  /** Accept every pending SDK license (needed once before the first install on some setups). */
  async function licenses(licenseOptions = {}) {
    const report = await env.probe()
    const sdkmanager = report.tools.sdkmanager
    if (sdkmanager === '') {
      return { ok: false, message: '找不到 sdkmanager；android CLI 的安装通常不需要单独接受许可。' }
    }
    const result = await runProcess(sdkmanager, ['--licenses'], {
      timeoutMs: 300_000,
      mustSucceed: false,
      maxOutputChars: 200_000,
      input: `${'y\n'.repeat(60)}`,
      env: { JAVA_HOME: report.java.home || process.env.JAVA_HOME || '' },
      signal: licenseOptions.signal,
    })
    env.invalidate()
    const text = `${result.stdout}\n${result.stderr}`
    return {
      ok: result.ok || /All SDK package licenses accepted/i.test(text),
      message: result.ok ? '已接受全部 SDK 许可。' : clip(oneLine(text), 400),
    }
  }

  /** Update one or all installed packages. */
  async function update(updateOptions) {
    const report = await env.probe()
    const cli = report.tools.androidCli
    const packages = Array.isArray(updateOptions?.packages) ? normalizePackages(updateOptions.packages) : []
    if (cli === '') return { ok: false, message: 'android CLI 不可用；请用 sdkmanager 手动更新，或安装 cmdline-tools 后重试。' }
    const task = tasks.start({
      kind: 'sdk-update',
      title: packages.length === 0 ? '更新所有 SDK 包' : `更新 ${packages.length} 个 SDK 包`,
      run: async control => {
        const args = packages.length === 0 ? ['sdk', 'update'] : ['sdk', 'update', ...packages]
        const result = await runProcess(cli, args, {
          timeoutMs: INSTALL_TIMEOUT_MS,
          mustSucceed: false,
          signal: control.signal,
          maxOutputChars: 600_000,
          onStdout: line => control.log(line),
          onStderr: line => control.log(line),
        })
        env.invalidate()
        if (!result.ok) throw new Error(oneLine(result.stderr || result.stdout) || '更新失败。')
        return { ok: result.ok }
      },
    })
    if (updateOptions?.wait === true) {
      const done = await tasks.wait(task.id, { timeoutMs: INSTALL_TIMEOUT_MS })
      return done?.status === 'succeeded'
        ? { ok: true, taskId: task.id, message: '更新完成。' }
        : { ok: false, taskId: task.id, message: done?.error ?? '更新失败。' }
    }
    return { ok: true, pending: true, taskId: task.id, message: '正在更新 SDK 包，用 android_task 查看进度。' }
  }

  logger.debug?.(`android-forge: sdk manager ready (settings at ${settings.filePath})`)
  return { list, install, remove, licenses, update, normalizePackages }
}
