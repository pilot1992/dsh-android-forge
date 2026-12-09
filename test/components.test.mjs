/**
 * Tests for the component split: the MuMu component owns its detection,
 * lifecycle and state, and the registry only sees the documented interface.
 *
 * Run with:
 *   node test/components.test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createMuMuComponent, MUMU_FAMILY, mumuId } from '../packages/mumu/mumu.js'
import { GENERIC_FAMILIES, createGenericExternalComponent } from '../packages/external/external-emulators.js'
import { componentRegistrations, onExternalComponentChange, registerExternalComponent } from '../packages/core/lib/components/registry.js'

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

/** A manager whose `info` flips from stopped to started after `launch`. */
function fakeManager() {
  const calls = []
  let started = false
  const runProcess = async (exe, argv) => {
    calls.push([exe, ...argv])
    const command = argv[0]
    if (command === 'info') {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({
          0: {
            index: 0,
            name: 'MuMu A',
            adb_port: 16_384,
            is_android_started: started,
            is_process_started: started,
            player_state: started ? 'start_finished' : 'stop_finished',
          },
        }),
        stderr: '',
      }
    }
    if (command === 'setting') {
      const key = argv[argv.length - 1]
      return { ok: true, code: 0, stdout: JSON.stringify({ [key]: key === 'remote_target_uuid' ? 'uuid-abc' : 'V2203A' }), stderr: '' }
    }
    if (command === 'control') {
      started = argv[argv.length - 1] === 'launch'
      return { ok: true, code: 0, stdout: '{"errcode":0}', stderr: '' }
    }
    return { ok: false, code: 1, stdout: '', stderr: 'unexpected' }
  }
  return {
    calls,
    runProcess,
    setStarted(value) { started = value },
  }
}

function makeComponent(manager, overrides = {}) {
  return createMuMuComponent({
    runProcess: manager.runProcess,
    adb: {
      devices: async () => ({ rows: [] }),
      disconnect: async address => { overrides.disconnected = address },
      connect: async address => ({ ok: true, serial: address }),
    },
    logger: {},
    locate: () => ({ installDir: 'C:\\mumu', managerPath: 'C:\\mumu\\MuMuManager.exe', exePath: '' }),
    isFileLike: () => true,
    invalidate: () => { overrides.invalidated = (overrides.invalidated ?? 0) + 1 },
    ...overrides,
  })
}

await check('the root suite is one plugin with one row per component', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.name, 'dsh-android-forge')
  assert.equal(manifest.version, '2.5.2')
  assert.equal(manifest.exports['./components/avd'], './components/avd/index.js')
  assert.equal(manifest.exports['./components/avd/locale/*.json'], './components/avd/locale/*.json')
  assert.equal(manifest.exports['./components/avd/icon'], './components/avd/icon.svg')
  assert.equal(manifest.exports['./extension'], './packages/core/extension.js')
  assert.equal(manifest.dsh.manifestVersion, 1)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  for (const component of ['avd', 'build', 'toolchain', 'mumu', 'external', 'wsl', 'appstudio']) {
    assert.match(patch, new RegExp(`id:\\s*android-forge-${component}`))
    assert.match(patch, new RegExp(`name:\\s*dsh-android-forge/components/${component}`))
    assert.equal(manifest.exports[`./components/${component}`], `./components/${component}/index.js`)
    assert.equal(manifest.exports[`./components/${component}/locale/*.json`], `./components/${component}/locale/*.json`)
    assert.equal(manifest.exports[`./components/${component}/icon`], `./components/${component}/icon.svg`)
  }
  assert.match(patch, /id:\s*android-forge\n/)
})

await check('internal component packages are source, not separate bundles', async () => {
  const components = {
    mumu: 'dsh-android-forge-mumu',
    external: 'dsh-android-forge-external',
    toolchain: 'dsh-android-forge-toolchain',
    avd: 'dsh-android-forge-avd',
    build: 'dsh-android-forge-build',
    wsl: 'dsh-android-forge-wsl',
    appstudio: 'dsh-android-forge-appstudio',
  }
  for (const [dir, name] of Object.entries(components)) {
    const manifest = JSON.parse(readFileSync(new URL(`../packages/${dir}/package.json`, import.meta.url), 'utf8'))
    assert.equal(manifest.name, name)
    assert.equal(manifest.version, '2.5.2')
    assert.equal(manifest.exports['.'], './index.js')
    assert.equal(manifest.dsh, undefined)
    assert.equal(manifest.peerDependencies['dsh-android-forge'], '^2.5.2')
    if (dir === 'appstudio') assert.equal(manifest.exports['./client'], './client.js')
    const wrapper = await import(`../components/${dir}/index.js`)
    assert.equal(typeof wrapper.apply, 'function')
    assert.equal(wrapper.name, name)
    for (const locale of ['en', 'zh']) {
      const meta = JSON.parse(readFileSync(new URL(`../components/${dir}/locale/${locale}.json`, import.meta.url), 'utf8')).meta
      assert.ok(meta.title.length > 0, `${dir} ${locale} title`)
      assert.ok(meta.description.length > 40, `${dir} ${locale} description`)
    }
    const icon = readFileSync(new URL(`../components/${dir}/icon.svg`, import.meta.url), 'utf8')
    assert.match(icon, /^<svg\b/)
    assert.ok(Buffer.byteLength(icon, 'utf8') < 256 * 1024)
    assert.match(import.meta.resolve(`dsh-android-forge/components/${dir}/locale/en.json`), /locale[\\/]en\.json$/)
    assert.match(import.meta.resolve(`dsh-android-forge/components/${dir}/icon`), /icon\.svg$/)
  }
  const core = JSON.parse(readFileSync(new URL('../packages/core/package.json', import.meta.url), 'utf8'))
  assert.equal(core.version, '2.5.2')
  assert.equal(core.exports['./extension'], './extension.js')
  assert.equal(core.dsh, undefined)
})

await check('an optional package registers through the public extension API', async () => {
  const { apply } = await import('../packages/mumu/index.js')
  let cleanup
  apply({ effect: fn => { cleanup = fn() } })
  assert.ok(componentRegistrations().has('mumu'))
  cleanup()
  assert.equal(componentRegistrations().has('mumu'), false)
})

await check('the shared registry notifies listeners and unregisters', () => {
  const seen = []
  const off = onExternalComponentChange(entry => seen.push(entry.kind))
  const remove = registerExternalComponent({ kind: 'probe', family: { label: 'Probe' }, factory: () => ({ kind: 'probe' }) })
  assert.ok(componentRegistrations().has('probe'))
  assert.equal(seen.at(-1), 'probe')
  remove()
  assert.equal(componentRegistrations().has('probe'), false)
  assert.equal(seen.at(-1), 'probe')
  off()
})

await check('an old component disposer cannot remove a newer registration', () => {
  const first = registerExternalComponent({ kind: 'probe2', family: { label: 'First' }, factory: () => ({ kind: 'probe2', version: 1 }) })
  const second = registerExternalComponent({ kind: 'probe2', family: { label: 'Second' }, factory: () => ({ kind: 'probe2', version: 2 }) })
  first()
  assert.equal(componentRegistrations().get('probe2')?.family.label, 'Second')
  second()
  assert.equal(componentRegistrations().has('probe2'), false)
})

await check('the component factory returns the documented interface', () => {
  const component = createMuMuComponent({ runProcess: async () => ({ ok: false }), adb: {}, logger: {}, locate: () => undefined, isFileLike: () => false, invalidate: () => {} })
  assert.equal(component.kind, 'mumu')
  assert.equal(component.control, 'mumu')
  assert.equal(component.autoConnect, true)
  assert.equal(component.canStart, true)
  assert.equal(typeof component.records, 'function')
  assert.equal(typeof component.readState, 'function')
  assert.equal(typeof component.start, 'function')
  assert.equal(typeof component.stop, 'function')
})

await check('detection-only families produce connectable records', async () => {
  assert.ok(GENERIC_FAMILIES.ldplayer !== undefined)
  const settings = { get: () => ({ external: [] }) }
  const component = createGenericExternalComponent('ldplayer', { settings })
  const records = await component.records(
    { installDir: 'C:\\LDPlayer\\LDPlayer9', managerPath: '', exePath: '' },
    new Set(['dnplayer.exe']),
  )
  assert.equal(records.length, 1)
  assert.equal(records[0].kind, 'ldplayer')
  assert.equal(records[0].control, 'external')
  assert.equal(records[0].startable, false)
  assert.equal(records[0].running, true)
  assert.equal(records[0].adbAddress, '127.0.0.1:5555')
  assert.equal(component.canStart, false)
})

await check('records carry the stable uuid, adb port and control flags', async () => {
  const manager = fakeManager()
  const component = makeComponent(manager)
  const records = await component.records(
    { installDir: 'C:\\mumu', managerPath: 'C:\\mumu\\MuMuManager.exe' },
    new Set(['mumunxmain.exe']),
  )
  assert.equal(records.length, 1)
  const record = records[0]
  assert.equal(record.id, 'mumu:uuid-abc')
  assert.equal(record.kind, 'mumu')
  assert.equal(record.control, 'mumu')
  assert.equal(record.adbAddress, '127.0.0.1:16384')
  assert.equal(record.model, 'V2203A')
  assert.equal(record.running, false)
  assert.equal(record.startable, true)
  assert.equal(record.stoppable, false)
  assert.equal(mumuId('', 3), 'mumu:3')
  assert.equal(MUMU_FAMILY.adbPortBase, 16_384)
})

await check('readState asks the manager for this instance', async () => {
  const manager = fakeManager()
  manager.setStarted(true)
  const component = makeComponent(manager)
  const state = await component.readState({ managerPath: 'C:\\mumu\\MuMuManager.exe', instanceIndex: 0, running: false })
  assert.equal(state.running, true)
  assert.equal(state.started, true)
  assert.equal(state.state, 'start_finished')
})

await check('start launches, polls and connects the new guest', async () => {
  const manager = fakeManager()
  const component = makeComponent(manager)
  let invalidated = 0
  const record = {
    name: 'MuMu A',
    managerPath: 'C:\\mumu\\MuMuManager.exe',
    instanceIndex: 0,
    adbAddress: '127.0.0.1:16384',
  }
  const componentWithInvalidate = createMuMuComponent({
    runProcess: manager.runProcess,
    adb: {
      devices: async () => ({ rows: [{ serial: '127.0.0.1:16384', state: 'device' }] }),
      disconnect: async () => {},
      connect: async () => ({ ok: true, serial: '127.0.0.1:16384' }),
    },
    logger: {},
    locate: () => undefined,
    isFileLike: () => true,
    invalidate: () => { invalidated += 1 },
  })
  const result = await componentWithInvalidate.start(record, {
    connect: async () => ({ ok: true, serial: '127.0.0.1:16384' }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.serial, '127.0.0.1:16384')
  assert.match(result.message, /已启动/)
  assert.ok(invalidated >= 1, 'start must invalidate the detection cache')
  assert.ok(manager.calls.some(call => call.includes('launch')), 'launch was not called')
})

await check('stop shuts the instance down and drops the adb transport', async () => {
  const manager = fakeManager()
  let disconnected = ''
  const component = createMuMuComponent({
    runProcess: manager.runProcess,
    adb: {
      devices: async () => ({ rows: [] }),
      disconnect: async address => { disconnected = address },
      connect: async () => ({ ok: true }),
    },
    logger: {},
    locate: () => undefined,
    isFileLike: () => true,
    invalidate: () => {},
  })
  const result = await component.stop({ name: 'MuMu A', managerPath: 'C:\\mumu\\MuMuManager.exe', instanceIndex: 0, adbAddress: '127.0.0.1:16384' })
  assert.equal(result.ok, true)
  assert.equal(disconnected, '127.0.0.1:16384')
  assert.ok(manager.calls.some(call => call.includes('shutdown')))
})

await check('a missing manager path is refused instead of guessed', async () => {
  const component = createMuMuComponent({
    runProcess: async () => ({ ok: false, code: 1, stdout: '', stderr: '' }),
    adb: {},
    logger: {},
    locate: () => undefined,
    isFileLike: () => false,
    invalidate: () => {},
  })
  const result = await component.start({ name: 'MuMu A', managerPath: 'C:\\missing.exe', instanceIndex: 0, adbAddress: '' }, { connect: async () => ({ ok: false }) })
  assert.equal(result.ok, false)
  assert.match(result.message, /路径不存在/)
})

console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed}: ${failures.map(entry => entry.name).join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases`)









