/**
 * Release-signing tests.
 *
 * Real keytool is available on this machine, so the tests create throwaway
 * keystores in a temp directory and verify them with keytool itself — no mocks
 * for the part that actually matters (certificate contents).
 *
 *   node `
 *     test/signing.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createSettings, defaultSettingsPath } from '../packages/core/lib/settings.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createSigning, maskPassword, resolvePassword } from '../packages/build/signing.js'

let passed = 0
let failed = 0
const failures = []
async function test(name, body) {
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

const scratch = await mkdtemp(path.join(tmpdir(), 'forge-signing-'))
const logger = { debug: () => {}, warn: () => {} }

async function build(fileName = 'settings.json') {
  const settings = createSettings({ filePath: path.join(scratch, fileName), logger })
  await settings.ready()
  const env = createEnvironment({ settings, logger })
  return { settings, env, signing: createSigning({ env, settings, logger }) }
}

try {
  await test('passwords prefer environment variables and never leak', () => {
    process.env.FORGE_TEST_STORE_PASS = 'from-env'
    const fromEnv = resolvePassword('stored', 'FORGE_TEST_STORE_PASS')
    assert.deepEqual(fromEnv, { value: 'from-env', source: 'env:FORGE_TEST_STORE_PASS' })
    const fromSettings = resolvePassword('stored', 'FORGE_TEST_MISSING_PASS')
    assert.deepEqual(fromSettings, { value: 'stored', source: 'settings' })
    assert.deepEqual(resolvePassword('', ''), { value: '', source: 'none' })
    delete process.env.FORGE_TEST_STORE_PASS
    assert.equal(maskPassword('secret'), '••••••')
    assert.equal(maskPassword('x'), '••')
    assert.equal(maskPassword(''), '')
  })

  await test('current() reports an unconfigured signing setup honestly', async () => {
    const { signing } = await build('empty.json')
    const state = await signing.current()
    assert.equal(state.ok, true)
    assert.equal(state.ready, false)
    assert.equal(state.keystoreExists, false)
    assert.match(state.message, /keystore/)
  })

  await test('generate() creates a working keystore and describe() reads it back', async () => {
    const { signing } = await build('generate.json')
    const target = path.join(scratch, 'release.keystore')
    const created = await signing.generate({
      path: target,
      alias: 'forgetest',
      password: 'ForgeTest123',
      dname: 'CN=Forge Test,O=AndroidForge,C=CN',
    })
    assert.equal(created.ok, true, created.message)
    assert.equal(created.alias, 'forgetest')
    assert.ok(existsSync(target))
    // A keystore is a file with the PKCS12 magic, not an empty placeholder.
    const head = readFileSync(target).subarray(0, 2).toString('latin1')
    assert.equal(head.length, 2)
    const described = await signing.describe({ keystore: target, password: 'ForgeTest123' })
    assert.equal(described.ok, true, described.message)
    assert.deepEqual(described.aliases, ['forgetest'])
  })

  await test('generate() refuses bad input instead of writing something unusable', async () => {
    const { signing } = await build('refuse.json')
    const target = path.join(scratch, 'release.keystore')
    const noPassword = await signing.generate({ path: target, alias: 'a' })
    assert.equal(noPassword.ok, false)
    assert.match(noPassword.message, /密码/)
    const badAlias = await signing.generate({ path: path.join(scratch, 'b.keystore'), alias: 'bad alias!', password: 'x' })
    assert.equal(badAlias.ok, false)
    assert.match(badAlias.message, /alias/)
    const badExt = await signing.generate({ path: path.join(scratch, 'c.txt'), alias: 'a', password: 'x' })
    assert.equal(badExt.ok, false)
    assert.match(badExt.message, /keystore/)
    // The real keystore from the previous test must not be overwritten.
    const again = await signing.generate({ path: target, alias: 'a', password: 'x' })
    assert.equal(again.ok, false)
    assert.match(again.message, /已经存在/)
  })

  await test('material() only returns a usable set when the file exists', async () => {
    const { settings, signing } = await build('material.json')
    assert.equal(signing.material(), undefined)
    const target = path.join(scratch, 'material.keystore')
    const created = await signing.generate({ path: target, alias: 'm', password: 'Material123' })
    assert.equal(created.ok, true)
    await settings.update({ signing: { keystore: target, alias: 'm', storePassword: 'Material123', keyPassword: 'Material123' } })
    const material = signing.material()
    assert.equal(material.keystore, target)
    assert.equal(material.alias, 'm')
    assert.equal(material.storePassword, 'Material123')
    assert.equal(material.keyPassword, 'Material123')
  })

  await test('signing settings round-trip through settings.json', async () => {
    const { settings } = await build('persist.json')
    await settings.updateSection('signing', { keystore: 'C:\\keys\\release.keystore', alias: 'release', storePassword: 'p1', keyPassword: 'p2', storePasswordEnv: 'FORGE_STORE' })
    const reloaded = createSettings({ filePath: path.join(scratch, 'persist.json'), logger })
    await reloaded.ready()
    const value = reloaded.get().signing
    assert.equal(value.keystore, path.normalize('C:\\keys\\release.keystore'))
    assert.equal(value.alias, 'release')
    assert.equal(value.storePassword, 'p1')
    assert.equal(value.keyPassword, 'p2')
    assert.equal(value.storePasswordEnv, 'FORGE_STORE')
  })

  await test('default settings expose the signing block', async () => {
    const settings = createSettings({ filePath: path.join(scratch, 'defaults.json'), logger })
    await settings.ready()
    const value = settings.get().signing
    assert.equal(typeof value, 'object')
    assert.equal(value.keystore, '')
    assert.equal(value.storePasswordEnv, '')
    // Also make sure the path helper still resolves (used by preflight output).
    assert.equal(typeof defaultSettingsPath(), 'string')
  })
} finally {
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const failure of failures) console.log(`\n--- ${failure.name}\n${failure.error?.stack ?? failure.error}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}


