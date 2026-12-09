/**
 * App Studio backend: project registry, candidate builds, scene files and
 * comments. The visual workbench is a separate client layer; this module is
 * host-only and works with any adb device (including the WSL2 component).
 *
 * @module dsh-android-forge-appstudio/appstudio
 */

import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { oneLine, sleep } from 'dsh-android-forge/lib/util.js'

const SCENE_FILE = 'files/appstudio-scene.json'
const RESUME_FILE = 'files/appstudio-resume.json'
const MAX_SCENE_BYTES = 256 * 1024
const CANDIDATE_DIR = 'candidates'

export function defaultAppStudioConfigPath(env = process.env) {
  const explicit = String(env.DSH_ANDROID_FORGE_APPSTUDIO_CONFIG ?? '').trim()
  if (explicit !== '') return path.resolve(explicit)
  return path.join(homedir(), '.dsh', 'android-forge', 'appstudio.json')
}

export function normalizeState(raw = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const projects = Array.isArray(source.projects)
    ? source.projects.filter(project => project !== null && typeof project === 'object' && typeof project.id === 'string' && typeof project.dir === 'string')
      .map(project => ({
        id: project.id,
        name: typeof project.name === 'string' ? project.name : path.basename(project.dir),
        dir: project.dir,
        framework: typeof project.framework === 'string' ? project.framework : 'native',
        packageName: typeof project.packageName === 'string' ? project.packageName : '',
        createdAt: Number.isFinite(project.createdAt) ? project.createdAt : Date.now(),
        lastRunAt: Number.isFinite(project.lastRunAt) ? project.lastRunAt : 0,
      }))
    : []
  const comments = source.comments !== null && typeof source.comments === 'object' && !Array.isArray(source.comments)
    ? Object.fromEntries(Object.entries(source.comments).map(([key, list]) => [key, Array.isArray(list) ? list.filter(item => item !== null && typeof item === 'object') : []]))
    : {}
  const candidates = Array.isArray(source.candidates)
    ? source.candidates.filter(item => item !== null && typeof item === 'object'
      && typeof item.id === 'string' && typeof item.projectId === 'string' && typeof item.dir === 'string')
      .map(item => ({
        id: item.id,
        projectId: item.projectId,
        dir: item.dir,
        sourceDir: typeof item.sourceDir === 'string' ? item.sourceDir : '',
        sourceBaseline: typeof item.sourceBaseline === 'string' ? item.sourceBaseline : '',
        apk: typeof item.apk === 'string' ? item.apk : '',
        packageName: typeof item.packageName === 'string' ? item.packageName : '',
        status: typeof item.status === 'string' ? item.status : 'built',
        createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
        validatedAt: Number.isFinite(item.validatedAt) ? item.validatedAt : 0,
        promotedAt: Number.isFinite(item.promotedAt) ? item.promotedAt : 0,
      }))
    : []
  return { projects, comments, candidates, lastProjectId: typeof source.lastProjectId === 'string' ? source.lastProjectId : '' }
}

export async function loadState(filePath, logger) {
  try {
    return normalizeState(JSON.parse(await readFile(filePath, 'utf8')))
  } catch (error) {
    if (error?.code !== 'ENOENT') logger?.warn?.(`android-forge-appstudio: cannot read ${filePath}: ${String(error?.message ?? error)}`)
    return normalizeState()
  }
}

export async function saveState(filePath, state) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(normalizeState(state), null, 2)}\n`, 'utf8')
  await rename(temporary, filePath)
}

/** Detect the application id from a Gradle module. */
export async function detectApplicationId(projectDir) {
  const candidates = [
    path.join(projectDir, 'app', 'build.gradle.kts'),
    path.join(projectDir, 'app', 'build.gradle'),
    path.join(projectDir, 'build.gradle.kts'),
    path.join(projectDir, 'build.gradle'),
  ]
  for (const file of candidates) {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const match = /applicationId\s*=?\s*["']([A-Za-z0-9_.]+)["']/.exec(text)
      ?? /namespace\s*=?\s*["']([A-Za-z0-9_.]+)["']/.exec(text)
    if (match !== null) return match[1]
  }
  return ''
}

/** Detect the framework from the project's marker files. */
export async function detectFramework(projectDir) {
  try {
    await stat(path.join(projectDir, 'pubspec.yaml'))
    return 'flutter'
  } catch { /* not flutter */ }
  try {
    const packageJson = JSON.parse(await readFile(path.join(projectDir, 'package.json'), 'utf8'))
    if (packageJson.dependencies?.['react-native'] !== undefined || packageJson.devDependencies?.['react-native'] !== undefined) return 'react-native'
  } catch { /* not RN */ }
  return 'native'
}

/** Read and validate the debug scene document from a device. */
export function parseScene(text, source = '') {
  const raw = String(text ?? '').trim()
  if (raw === '') return { ok: false, message: `场景文件为空（${source}）。应用没有实现 debug scene bridge，或还没有发布 checkpoint。` }
  if (Buffer.byteLength(raw, 'utf8') > MAX_SCENE_BYTES) return { ok: false, message: `场景文件超过 ${MAX_SCENE_BYTES} 字节。` }
  let value
  try {
    value = JSON.parse(raw)
  } catch (error) {
    return { ok: false, message: `场景文件不是合法 JSON：${oneLine(error?.message ?? error, 200)}` }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: '场景文件必须是 JSON 对象。' }
  }
  return { ok: true, scene: value, bytes: Buffer.byteLength(raw, 'utf8') }
}

/** A copy excludes build/cache directories so a candidate stays portable. */
export function shouldCopy(source) {
  const name = path.basename(source)
  return !['.git', '.gradle', 'build', 'node_modules', '.idea', '.cxx'].includes(name)
}

/** Hash the source tree so a candidate cannot be promoted over outside edits. */
export async function hashTree(root) {
  const hash = createHash('sha256')
  async function walk(directory, relative) {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (!shouldCopy(entry.name)) continue
      const absolute = path.join(directory, entry.name)
      const next = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        hash.update(`d:${next}\n`)
        await walk(absolute, next)
      } else if (entry.isFile()) {
        try {
          const bytes = await readFile(absolute)
          hash.update(`f:${next}:${bytes.length}:`)
          hash.update(bytes)
          hash.update('\n')
        } catch {
          hash.update(`f:${next}:unreadable\n`)
        }
      }
    }
  }
  await walk(root, '')
  return hash.digest('hex')
}

export function createAppStudio(options = {}) {
  const logger = options.logger ?? console
  const host = options.host
  const configPath = options.configPath ?? defaultAppStudioConfigPath()
  let state
  let loaded
  let disposed = false

  async function ensureState() {
    if (loaded) return state
    state = await loadState(configPath, logger)
    loaded = true
    return state
  }

  async function persist() {
    await saveState(configPath, state)
  }

  function findProject(value) {
    const wanted = String(value ?? '').trim()
    if (wanted === '') return undefined
    return state.projects.find(project => project.id === wanted || project.name === wanted || project.dir === wanted)
  }

  async function addProject(dir, name, packageName) {
    await ensureState()
    const resolved = path.resolve(String(dir ?? ''))
    let info
    try {
      info = await stat(resolved)
    } catch {
      return { ok: false, message: `项目目录不存在：${resolved}` }
    }
    if (!info.isDirectory()) return { ok: false, message: `不是目录：${resolved}` }
    try {
      const entries = await readdir(resolved)
      if (!entries.includes('settings.gradle') && !entries.includes('settings.gradle.kts')) {
        return { ok: false, message: `不是 Android Gradle 工程：${resolved} 缺少 settings.gradle(.kts)。` }
      }
    } catch (error) {
      return { ok: false, message: `读取项目失败：${oneLine(error?.message ?? error, 300)}` }
    }
    const projectName = String(name ?? '').trim() || path.basename(resolved)
    const existing = state.projects.find(project => project.dir === resolved)
    if (existing !== undefined) return { ok: true, project: existing, message: `项目已存在：${existing.name}` }
    const id = `${projectName.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || 'project'}-${Date.now().toString(36)}`
    const project = {
      id,
      name: projectName,
      dir: resolved,
      framework: await detectFramework(resolved),
      packageName: String(packageName ?? '').trim() || await detectApplicationId(resolved),
      createdAt: Date.now(),
      lastRunAt: 0,
    }
    state.projects.push(project)
    state.lastProjectId = id
    await persist()
    return { ok: true, project, message: `已添加 ${project.name}（${project.framework}${project.packageName === '' ? '' : `，${project.packageName}`}）。` }
  }

  async function removeProject(id) {
    await ensureState()
    const project = findProject(id)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    state.projects = state.projects.filter(item => item.id !== project.id)
    delete state.comments[project.id]
    if (state.lastProjectId === project.id) state.lastProjectId = state.projects[0]?.id ?? ''
    await persist()
    return { ok: true, message: `已移除 ${project.name}（不会删除源目录）。` }
  }

  async function listProjects() {
    await ensureState()
    return state.projects
  }

  async function buildProject(value, runOptions = {}) {
    await ensureState()
    const project = findProject(value)
    if (project === undefined) return { ok: false, message: '没有这个项目；先用 appstudio_project action=add。' }
    const build = options.getBuildService?.()
    if (build?.gradle === undefined) return { ok: false, message: '构建组件未安装：先安装 dsh-android-forge-build。' }
    const serial = String(runOptions.serial ?? '').trim()
    if (serial === '') return { ok: false, message: '需要目标设备 serial。' }
    let buildDir = project.dir
    let candidateDir = ''
    let sourceBaseline = ''
    if (runOptions.candidate === true) {
      sourceBaseline = await hashTree(project.dir)
      candidateDir = path.join(homedir(), '.dsh', 'android-forge', 'appstudio', CANDIDATE_DIR, `${project.id}-${Date.now().toString(36)}`)
      try {
        await mkdir(path.dirname(candidateDir), { recursive: true })
        await cp(project.dir, candidateDir, { recursive: true, filter: source => shouldCopy(source) })
      } catch (error) {
        return { ok: false, message: `创建 candidate 失败：${oneLine(error?.message ?? error, 300)}` }
      }
      buildDir = candidateDir
    }
    const built = await build.gradle.build({
      projectDir: buildDir,
      tasks: ['assembleDebug'],
      mode: 'debug',
      wait: true,
      signal: runOptions.signal,
      timeoutMs: Number.isFinite(runOptions.timeoutMs) ? runOptions.timeoutMs : 600_000,
    })
    if (built.ok !== true) {
      return { ok: false, message: built.message ?? '构建失败。', output: built.output ?? '', candidateDir, project }
    }
    const apks = Array.isArray(built.apkPaths) ? built.apkPaths : []
    const apk = apks.find(item => !/-androidTest\.apk$/i.test(item)) ?? apks[0] ?? ''
    if (apk === '') return { ok: false, message: '构建成功但没有找到 APK。', output: built.output ?? '', candidateDir, project }
    const installed = await host.adb.installApk(apk, { serial, reinstall: true, signal: runOptions.signal })
    if (installed.ok !== true) {
      return { ok: false, message: `安装失败：${installed.message ?? '未知错误'}`, apk, candidateDir, project, build: built }
    }
    let launch = { ok: false, message: '没有应用包名，未启动。' }
    if (project.packageName !== '') {
      launch = await host.adb.startApp(serial, project.packageName, { signal: runOptions.signal })
    }
    project.lastRunAt = Date.now()
    let candidate
    if (candidateDir !== '') {
      candidate = {
        id: path.basename(candidateDir),
        projectId: project.id,
        dir: candidateDir,
        sourceDir: project.dir,
        sourceBaseline,
        apk,
        packageName: project.packageName,
        status: 'built',
        createdAt: Date.now(),
        validatedAt: 0,
        promotedAt: 0,
      }
      state.candidates.push(candidate)
    }
    await persist()
    return {
      ok: launch.ok === true,
      project,
      candidate,
      candidateDir,
      apk,
      build: built,
      install: installed,
      launch,
      message: launch.ok === true
        ? `已构建并启动 ${project.name}${candidateDir === '' ? '' : `（candidate ${candidateDir}）`}。`
        : `构建和安装成功，但启动失败：${launch.message ?? '没有包名或 launcher 解析失败'}`,
    }
  }

  function findCandidate(value) {
    const wanted = String(value ?? '').trim()
    return state.candidates.find(candidate => candidate.id === wanted)
  }

  async function listCandidates(projectValue) {
    await ensureState()
    const project = findProject(projectValue)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    return { ok: true, project, candidates: state.candidates.filter(candidate => candidate.projectId === project.id) }
  }

  async function validateCandidate(candidateValue, serial, signal) {
    await ensureState()
    const candidate = findCandidate(candidateValue)
    if (candidate === undefined) return { ok: false, message: '没有这个 candidate。' }
    if (candidate.apk === '') return { ok: false, message: 'candidate 没有 APK。' }
    const installed = await host.adb.installApk(candidate.apk, { serial, reinstall: true, signal })
    let launched = { ok: false, message: '没有包名，未启动。' }
    if (installed.ok === true && candidate.packageName !== '') {
      launched = await host.adb.startApp(serial, candidate.packageName, { signal })
    }
    candidate.status = installed.ok === true && launched.ok === true ? 'validated' : 'failed'
    candidate.validatedAt = Date.now()
    await persist()
    return { ok: candidate.status === 'validated', candidate, install: installed, launch: launched, message: candidate.status === 'validated' ? 'candidate 已安装并启动。' : `candidate 验证失败：${installed.message ?? launched.message ?? '未知错误'}` }
  }

  async function promoteCandidate(candidateValue, options = {}) {
    await ensureState()
    const candidate = findCandidate(candidateValue)
    if (candidate === undefined) return { ok: false, message: '没有这个 candidate。' }
    const project = findProject(candidate.projectId)
    if (project === undefined) return { ok: false, message: 'candidate 对应的项目已不存在。' }
    if (options.confirm !== true) {
      return { ok: false, requiresConfirm: true, candidate, message: '应用 candidate 会覆盖源目录；确认后用 confirm=true 再调用。' }
    }
    let current
    try {
      current = await hashTree(project.dir)
    } catch (error) {
      return { ok: false, message: `读取源目录失败：${oneLine(error?.message ?? error, 300)}` }
    }
    if (candidate.sourceBaseline !== '' && current !== candidate.sourceBaseline) {
      return { ok: false, conflict: true, candidate, message: '源目录在 candidate 创建后已被修改；先处理冲突，不能直接覆盖。' }
    }
    try {
      await cp(candidate.dir, project.dir, { recursive: true, force: true, filter: source => shouldCopy(source) })
    } catch (error) {
      return { ok: false, message: `应用 candidate 失败：${oneLine(error?.message ?? error, 300)}` }
    }
    candidate.status = 'promoted'
    candidate.promotedAt = Date.now()
    project.lastRunAt = Date.now()
    await persist()
    return { ok: true, candidate, project, message: `已把 candidate 应用到 ${project.dir}。` }
  }

  async function discardCandidate(candidateValue) {
    await ensureState()
    const candidate = findCandidate(candidateValue)
    if (candidate === undefined) return { ok: false, message: '没有这个 candidate。' }
    try {
      await rm(candidate.dir, { recursive: true, force: true })
    } catch { /* the directory may already be gone */ }
    state.candidates = state.candidates.filter(item => item.id !== candidate.id)
    await persist()
    return { ok: true, message: `已丢弃 candidate ${candidate.id}。` }
  }

  async function iterationPrompt(projectValue) {
    await ensureState()
    const project = findProject(projectValue)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    const comments = state.comments[project.id] ?? []
    const candidates = state.candidates.filter(candidate => candidate.projectId === project.id)
    const latest = candidates[candidates.length - 1]
    const directory = path.join(homedir(), '.dsh', 'android-forge', 'appstudio', 'iterations')
    const file = path.join(directory, `${project.id}-${Date.now().toString(36)}.md`)
    const lines = [
      `# App Studio iteration: ${project.name}`,
      '',
      `Source: ${project.dir}`,
      `Framework: ${project.framework}`,
      `Package: ${project.packageName || 'unknown'}`,
      latest === undefined ? '' : `Candidate: ${latest.dir} (status: ${latest.status})`,
      '',
      '## Comments',
      comments.length === 0 ? 'No comments.' : '',
      ...comments.map(comment => `- (${Number(comment.x).toFixed(3)}, ${Number(comment.y).toFixed(3)})${comment.screen ? ` [${comment.screen}]` : ''} ${comment.text}${comment.screenshot ? `\n  screenshot: ${comment.screenshot}` : ''}`),
      '',
      '## Instructions',
      'Edit the source project, then build a candidate workspace with appstudio_run(candidate=true), verify the UI/scene, and only promote it after the candidate passes validation.',
    ]
    const prompt = `${lines.filter(line => line !== '').join('\n')}\n`
    try {
      await mkdir(directory, { recursive: true })
      await writeFile(file, prompt, 'utf8')
    } catch (error) {
      return { ok: false, message: `写入 iteration prompt 失败：${oneLine(error?.message ?? error, 300)}`, prompt }
    }
    return { ok: true, project, prompt, path: file, comments: comments.length, candidate: latest ?? null }
  }

  async function exportScene(value, serial, signal) {
    await ensureState()
    const project = findProject(value)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    if (project.packageName === '') return { ok: false, message: '项目没有 packageName；用 appstudio_project action=describe/update 设置。' }
    const result = await host.adb.shell(serial, ['run-as', project.packageName, 'cat', SCENE_FILE], { signal, timeoutMs: 15_000, mustSucceed: false })
    if (result.ok !== true) {
      return { ok: false, message: `读取场景失败：${oneLine(result.stderr || result.stdout || 'run-as 不可用', 400)}`, packageName: project.packageName }
    }
    const parsed = parseScene(result.stdout, SCENE_FILE)
    return parsed.ok === true ? { ...parsed, project, packageName: project.packageName } : { ...parsed, project, packageName: project.packageName }
  }

  async function restoreScene(projectValue, sceneValue, serial, signal) {
    await ensureState()
    const project = findProject(projectValue)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    if (project.packageName === '') return { ok: false, message: '项目没有 packageName。' }
    const scene = parseScene(typeof sceneValue === 'string' ? sceneValue : JSON.stringify(sceneValue ?? {}), 'scene')
    if (scene.ok !== true) return scene
    const text = JSON.stringify(scene.scene)
    if (Buffer.byteLength(text, 'utf8') > MAX_SCENE_BYTES) return { ok: false, message: '场景超过 256 KiB。' }
    const base64 = Buffer.from(text, 'utf8').toString('base64')
    const written = await host.adb.shell(serial, ['run-as', project.packageName, 'sh', '-c', `echo ${base64} | base64 -d > ${RESUME_FILE}`], { signal, timeoutMs: 15_000, mustSucceed: false })
    if (written.ok !== true) return { ok: false, message: `写入 resume 场景失败：${oneLine(written.stderr || written.stdout, 400)}` }
    await host.adb.shell(serial, ['am', 'force-stop', project.packageName], { signal, timeoutMs: 15_000, mustSucceed: false })
    const launched = await host.adb.startApp(serial, project.packageName, { signal })
    await sleep(800, signal)
    const verified = await exportScene(project.id, serial, signal)
    return { ok: launched.ok === true && verified.ok === true, launched, verified, project, message: launched.ok === true && verified.ok === true ? '已写入 resume 场景，重启应用并读回验证。' : '重启完成，但场景验证失败。' }
  }

  async function addComment(projectValue, comment = {}) {
    await ensureState()
    const project = findProject(projectValue)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    const text = String(comment.text ?? '').trim()
    if (text === '') return { ok: false, message: '评论内容不能为空。' }
    const x = Number(comment.x)
    const y = Number(comment.y)
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return { ok: false, message: '评论坐标必须是 0..1 的归一化值。' }
    const item = {
      id: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      text,
      x, y,
      screen: typeof comment.screen === 'string' ? comment.screen : '',
      screenshot: typeof comment.screenshot === 'string' ? comment.screenshot : '',
      createdAt: Date.now(),
    }
    state.comments[project.id] = [...(state.comments[project.id] ?? []), item]
    await persist()
    return { ok: true, comment: item, project, count: state.comments[project.id].length }
  }

  async function listComments(projectValue) {
    await ensureState()
    const project = findProject(projectValue)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    return { ok: true, project, comments: state.comments[project.id] ?? [] }
  }

  async function clearComments(projectValue) {
    await ensureState()
    const project = findProject(projectValue)
    if (project === undefined) return { ok: false, message: '没有这个项目。' }
    const removed = (state.comments[project.id] ?? []).length
    state.comments[project.id] = []
    await persist()
    return { ok: true, removed, message: `已清除 ${removed} 条评论。` }
  }

  async function sceneForProject(projectValue) {
    const project = findProject(projectValue)
    if (project === undefined) return undefined
    return project
  }

  function dispose() {
    disposed = true
  }

  return {
    get disposed() { return disposed },
    get configPath() { return configPath },
    ensureState,
    addProject,
    removeProject,
    listProjects,
    buildProject,
    listCandidates,
    validateCandidate,
    promoteCandidate,
    discardCandidate,
    iterationPrompt,
    exportScene,
    restoreScene,
    addComment,
    listComments,
    clearComments,
    findProject,
    projectInfo: sceneForProject,
    dispose,
  }
}


