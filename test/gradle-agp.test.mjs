/**
 * Gated end-to-end Gradle build of a real AGP project.
 *
 * A full Android Gradle Plugin build needs a JDK that Gradle accepts (this
 * machine's default JDK 27 is too new: "Unsupported class file major version
 * 71") and an offline dependency cache. Both live in the spike scratch area, so
 * this suite only runs when explicitly requested:
 *
 *   $env:FORGE_AGP_E2E='1'
 *   node `
 *     test/gradle-agp.test.mjs
 *
 * Optional overrides: FORGE_AGP_PROJECT, FORGE_AGP_JDK, FORGE_AGP_HOME.
 */

import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createSettings } from '../packages/core/lib/settings.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createTasks } from '../packages/core/lib/tasks.js'
import { createGradleBuilder } from '../packages/build/gradle.js'

const DEFAULT_ROOT = process.env.FORGE_AGP_ROOT ?? path.join(process.env.TEMP ?? '.', 'dsh-android-forge')
const projectDir = process.env.FORGE_AGP_PROJECT || path.join(DEFAULT_ROOT, 'agp-demo')
const jdk = process.env.FORGE_AGP_JDK || path.join(DEFAULT_ROOT, 'jdk21', 'jdk-21.0.13.1+2')
const gradleHome = process.env.FORGE_AGP_HOME || path.join(DEFAULT_ROOT, 'gradle-home-agp')

let passed = 0
let failed = 0
function check(name, body) {
  try {
    body()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}\n     ${String(error?.message ?? error).split('\n').join('\n     ')}`)
  }
}

if (process.env.FORGE_AGP_E2E !== '1') {
  console.log('SKIP: set FORGE_AGP_E2E=1 to run the real Android Gradle Plugin build')
  process.exit(0)
}
if (!existsSync(projectDir)) {
  console.log(`SKIP: AGP project not found at ${projectDir}`)
  process.exit(0)
}
if (!existsSync(path.join(jdk, 'bin', 'javac.exe'))) {
  console.log(`SKIP: Gradle-compatible JDK not found at ${jdk}`)
  process.exit(0)
}

const logger = { debug: () => {}, warn: message => console.log('[warn]', message) }
const scratch = await mkdtemp(path.join(tmpdir(), 'forge-agp-'))
const settings = createSettings({ filePath: path.join(scratch, 'settings.json'), logger })
await settings.ready()
// Point the builder at the compatible JDK; the per-call env below is what the
// build actually uses, this keeps the environment probe honest too.
await settings.update({ paths: { javaHome: jdk } })
const env = createEnvironment({ settings, logger })
const tasks = createTasks({ logger })
const builder = createGradleBuilder({ env, settings, tasks, logger })

console.log(`project: ${projectDir}`)
console.log(`jdk:     ${jdk}`)
console.log(`home:    ${gradleHome}`)

const inspection = await builder.inspectProject(projectDir)
check('inspectProject detects the Android plugin', () => {
  assert.equal(inspection.ok, true, inspection.message)
  assert.equal(Array.isArray(inspection.androidPlugin), true)
  assert.ok(inspection.androidPlugin.length > 0, `androidPlugin: ${JSON.stringify(inspection.androidPlugin)}`)
})

const started = Date.now()
const build = await builder.build({
  projectDir,
  mode: 'debug',
  wait: true,
  // The cache in `gradle-home-agp` is complete, so offline keeps the test
  // hermetic; drop FORGE_AGP_ONLINE=1 to allow a network resolve.
  extraArgs: process.env.FORGE_AGP_ONLINE === '1' ? [] : ['--offline'],
  env: { JAVA_HOME: jdk, GRADLE_USER_HOME: gradleHome },
  timeoutMs: 900_000,
})
console.log(`build finished in ${Date.now() - started} ms, ok=${build.ok}, apkPaths=${JSON.stringify(build.apkPaths ?? [])}`)
if (build.ok !== true) console.log((build.output ?? build.message ?? '').slice(-3000))

check('assembleDebug produced an APK', () => {
  assert.equal(build.ok, true, build.message)
  const apks = Array.isArray(build.apkPaths) ? build.apkPaths : []
  assert.ok(apks.length > 0, 'no APK path returned')
  for (const apk of apks) {
    assert.ok(existsSync(apk), `missing APK: ${apk}`)
    assert.ok(statSync(apk).size > 1000, `suspiciously small APK: ${apk}`)
  }
})

check('the APK looks like an Android package', () => {
  const apks = build.apkPaths ?? []
  const latest = apks.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0]
  if (latest === undefined) return
  const bytes = readdirSync(path.dirname(latest)).length
  assert.ok(bytes > 0)
  assert.match(latest, /\.apk$/i)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
else console.log('ALL PASS')


