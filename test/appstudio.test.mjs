/**
 * Unit tests for the optional App Studio backend. No device or Gradle needed:
 * the build service and adb are injected fakes.
 *
 * Run with: node test/appstudio.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createAppStudio,
  detectApplicationId,
  normalizeState,
  parseScene,
} from '../packages/appstudio/appstudio.js'
import { createAppStudioRoutes } from '../packages/appstudio/routes.js'

let passed = 0
let failed = 0
const failures = []

async function check(name, body) {
  try {
    await body()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`FAIL ${name}\n     ${String(error?.message ?? error).split('\n').join('\n     ')}`)
  }
}

async function makeProject() {
  const root = await mkdtemp(path.join(tmpdir(), 'appstudio-project-'))
  await mkdir(path.join(root, 'app'), { recursive: true })
  await writeFile(path.join(root, 'settings.gradle.kts'), 'include(":app")\n')
  await writeFile(path.join(root, 'app', 'build.gradle.kts'), 'android {\n  namespace = "com.example.demo"\n  defaultConfig { applicationId = "com.example.demo" }\n}\n')
  return root
}

await check('normalizeState filters malformed projects and comments', () => {
  const state = normalizeState({
    projects: [
      { id: 'a', dir: 'C:/a', name: 'A', framework: 'native', packageName: 'x.y', createdAt: 1, lastRunAt: 2 },
      { id: 7, dir: 'C:/bad' },
      null,
    ],
    comments: { a: [{ id: 'c', text: 'ok' }], b: 'bad' },
  })
  assert.equal(state.projects.length, 1)
  assert.equal(state.projects[0].name, 'A')
  assert.equal(state.comments.a.length, 1)
  assert.deepEqual(state.comments.b, [])
})

await check('parseScene validates JSON and the 256 KiB limit', () => {
  assert.equal(parseScene('').ok, false)
  assert.equal(parseScene('not json').ok, false)
  assert.equal(parseScene('[]').ok, false)
  const parsed = parseScene('{"navigation":["home"],"scroll":12}')
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.scene.navigation, ['home'])
  assert.equal(parseScene(JSON.stringify({ text: 'x'.repeat(300 * 1024) })).ok, false)
})

await check('detectApplicationId reads namespace/applicationId from Gradle', async () => {
  const root = await makeProject()
  try {
    assert.equal(await detectApplicationId(root), 'com.example.demo')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('project registry, candidate build and fake install/launch', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'appstudio-state-'))
  const projectDir = await makeProject()
  const calls = { installed: [], launched: [] }
  try {
    const service = createAppStudio({
      configPath: path.join(directory, 'state.json'),
      host: {
        adb: {
          installApk: async (apk, options) => { calls.installed.push({ apk, options }); return { ok: true, message: 'Success' } },
          startApp: async (serial, pkg) => { calls.launched.push({ serial, pkg }); return { ok: true, component: `${pkg}/.MainActivity` } },
          shell: async () => ({ ok: true, stdout: '{"screen":"home"}' }),
        },
      },
      getBuildService: () => ({
        gradle: {
          build: async input => ({ ok: true, apkPaths: [path.join(input.projectDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')], message: 'ok', output: '' }),
        },
      }),
    })
    const added = await service.addProject(projectDir)
    assert.equal(added.ok, true)
    assert.equal(added.project.packageName, 'com.example.demo')
    const listed = await service.listProjects()
    assert.equal(listed.length, 1)
    const built = await service.buildProject(added.project.id, { serial: 'emulator-5554', candidate: true })
    assert.equal(built.ok, true)
    assert.equal(calls.installed.length, 1)
    assert.deepEqual(calls.launched[0], { serial: 'emulator-5554', pkg: 'com.example.demo' })
    assert.match(built.candidateDir, /appstudio[\\/]candidates/)
  } finally {
    await rm(projectDir, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

await check('scene export and comment drafts use the project store', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'appstudio-scene-'))
  const projectDir = await makeProject()
  try {
    const service = createAppStudio({
      configPath: path.join(directory, 'state.json'),
      host: {
        adb: {
          shell: async () => ({ ok: true, stdout: '{"screen":"settings","scroll":42}' }),
          startApp: async () => ({ ok: true }),
        },
      },
    })
    const added = await service.addProject(projectDir, 'Demo')
    const exported = await service.exportScene(added.project.id, 'emulator-5554')
    assert.equal(exported.ok, true)
    assert.equal(exported.scene.screen, 'settings')
    const comment = await service.addComment(added.project.id, { text: '按钮太大', x: 0.5, y: 0.25, screen: 'home' })
    assert.equal(comment.ok, true)
    const listed = await service.listComments(added.project.id)
    assert.equal(listed.comments.length, 1)
    assert.equal(listed.comments[0].x, 0.5)
    const cleared = await service.clearComments(added.project.id)
    assert.equal(cleared.removed, 1)
  } finally {
    await rm(projectDir, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

await check('scene restore writes resume, restarts and reads the checkpoint back', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'appstudio-restore-'))
  const projectDir = await makeProject()
  const calls = []
  try {
    const service = createAppStudio({
      configPath: path.join(directory, 'state.json'),
      host: {
        adb: {
          shell: async (_serial, command) => {
            calls.push(command)
            if (command.includes('base64 -d')) return { ok: true, stdout: '' }
            if (command.includes('cat')) return { ok: true, stdout: '{"screen":"restored","pid":99}' }
            return { ok: true, stdout: '' }
          },
          startApp: async () => ({ ok: true, component: 'com.example.demo/.MainActivity' }),
        },
      },
    })
    const added = await service.addProject(projectDir, 'Restore')
    const restored = await service.restoreScene(added.project.id, { screen: 'restored', pid: 99 }, 'emulator-5554')
    assert.equal(restored.ok, true)
    assert.equal(restored.verified.scene.screen, 'restored')
    assert.ok(calls.some(command => command.join(' ').includes('base64 -d')))
    assert.ok(calls.some(command => command.join(' ').includes('force-stop')))
  } finally {
    await rm(projectDir, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

await check('state route serializes projects and comments', async () => {
  const service = {
    listProjects: async () => [{ id: 'p1', name: 'Demo', dir: 'C:/demo' }],
    listComments: async () => ({ ok: true, comments: [{ id: 'c1', text: 'hi' }] }),
    listCandidates: async () => ({ ok: true, candidates: [] }),
  }
  const route = createAppStudioRoutes({ getService: () => service }).find(item => item.path.endsWith('/state'))
  let body = ''
  const response = {
    statusCode: 0,
    setHeader() {},
    end(value) { body = String(value) },
  }
  await route.handler({ method: 'GET' }, response)
  assert.equal(response.statusCode, 200)
  const parsed = JSON.parse(body)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.projects[0].name, 'Demo')
  assert.equal(parsed.comments.p1[0].text, 'hi')
})

await check('candidate can be listed, confirmed-promoted and discarded', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'appstudio-candidate-'))
  const projectDir = await makeProject()
  try {
    const service = createAppStudio({
      configPath: path.join(directory, 'state.json'),
      host: {
        adb: {
          installApk: async () => ({ ok: true, message: 'Success' }),
          startApp: async () => ({ ok: true, component: 'com.example.demo/.MainActivity' }),
        },
      },
      getBuildService: () => ({
        gradle: { build: async input => ({ ok: true, apkPaths: [path.join(input.projectDir, 'app/build/outputs/apk/debug/app-debug.apk')] }) },
      }),
    })
    const added = await service.addProject(projectDir, 'Candidate')
    const built = await service.buildProject(added.project.id, { serial: 'emulator-5554', candidate: true })
    assert.equal(built.ok, true)
    const listed = await service.listCandidates(added.project.id)
    assert.equal(listed.candidates.length, 1)
    const blocked = await service.promoteCandidate(listed.candidates[0].id, {})
    assert.equal(blocked.ok, false)
    const promoted = await service.promoteCandidate(listed.candidates[0].id, { confirm: true })
    assert.equal(promoted.ok, true)
    assert.equal(promoted.candidate.status, 'promoted')
    const discarded = await service.discardCandidate(listed.candidates[0].id)
    assert.equal(discarded.ok, true)
    assert.equal((await service.listCandidates(added.project.id)).candidates.length, 0)
  } finally {
    await rm(projectDir, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

await check('iteration prompt includes comments and latest candidate', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'appstudio-iteration-'))
  const projectDir = await makeProject()
  try {
    const service = createAppStudio({
      configPath: path.join(directory, 'state.json'),
      host: { adb: { shell: async () => ({ ok: true, stdout: '{}' }), startApp: async () => ({ ok: true }) } },
      getBuildService: () => ({ gradle: { build: async input => ({ ok: true, apkPaths: [path.join(input.projectDir, 'app-debug.apk')] }) } }),
    })
    const added = await service.addProject(projectDir, 'Iterate')
    await service.addComment(added.project.id, { text: '改一下标题', x: 0.2, y: 0.3 })
    const prompt = await service.iterationPrompt(added.project.id)
    assert.equal(prompt.ok, true)
    assert.match(prompt.prompt, /改一下标题/)
    assert.match(prompt.prompt, /appstudio_run\(candidate=true\)/)
    assert.ok(prompt.path.endsWith('.md'))
  } finally {
    await rm(projectDir, { recursive: true, force: true })
    await rm(directory, { recursive: true, force: true })
  }
})

console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed}: ${failures.map(entry => entry.name).join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases`)


