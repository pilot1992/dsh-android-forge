/**
 * Unit tests for the optional WSL2 runtime component.
 *
 * These tests never start WSL: they cover the config/parse/command builders and
 * drive the runtime through an injected exec function. Real WSL smoke tests are
 * left to the user's machine.
 *
 * Run with:
 *   node test/wsl.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildEmulatorStartScript,
  buildProbeScript,
  createWslRuntime,
  decodeWslOutput,
  normalizeWslConfig,
  parseDistroList,
  parseWslProbe,
  saveWslConfig,
} from '../packages/wsl/wsl.js'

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

await check('normalizeWslConfig fills defaults and clamps numbers', () => {
  const config = normalizeWslConfig({ adbPort: 99999, bootTimeoutMs: 1, emulatorArgs: ['-x', '', 5] })
  assert.equal(config.adbHost, '127.0.0.1')
  assert.equal(config.adbPort, 65535)
  assert.equal(config.bootTimeoutMs, 10000)
  assert.deepEqual(config.emulatorArgs, ['-x'])
  assert.equal(config.autoConnect, true)
})

await check('decodeWslOutput handles UTF-16LE and UTF-8', () => {
  const utf16 = Buffer.from('\uFEFFUbuntu-24.04\r\n', 'utf16le')
  assert.equal(decodeWslOutput(utf16).replace(/^\uFEFF/, '').trim(), 'Ubuntu-24.04')
  assert.equal(decodeWslOutput(Buffer.from('hello\n', 'utf8')), 'hello\n')
})

await check('parseDistroList trims and de-duplicates', () => {
  assert.deepEqual(parseDistroList('Ubuntu-24.04\r\nDebian\r\nUbuntu-24.04\r\n'), ['Ubuntu-24.04', 'Debian'])
})

await check('parseWslProbe reads fields and AVD lines', () => {
  const probe = parseWslProbe('arch=x86_64\nkvm=yes\nadb=/usr/bin/adb\nemulator=/opt/emulator\nsdk=/home/u/Android/Sdk\navds=\nPixel_9\nTablet\n')
  assert.equal(probe.architecture, 'x86_64')
  assert.equal(probe.kvm, true)
  assert.equal(probe.adb, '/usr/bin/adb')
  assert.deepEqual(probe.avds, ['Pixel_9', 'Tablet'])
})

await check('start script exports the SDK, starts nohup and prints a pid', () => {
  const script = buildEmulatorStartScript({ avd: 'Pixel_9', sdkPath: '$HOME/Sdk', startWindowless: true })
  assert.match(script, /export ANDROID_SDK_ROOT="\$HOME"'\/Sdk'/)
  assert.match(script, /export ANDROID_HOME="\$HOME"'\/Sdk'/)
  assert.match(script, /emulator -avd 'Pixel_9' -no-window/)
  assert.match(script, /nohup .* &/)
  assert.match(script, /echo \$!/)
})

await check('probe script checks KVM, adb, emulator and AVDs', () => {
  const script = buildProbeScript({ sdkPath: '/sdk' })
  assert.match(script, /\/dev\/kvm/)
  assert.match(script, /command -v adb/)
  assert.match(script, /emulator -list-avds/)
})

await check('runtime status works through an injected exec', async () => {
  const runtime = createWslRuntime({
    configPath: path.join(tmpdir(), `wsl-test-${process.pid}.json`),
    exec: async (file, args) => {
      if (file !== 'wsl.exe') return { ok: false, code: 1, stdout: '', stderr: 'unexpected' }
      if (args.includes('-l')) return { ok: true, code: 0, stdout: 'Ubuntu-24.04\r\n', stderr: '' }
      const script = String(args.at(-1) ?? '')
      if (script.includes('/dev/kvm')) {
        return { ok: true, code: 0, stdout: 'arch=x86_64\nkvm=yes\nadb=/usr/bin/adb\nemulator=/opt/emulator\nsdk=/home/u/Sdk\navds=\nPixel_9\n', stderr: '' }
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected script' }
    },
  })
  const status = await runtime.status()
  assert.equal(status.wslInstalled, true)
  assert.equal(status.probe.kvm, true)
  assert.deepEqual(status.distros, ['Ubuntu-24.04'])
  assert.equal(status.probe.avds[0], 'Pixel_9')
})

await check('configure persists a config document and start builds a command', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-wsl-test-'))
  const file = path.join(directory, 'wsl.json')
  try {
    const calls = []
    const runtime = createWslRuntime({
      configPath: file,
      exec: async (command, args) => {
        calls.push({ command, args })
        return { ok: true, code: 0, stdout: '4242\n', stderr: '' }
      },
    })
    const saved = await runtime.configure({ distro: 'Ubuntu-24.04', avd: 'Pixel_9', autoConnect: false })
    assert.equal(saved.config.avd, 'Pixel_9')
    const disk = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(disk.distro, 'Ubuntu-24.04')
    const started = await runtime.start()
    assert.equal(started.ok, true)
    assert.equal(started.pid, '4242')
    assert.ok(calls.some(call => String(call.args.at(-1)).includes('Pixel_9')))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

await check('saveWslConfig is atomic enough to leave a parsable file', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-wsl-save-'))
  const file = path.join(directory, 'nested', 'wsl.json')
  try {
    await saveWslConfig(file, { distro: 'Debian' })
    const disk = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(disk.distro, 'Debian')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed}: ${failures.map(entry => entry.name).join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases`)
