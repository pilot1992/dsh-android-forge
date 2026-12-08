/**
 * Tests for lib/avd.js.
 *
 * The parsing and validation helpers are pure, so they run everywhere. The
 * cases that touch `avdmanager` are guarded by a real environment probe and
 * print SKIP when this machine has no SDK / no system image, which keeps the
 * suite green on a plain machine.
 *
 * Run with:
 *   node test/avd.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  applyConfigOverrides,
  createAvdManager,
  parseDeviceList,
  parseImageSpec,
  resolveDeviceProfile,
  resolveImageSpec,
  validateAvdName,
} from '../packages/avd/avd.js'
import { scanAvdFiles } from '../packages/core/lib/avd-files.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createSettings } from '../packages/core/lib/settings.js'

let passed = 0
let failed = 0
let skipped = 0

const quiet = { debug: () => {}, warn: () => {} }

/**
 * @param {string} name
 * @param {() => Promise<void> | void} run
 */
async function test(name, run) {
  try {
    await run()
    passed += 1
    process.stdout.write(`PASS ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`FAIL ${name}\n  ${String(/** @type {any} */ (error)?.message ?? error).split('\n').join('\n  ')}\n`)
  }
}

/** @param {string} name @param {string} why */
function skip(name, why) {
  skipped += 1
  process.stdout.write(`SKIP ${name}: ${why}\n`)
}

/** A fake environment report for the pure manager tests. */
function fakeEnv(report) {
  return {
    async probe() {
      return report
    },
    get() {
      return report
    },
    invalidate() {},
    async tool(name) {
      return report?.tools?.[name] ?? ''
    },
    async sdkDir() {
      return report?.sdk?.dir ?? ''
    },
  }
}

const IMAGES = [
  {
    id: 'android-35;google_apis;x86_64',
    packageId: 'system-images;android-35;google_apis;x86_64',
    apiLevel: 35,
    tag: 'google_apis',
    abi: 'x86_64',
    path: 'E:\\AndroidSDK\\system-images\\android-35\\google_apis\\x86_64',
  },
  {
    id: 'android-35;default;x86_64',
    packageId: 'system-images;android-35;default;x86_64',
    apiLevel: 35,
    tag: 'default',
    abi: 'x86_64',
    path: 'E:\\AndroidSDK\\system-images\\android-35\\default\\x86_64',
  },
  {
    id: 'android-34;google_apis;x86_64',
    packageId: 'system-images;android-34;google_apis;x86_64',
    apiLevel: 34,
    tag: 'google_apis',
    abi: 'x86_64',
    path: 'E:\\AndroidSDK\\system-images\\android-34\\google_apis\\x86_64',
  },
]

async function main() {
  await test('validateAvdName accepts ordinary names', () => {
    for (const name of ['forge_phone', 'Pixel.7_API35', 'a', 'A_b-c.1']) {
      assert.equal(validateAvdName(name).ok, true, name)
    }
  })

  await test('validateAvdName rejects empty, spaced, traversal and long names', () => {
    for (const name of ['', '   ', 'has space', '../evil', 'a/b', '.', '..', '名字', 'x'.repeat(65)]) {
      const result = validateAvdName(name)
      assert.equal(result.ok, false, `should reject ${JSON.stringify(name)}`)
      assert.equal(result.message.includes('不合法') || result.message.includes('需要'), true)
    }
  })

  await test('parseImageSpec understands every documented spelling', () => {
    const expected = 'system-images;android-35;google_apis;x86_64'
    for (const input of [
      'system-images;android-35;google_apis;x86_64',
      'android-35;google_apis;x86_64',
      'system-images/android-35/google_apis/x86_64',
      'E:\\AndroidSDK\\system-images\\android-35\\google_apis\\x86_64\\',
      '"system-images;android-35;google_apis;x86_64"',
    ]) {
      const spec = parseImageSpec(input)
      assert.equal(spec.packageId, expected, input)
      assert.equal(spec.apiPart, 'android-35')
      assert.equal(spec.tag, 'google_apis')
      assert.equal(spec.abi, 'x86_64')
    }
    const bare = parseImageSpec('android-34')
    assert.equal(bare.packageId, '')
    assert.equal(bare.apiPart, 'android-34')
    assert.equal(parseImageSpec('').raw, '')
  })

  await test('resolveImageSpec matches ids, paths, prefixes and tags', () => {
    const exact = resolveImageSpec(IMAGES, 'system-images;android-34;google_apis;x86_64')
    assert.equal(exact.ok, true)
    assert.equal(exact.image.apiLevel, 34)

    const byId = resolveImageSpec(IMAGES, 'android-35;google_apis;x86_64')
    assert.equal(byId.image.apiLevel, 35)
    assert.equal(byId.image.tag, 'google_apis')

    const byPath = resolveImageSpec(IMAGES, IMAGES[1].path)
    assert.equal(byPath.image.tag, 'default')

    // API prefix: newest first, and google_apis wins over default at the same API.
    const byApi = resolveImageSpec(IMAGES, 'android-35')
    assert.equal(byApi.image.apiLevel, 35)
    assert.equal(byApi.image.tag, 'google_apis')

    // A lone tag token is a filter, not an API level.
    const byTag = resolveImageSpec(IMAGES, 'google_apis')
    assert.equal(byTag.image.apiLevel, 35)

    // A lone ABI token only matches an identical ABI.
    const byAbi = resolveImageSpec(IMAGES, 'x86_64')
    assert.equal(byAbi.ok, true)
  })

  await test('resolveImageSpec explains empty, missing and ambiguous requests', () => {
    const none = resolveImageSpec([], 'android-35')
    assert.equal(none.ok, false)
    assert.match(none.message, /没有已安装的系统镜像/)

    const missing = resolveImageSpec(IMAGES, 'android-99')
    assert.equal(missing.ok, false)
    assert.match(missing.message, /没有找到匹配/)

    const ambiguous = resolveImageSpec(IMAGES, '')
    assert.equal(ambiguous.ok, false)
    assert.match(ambiguous.message, /需要指定系统镜像/)
    assert.equal(ambiguous.candidates.length, IMAGES.length)

    const single = resolveImageSpec([IMAGES[2]], '')
    assert.equal(single.ok, true)
    assert.equal(single.image.apiLevel, 34)
  })

  await test('parseDeviceList reads avdmanager blocks and ignores progress noise', () => {
    const text = [
      'Loading local repository...',
      '[=========                              ] 25% Loading local repository...',
      'Available devices definitions:',
      'id: 0 or "ai_glasses_displayless"',
      '    Name: Audio Glasses',
      '    OEM : Google',
      '    Tag : ai-glasses',
      '---------',
      'id: 15 or "medium_phone"',
      '    Name: Medium Phone',
      '    OEM : Google',
      '    Tag : ',
      '---------',
    ].join('\r\n')
    const profiles = parseDeviceList(text)
    assert.equal(profiles.length, 2)
    assert.deepEqual(profiles[0], { id: 'ai_glasses_displayless', name: 'Audio Glasses', oem: 'Google', tag: 'ai-glasses' })
    assert.equal(profiles[1].id, 'medium_phone')
    assert.equal(profiles[1].tag, '')
  })

  await test('parseDeviceList returns nothing for malformed output', () => {
    assert.deepEqual(parseDeviceList(''), [])
    assert.deepEqual(parseDeviceList('Loading local repository...\n[====] 25%\nerror: something'), [])
    assert.deepEqual(parseDeviceList(undefined), [])
  })

  await test('resolveDeviceProfile accepts id, name, index and passes unknowns through', () => {
    const profiles = [
      { id: 'medium_phone', name: 'Medium Phone' },
      { id: 'pixel_7', name: 'Pixel 7' },
    ]
    assert.equal(resolveDeviceProfile('medium_phone', profiles), 'medium_phone')
    assert.equal(resolveDeviceProfile('pixel_7', profiles), 'pixel_7')
    assert.equal(resolveDeviceProfile('Pixel 7', profiles), 'pixel_7')
    assert.equal(resolveDeviceProfile('15', profiles), '15')
    assert.equal(resolveDeviceProfile('', profiles), '')
    assert.equal(resolveDeviceProfile(undefined), '')
  })

  await test('applyConfigOverrides replaces only the asked keys and appends missing ones', () => {
    const before = '# generated\nhw.ramSize=2G\nhw.cpu.ncore=4\nhw.lcd.width=1080\n'
    const after = applyConfigOverrides(before, { 'hw.ramSize': 2048, 'hw.cpu.ncore': 8, 'hw.gpu.mode': 'swiftshader_indirect' })
    assert.match(after, /^hw\.ramSize=2048$/m)
    assert.match(after, /^hw\.cpu\.ncore=8$/m)
    assert.match(after, /^hw\.lcd\.width=1080$/m)
    assert.match(after, /^# generated$/m)
    assert.match(after, /^hw\.gpu\.mode=swiftshader_indirect$/m)
    assert.equal(after.match(/hw\.ramSize=/g)?.length, 1)
    assert.equal(after.endsWith('\n'), true)
  })

  await test('applyConfigOverrides is a no-op without overrides', () => {
    const before = 'hw.ramSize=2G\n'
    assert.equal(applyConfigOverrides(before, {}), before)
    assert.equal(applyConfigOverrides(before, undefined), before)
  })

  await test('create refuses before running avdmanager when no toolchain is present', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'forge-avd-unit-'))
    const settings = createSettings({ filePath: path.join(tmp, 'settings.json'), logger: quiet })
    const manager = createAvdManager({ env: fakeEnv({ tools: {}, sdk: { systemImages: [] }, avds: [] }), settings, logger: quiet })

    const badName = await manager.create({ name: 'bad name', image: 'x' })
    assert.equal(badName.ok, false)
    assert.match(badName.message, /不合法/)

    const noTool = await manager.create({ name: 'forge_unit', image: 'android-35' })
    assert.equal(noTool.ok, false)
    assert.match(noTool.message, /avdmanager/)

    const noImageEnv = fakeEnv({
      tools: { avdmanager: 'C:\\sdk\\cmdline-tools\\latest\\bin\\avdmanager.bat' },
      sdk: { systemImages: [] },
      avds: [],
    })
    const noImage = await createAvdManager({ env: noImageEnv, settings, logger: quiet }).create({ name: 'forge_unit', image: 'android-35' })
    assert.equal(noImage.ok, false)
    assert.match(noImage.message, /系统镜像/)

    const missingDelete = await manager.delete({ name: 'forge_unit' })
    assert.equal(missingDelete.ok, false)
    assert.match(missingDelete.message, /没有找到/)

    const missingWipe = await manager.wipe({ name: 'forge_unit' })
    assert.equal(missingWipe.ok, false)
    assert.match(missingWipe.message, /没有找到/)
  })

  await test('create refuses to overwrite an AVD that exists on disk unless force', async () => {
    // avd-files.js re-reads ANDROID_AVD_HOME on every scan, so a temporary AVD
    // home makes the "already exists" branch deterministic without a real SDK.
    const home = await mkdtemp(path.join(os.tmpdir(), 'forge-avd-home-'))
    const avdDir = path.join(home, 'forge_unit.avd')
    await mkdir(avdDir, { recursive: true })
    await writeFile(path.join(home, 'forge_unit.ini'), `path=${avdDir}\n`, 'utf8')
    await writeFile(path.join(avdDir, 'config.ini'), 'abi.type=x86_64\n', 'utf8')
    const settings = createSettings({ filePath: path.join(home, 'settings.json'), logger: quiet })
    const report = {
      tools: { avdmanager: 'C:\\sdk\\avdmanager.bat' },
      sdk: { systemImages: IMAGES },
      avds: [],
    }
    const previousHome = process.env.ANDROID_AVD_HOME
    process.env.ANDROID_AVD_HOME = home
    try {
      const manager = createAvdManager({ env: fakeEnv(report), settings, logger: quiet })
      const result = await manager.create({ name: 'forge_unit', image: 'android-35' })
      assert.equal(result.ok, false)
      assert.match(result.message, /已经存在/)
    } finally {
      if (previousHome === undefined) delete process.env.ANDROID_AVD_HOME
      else process.env.ANDROID_AVD_HOME = previousHome
    }
  })

  // --- Real toolchain cases -------------------------------------------------
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'forge-avd-real-'))
  const settings = createSettings({ filePath: path.join(tmp, 'settings.json'), logger: quiet })
  const env = createEnvironment({ settings, logger: quiet })
  let report
  try {
    report = await env.probe()
  } catch (error) {
    report = undefined
    process.stdout.write(`SKIP real toolchain: probe failed: ${String(/** @type {any} */ (error)?.message ?? error)}\n`)
  }

  const AVD_NAME = 'forge_impl_tmp'
  const haveAvdmanager = report !== undefined && report.tools.avdmanager !== ''
  const haveImage = report !== undefined && Array.isArray(report.sdk.systemImages) && report.sdk.systemImages.length > 0

  if (report !== undefined) {
    await test('real probe reports an SDK', async () => {
      assert.equal(typeof report.sdk.dir, 'string')
      assert.equal(Array.isArray(report.avds), true)
      assert.equal(Array.isArray(report.sdk.systemImages), true)
    })
  }

  if (!haveAvdmanager) {
    skip('real avdmanager create/list/wipe/delete', 'avdmanager not installed')
  } else if (!haveImage) {
    skip('real avdmanager create/list/wipe/delete', 'no installed system image')
  } else {
    const image = report.sdk.systemImages[0]
    const manager = createAvdManager({ env, settings, logger: quiet })
    const runningManager = createAvdManager({ env, settings, logger: quiet, isRunning: async () => true })
    let createdPath = ''

    try {
      await test('real create makes .ini and config.ini and reports a real path', async () => {
        const result = await manager.create({ name: AVD_NAME, image: image.packageId, device: 'medium_phone', ramMb: 2048, cores: 4, force: true })
        assert.equal(result.ok, true, result.message)
        assert.equal(result.name, AVD_NAME)
        createdPath = result.path
        assert.ok(createdPath !== '' && existsSync(createdPath), `AVD directory missing: ${createdPath}`)
        assert.ok(existsSync(result.iniPath), `AVD ini missing: ${result.iniPath}`)
        const configPath = path.join(createdPath, 'config.ini')
        assert.equal((await stat(configPath)).isFile(), true)
      })

      await test('real list contains the new AVD with the expected image', async () => {
        const list = await manager.list()
        const record = list.find(item => item.name === AVD_NAME)
        assert.ok(record !== undefined, 'new AVD not in list')
        assert.equal(record.packageId, image.packageId)
        assert.equal(record.imageMissing, false)
        assert.equal(record.ramMb, 2048)
      })

      await test('real create without force refuses the existing AVD', async () => {
        const second = await manager.create({ name: AVD_NAME, image: image.packageId })
        assert.equal(second.ok, false)
        assert.match(second.message, /已经存在/)
      })

      await test('real delete refuses while the emulator is running', async () => {
        const refused = await runningManager.delete({ name: AVD_NAME })
        assert.equal(refused.ok, false)
        assert.match(refused.message, /正在运行/)
        const refusedWipe = await runningManager.wipe({ name: AVD_NAME })
        assert.equal(refusedWipe.ok, false)
        assert.match(refusedWipe.message, /正在运行/)
        const still = (await scanAvdFiles()).find(item => item.name === AVD_NAME)
        assert.ok(still !== undefined, 'running refusal must not delete files')
      })

      await test('real wipe removes user data and keeps config.ini', async () => {
        await writeFile(path.join(createdPath, 'userdata-qemu.img'), 'not really a disk', 'utf8')
        const result = await manager.wipe({ name: AVD_NAME })
        assert.equal(result.ok, true, result.message)
        assert.equal(result.removed.includes('userdata-qemu.img'), true)
        assert.equal(existsSync(path.join(createdPath, 'userdata-qemu.img')), false)
        assert.equal((await stat(path.join(createdPath, 'config.ini'))).isFile(), true)
      })
    } finally {
      const cleanup = await manager.delete({ name: AVD_NAME })
      if (cleanup.ok !== true) process.stdout.write(`WARN cleanup: ${cleanup.message}\n`)
    }

    await test('real delete removes the AVD from disk and from the list', async () => {
      assert.ok(createdPath !== '', 'create did not report a path')
      assert.equal(await staleExists(createdPath), false, `directory still exists: ${createdPath}`)
      const records = await scanAvdFiles()
      assert.equal(records.some(item => item.name === AVD_NAME), false)
    })
  }

  process.stdout.write(`\n${passed} passed, ${failed} failed, ${skipped} skipped\n`)
  if (failed > 0) {
    process.stdout.write('FAILURES\n')
    process.exitCode = 1
  } else {
    process.stdout.write('ALL PASS\n')
  }
}

/** Re-check a path after delete without importing another fs helper. */
async function staleExists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

await main()


