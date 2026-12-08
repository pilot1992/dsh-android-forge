/**
 * Tests for lib/files.js — the device file manager.
 *
 * Plain `assert`, no framework: one PASS/FAIL line per case, `ALL PASS` at the
 * end, exit code 1 on any failure. Run with
 *   node test/files.test.mjs
 *
 * The parser fixtures are *real* output captured from this machine's device
 * (toybox 0.8.11-android, Android 15, adb 1.0.41 / platform-tools 37.0.1) with
 * `adb shell ls -la` / `df -k`; the byte counts, owners and timestamps are the
 * device's own. Two real listings were merged into one fixture so a single test
 * covers the plain `/sdcard` shape (no `.`/`..` on FUSE storage), the
 * `/data/local/tmp` shape (with `.`/`..`), a symlink, a Chinese name, names with
 * spaces and punctuation, and a hidden file.
 *
 * The fake-adb cases pin the exact argv each action sends, because the device
 * shell is the dangerous interface here: `adb shell` joins its arguments with
 * spaces and hands the line to `sh` unquoted, so a path must be quoted *inside*
 * its argv element or a filename containing `;` runs commands.
 *
 * The real-device round trip is gated behind FORGE_FILES_E2E=1 because it needs
 * a running device; it creates, pushes, reads, renames and deletes one temp
 * directory under /sdcard and cleans up after itself.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  createFiles,
  describeAdbFailure,
  isSafeChild,
  normalizeDevicePath,
  parseDfOutput,
  parseLsOutput,
  quoteShellArg,
} from '../packages/core/lib/files.js'

/* ------------------------------------------------------------------ harness */

let passed = 0
let skipped = 0
const failures = []

class Skipped extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

function raiseSkip(reason) {
  throw new Skipped(reason)
}

function skipLine(name, reason) {
  skipped += 1
  process.stdout.write(`SKIP  ${name} — ${reason}\n`)
}

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`PASS  ${name}\n`)
  } catch (error) {
    if (error instanceof Skipped) {
      skipLine(name, error.reason)
      return
    }
    failures.push({ name, error })
    const detail = String(error?.message ?? error).split('\n').join('\n      ')
    process.stdout.write(`FAIL  ${name}\n      ${detail}\n`)
  }
}

const logger = { debug: () => {}, warn: () => {} }
const sandbox = mkdtempSync(path.join(tmpdir(), 'forge-files-test-'))

/* ----------------------------------------------------------------- fixtures */

/**
 * Real `adb shell ls -la /sdcard/...` output, merged from three captures on
 * this machine: the FUSE-backed sdcard tree (no `.`/`..`, media_rw owner), the
 * ext4 `/data/local/tmp` tree (with `.`/`..` and a symlink) and one more
 * `/sdcard` frame for the directory rows. Trimmed to ~1.5 KB.
 */
const LS_REAL = `total 84
drwxrwxrwx 3 shell shell 4096 2026-12-07 17:30 .
drwxrwx--x 4 shell shell 4096 2026-12-07 17:30 ..
drwxrws--- 2 u0_a45   media_rw    4096 2026-11-11 16:07 .picker_transcoded
-rw-rw-rw- 1 shell shell    1 2026-12-07 17:30 .hidden
drwxrws--x 5 media_rw media_rw    4096 2026-11-11 16:07 Android
drwxrws--- 2 u0_a45   media_rw    4096 2026-11-11 16:07 Audiobooks
drwxrwxrwx 3 media_rw media_rw    4096 2026-11-11 16:07 DCIM
drwxrws--- 2 u0_a45   media_rw    4096 2026-11-11 16:07 Documents
drwxrwxrwx 1 root     root           0 2026-12-04 13:17 Download
drwxrwxrwx 1 root     root           0 2026-11-11 16:07 Movies
drwxrwxrwx 1 root     root           0 2026-11-11 16:07 Music
drwxrwxrwx 1 root     root           0 2026-11-11 16:07 Pictures
drwxrwxrwx 1 root     root           0 2026-11-11 16:07 Screenshots
-rw-rw---- 1 u0_a45 media_rw    1 2026-12-07 17:32 back\`tick.txt
-rw-rw---- 1 u0_a45 media_rw    1 2026-12-07 17:32 dollar$var.txt
-rw-rw---- 1 u0_a45 media_rw    0 2026-12-07 17:30 empty.txt
-rw-rw---- 1 u0_a45 media_rw    7 2026-12-07 17:30 hello world.txt
-rw-rw---- 1 u0_a45 media_rw    1 2026-12-07 17:30 plain.txt
-rw-rw---- 1 u0_a45 media_rw    1 2026-12-07 17:32 semi;colon.txt
drwxrws--- 2 u0_a45 media_rw 4096 2026-12-07 17:31 space dir2
-rw-rw---- 1 u0_a45 media_rw   14 2026-12-07 17:30 中文文件名.txt
drwxrws--- 2 u0_a45 media_rw 4096 2026-12-07 17:30 子目录
lrwxrwxrwx 1 shell shell   19 2026-12-07 17:30 链接 -> 中文文件名.txt
-rw-rw---- 1 u0_a45 media_rw 94888 2026-11-18 16:57 d.xml
-rw-rw---- 1 u0_a45 media_rw 927444 2026-11-19 18:09 draft.png
-rw-rw---- 1 u0_a45 media_rw   1078 2026-11-18 09:02 ls.txt
`

/** Real `adb shell ls -la /sdcard` — /sdcard is a symlink, so this is all it prints. */
const LS_SDCARD_SYMLINK = 'lrw-r--r-- 1 root root 21 2026-04-08 19:10 /sdcard -> /storage/self/primary\n'

/** Real `adb shell ls -la /data/misc/vpn` (contents denied to the shell user). */
const LS_PERMISSION_DENIED = 'ls: /data/misc/vpn: Permission denied\n'

/** Real `adb shell df -k /sdcard`. */
const DF_SDCARD = `Filesystem     1K-blocks    Used Available Use% Mounted on
/dev/fuse      132023748 6515868 118780712   6% /storage/emulated
`

/** Real `adb shell df -k /data`. */
const DF_DATA = `Filesystem      1K-blocks    Used Available Use% Mounted on
/dev/block/sdc3 132023748 6515868 118780712   6% /data/user/0
`

/* -------------------------------------------------------------- fake adb */

/** A successful adb result. */
function okResult(stdout = '', stderr = '') {
  return { ok: true, code: 0, stdout, stderr }
}

/** A failed adb result carrying a device diagnostic. */
function failResult(stderr, code = 1) {
  return { ok: false, code, stdout: '', stderr }
}

/**
 * A recording adb double.
 *
 * `handlers.shell(argv, serial, n)` / `handlers.run(args, options, n)` return an
 * adb-shaped result; a `{ buffer }` return from `run` is emitted through
 * `onStdoutBuffer`, which is how `readText` receives bytes.
 */
function createFakeAdb(handlers = {}) {
  const calls = []
  return {
    calls,
    async shell(serial, argv, options = {}) {
      calls.push({ kind: 'shell', serial, argv: [...argv], options })
      const value = handlers.shell === undefined ? okResult() : await handlers.shell([...argv], serial, calls.length)
      return value ?? okResult()
    },
    async run(args, options = {}) {
      calls.push({ kind: 'run', serial: options.serial ?? '', args: [...args], options })
      const value = handlers.run === undefined ? okResult() : await handlers.run([...args], options, calls.length)
      if (value !== null && typeof value === 'object' && Buffer.isBuffer(value.buffer)) {
        options.onStdoutBuffer?.(value.buffer)
        return { ok: true, code: 0, stdout: '', stderr: '', cancelled: value.cancelled === true }
      }
      return value ?? okResult()
    },
  }
}

/** Commands of one kind this fake recorded. */
function shellCalls(fake, command) {
  return fake.calls.filter(call => call.kind === 'shell' && (command === undefined || call.argv[0] === command))
}

/** Host-side commands this fake recorded. */
function runCalls(fake, command) {
  return fake.calls.filter(call => call.kind === 'run' && (command === undefined || call.args[0] === command))
}

/** One `ls -ld` line in the device's own format. */
function lsLongLine(devicePath, { type = 'file', bytes = 0, mtime = '2026-12-07 17:30', linkTarget = '' } = {}) {
  const mode = type === 'dir' ? 'drwxrws---' : type === 'link' ? 'lrwxrwxrwx' : '-rw-rw----'
  const suffix = linkTarget === '' ? '' : ` -> ${linkTarget}`
  return `${mode} 1 u0_a45 media_rw ${bytes} ${mtime} ${devicePath}${suffix}\n`
}

/* -------------------------------------------------------------- pure parsers */

await check('parseLsOutput reads the real /sdcard listing', () => {
  const entries = parseLsOutput(LS_REAL)
  // `.` and `..` are dropped, `total` is not an entry.
  assert.equal(entries.length, 24)
  const byName = new Map(entries.map(entry => [entry.name, entry]))

  const dir = byName.get('Android')
  assert.equal(dir.type, 'dir')
  assert.equal(dir.bytes, 4096)
  assert.equal(dir.size, '4 KB')
  assert.equal(dir.mtime, '2026-11-11 16:07')
  assert.equal(dir.mtimeMs, Date.UTC(2026, 10, 11, 16, 7))
  assert.equal(dir.mode, 'drwxrws--x')
  assert.equal(dir.hidden, false)

  const doc = byName.get('d.xml')
  assert.equal(doc.type, 'file')
  assert.equal(doc.bytes, 94888)
  assert.equal(doc.size, '92.7 KB')
  assert.equal(doc.mtime, '2026-11-18 16:57')

  // A real sdcard directory row: owner media_rw, 4096 bytes, FUSE timestamp.
  assert.equal(byName.get('Audiobooks').type, 'dir')
  assert.equal(byName.get('Audiobooks').bytes, 4096)
  assert.equal(byName.get('Download').bytes, 0)
  assert.equal(byName.get('draft.png').bytes, 927444)
  // A real dot-directory on the sdcard is an ordinary hidden entry.
  assert.equal(byName.get('.picker_transcoded').type, 'dir')
  assert.equal(byName.get('.picker_transcoded').hidden, true)

  // Chinese names survive the UTF-8 decode.
  const chinese = byName.get('中文文件名.txt')
  assert.equal(chinese.type, 'file')
  assert.equal(chinese.bytes, 14)
  assert.equal(byName.get('子目录').type, 'dir')

  // A name with spaces is one entry, not several.
  assert.equal(byName.get('hello world.txt').bytes, 7)
  assert.equal(byName.get('space dir2').type, 'dir')
  assert.equal(byName.get('semi;colon.txt').bytes, 1)
  assert.equal(byName.get('back`tick.txt').bytes, 1)

  // Symlink: name and target split on ' -> '.
  const link = byName.get('链接')
  assert.equal(link.type, 'link')
  assert.equal(link.name, '链接')
  assert.equal(link.linkTarget, '中文文件名.txt')
  assert.equal(link.mode, 'lrwxrwxrwx')

  // Hidden files are listed (showHidden is the caller's choice) and flagged.
  const hidden = byName.get('.hidden')
  assert.equal(hidden.hidden, true)
  assert.equal(hidden.type, 'file')

  // Empty file: zero bytes, still an entry.
  assert.equal(byName.get('empty.txt').bytes, 0)
  assert.equal(byName.get('empty.txt').size, '0 B')

  // A directory listing's entries carry no absolute path.
  assert.equal(entries.every(entry => entry.path === ''), true)
})

await check('parseLsOutput handles a single symlink argument and CRLF', () => {
  const entries = parseLsOutput(LS_SDCARD_SYMLINK)
  assert.equal(entries.length, 1)
  // The echoed absolute path is split into a basename plus the full path.
  assert.equal(entries[0].name, 'sdcard')
  assert.equal(entries[0].path, '/sdcard')
  assert.equal(entries[0].type, 'link')
  assert.equal(entries[0].linkTarget, '/storage/self/primary')
  assert.equal(entries[0].mode, 'lrw-r--r--')

  // adb shell emits CRLF; the parser must not keep the CR in the name.
  const crlf = parseLsOutput('total 8\r\n-rw-rw---- 1 u0_a45 media_rw 5 2026-12-07 17:30 a.txt\r\n')
  assert.equal(crlf.length, 1)
  assert.equal(crlf[0].name, 'a.txt')
  assert.equal(crlf[0].bytes, 5)

  // A single file argument is echoed as its full path.
  const single = parseLsOutput('-rw-rw---- 1 u0_a45 media_rw 1 2026-12-07 17:30 /sdcard/forge-fixt/plain.txt\n')
  assert.equal(single.length, 1)
  assert.equal(single[0].name, 'plain.txt')
  assert.equal(single[0].path, '/sdcard/forge-fixt/plain.txt')
})

await check('parseLsOutput ignores diagnostics and tolerates GNU time shapes', () => {
  // stderr text must never become a file named "ls: …".
  assert.equal(parseLsOutput(LS_PERMISSION_DENIED).length, 0)
  assert.equal(parseLsOutput('').length, 0)
  assert.equal(parseLsOutput(undefined).length, 0)

  const recent = parseLsOutput('-rw-r--r-- 1 root root 1234 Nov 18 16:57 report.txt\n')
  assert.equal(recent[0].mtime, '11-18 16:57')
  assert.equal(recent[0].mtimeMs, 0)

  const old = parseLsOutput('-rw-r--r-- 1 root root 1234 Nov 18  2024 old.txt\n')
  assert.equal(old[0].mtime, '2024-11-18 00:00')
  assert.equal(old[0].mtimeMs, Date.UTC(2024, 10, 18))

  // A device node carries "major, minor" where a regular file has a size.
  const device = parseLsOutput('crw-rw---- 1 root root 10, 237 2026-11-11 16:07 /dev/null\n')
  assert.equal(device[0].type, 'other')
  assert.equal(device[0].name, 'null')
})

await check('parseDfOutput reads real df -k output', () => {
  assert.deepEqual(parseDfOutput(DF_SDCARD), { totalKb: 132023748, usedKb: 6515868, freeKb: 118780712 })
  assert.deepEqual(parseDfOutput(DF_DATA), { totalKb: 132023748, usedKb: 6515868, freeKb: 118780712 })
  // A header without a data row (df failed on the path) is not a filesystem.
  assert.deepEqual(parseDfOutput('Filesystem     1K-blocks Used Available Use% Mounted on\n'), {
    totalKb: 0,
    usedKb: 0,
    freeKb: 0,
  })
  assert.deepEqual(parseDfOutput("df: '/nope': No such file or directory\n"), { totalKb: 0, usedKb: 0, freeKb: 0 })
  assert.deepEqual(parseDfOutput(''), { totalKb: 0, usedKb: 0, freeKb: 0 })
})

await check('normalizeDevicePath canonicalises and rejects unsafe paths', () => {
  const good = normalizeDevicePath('/sdcard/')
  assert.equal(good.ok, true)
  assert.equal(good.path, '/sdcard')
  assert.equal(good.message, '')

  assert.equal(normalizeDevicePath('/sdcard//Download///').path, '/sdcard/Download')
  assert.equal(normalizeDevicePath('/sdcard/./a/../b').path, '/sdcard/b')
  // `..` never climbs above the root.
  assert.equal(normalizeDevicePath('/../../etc').path, '/etc')
  assert.equal(normalizeDevicePath('/').path, '/')
  assert.equal(normalizeDevicePath('  /sdcard/a  ').path, '/sdcard/a')
  // A trailing slash on the root stays the root.
  assert.equal(normalizeDevicePath('//').path, '/')

  const relative = normalizeDevicePath('sdcard/Download')
  assert.equal(relative.ok, false)
  assert.match(relative.message, /绝对路径/)

  assert.equal(normalizeDevicePath('./sdcard').ok, false)
  assert.equal(normalizeDevicePath('').ok, false)
  assert.equal(normalizeDevicePath('   ').ok, false)
  assert.equal(normalizeDevicePath(undefined).ok, false)
  assert.equal(normalizeDevicePath(null).ok, false)
  assert.equal(normalizeDevicePath(42).ok, false)

  const nul = normalizeDevicePath('/sdcard/a\u0000b')
  assert.equal(nul.ok, false)
  assert.match(nul.message, /控制字符/)

  const newline = normalizeDevicePath('/sdcard/a\nrm -rf /')
  assert.equal(newline.ok, false)
  assert.match(newline.message, /控制字符/)

  const tooLong = normalizeDevicePath(`/sdcard/${'a'.repeat(5_000)}`)
  assert.equal(tooLong.ok, false)
  assert.match(tooLong.message, /太长/)
})

await check('isSafeChild only accepts a strictly contained path', () => {
  assert.equal(isSafeChild('/sdcard', '/sdcard/Download'), true)
  assert.equal(isSafeChild('/sdcard', '/sdcard/Download/file.txt'), true)
  assert.equal(isSafeChild('/sdcard', '/sdcard/./a/../b'), true)
  assert.equal(isSafeChild('/sdcard', '/sdcard'), false)
  assert.equal(isSafeChild('/sdcard', '/sdcard/..'), false)
  // The classic prefix trap: /sdcard2 is not under /sdcard.
  assert.equal(isSafeChild('/sdcard', '/sdcard2/x'), false)
  assert.equal(isSafeChild('/sdcard', '/data/x'), false)
  assert.equal(isSafeChild('/sdcard', 'relative/x'), false)
  assert.equal(isSafeChild('/', '/sdcard'), true)
  assert.equal(isSafeChild('/', '/'), false)
  assert.equal(isSafeChild('', '/sdcard'), false)
})

await check('quoteShellArg neutralises filenames the device shell would run', () => {
  assert.equal(quoteShellArg('/sdcard/plain.txt'), "'/sdcard/plain.txt'")
  assert.equal(quoteShellArg('/sdcard/hello world.txt'), "'/sdcard/hello world.txt'")
  assert.equal(quoteShellArg('/sdcard/a; rm -rf /'), "'/sdcard/a; rm -rf /'")
  assert.equal(quoteShellArg('/sdcard/$(id)'), "'/sdcard/$(id)'")
  // A literal single quote closes, escapes and reopens: 'it'\''s'
  assert.equal(quoteShellArg("/sdcard/it's.txt"), "'/sdcard/it'\\''s.txt'")
})

await check('describeAdbFailure translates the device diagnostics we saw', () => {
  assert.match(describeAdbFailure('ls: /sdcard/x: No such file or directory', '/sdcard/x'), /找不到/)
  assert.match(describeAdbFailure('ls: /data/misc/vpn: Permission denied', '/data/misc/vpn'), /没有权限/)
  assert.match(describeAdbFailure('rm: /sdcard/d: Is a directory', '/sdcard/d'), /是目录/)
  assert.match(describeAdbFailure("mkdir: '/sdcard/x': File exists", '/sdcard/x'), /已经存在/)
  assert.match(describeAdbFailure('mount: /system: Read-only file system', '/system/x'), /只读/)
  assert.match(
    describeAdbFailure("adb: error: failed to create directory 'D:\\a\\x\\': Illegal byte sequence"),
    /Windows/,
  )
  // The device's own words are always kept.
  assert.match(describeAdbFailure('ls: /sdcard/x: No such file or directory', '/sdcard/x'), /No such file/)
  assert.match(describeAdbFailure('', '/sdcard/x'), /没有返回任何信息/)
})

/* ------------------------------------------------------------- list / stat */

await check('list() sends quoted argv, sorts dirs first and reports space', async () => {
  const fake = createFakeAdb({
    shell: argv => (argv[0] === 'df' ? okResult(DF_SDCARD) : okResult(LS_REAL)),
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'list-tmp') })
  const result = await files.list({ serial: 'SERIAL-1', path: '/sdcard' })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.path, '/sdcard')
  assert.equal(result.parent, '/')
  assert.equal(result.count, 24)
  assert.equal(result.entries.length, 24)
  // Directories first, then the rest — no mixed ordering.
  const types = result.entries.map(entry => entry.type)
  const firstNonDir = types.findIndex(type => type !== 'dir')
  assert.ok(firstNonDir > 0, 'the fixture has directories')
  assert.equal(types.slice(firstNonDir).includes('dir'), false, 'no directory may follow a file')
  assert.equal(firstNonDir, 12)
  assert.equal(types.slice(0, firstNonDir).every(type => type === 'dir'), true)
  const names = result.entries.map(entry => entry.name)
  assert.equal(names.includes('链接'), true)
  assert.equal(names.includes('中文文件名.txt'), true)
  // Each child carries its full device path, so a UI never joins paths itself.
  assert.equal(result.entries.every(entry => entry.path.startsWith('/sdcard/')), true)
  assert.equal(result.entries.find(entry => entry.name === '中文文件名.txt').path, '/sdcard/中文文件名.txt')
  // Within the directory group the order is by name, not by the ls order.
  const dirNames = result.entries.filter(entry => entry.type === 'dir').map(entry => entry.name)
  assert.deepEqual(dirNames, [...dirNames].sort((left, right) => left.localeCompare(right, undefined, { numeric: true })))

  // argv shape: the path is one element, quoted, because adb joins with spaces.
  assert.deepEqual(shellCalls(fake, 'ls')[0].argv, ['ls', '-la', "'/sdcard'"])
  assert.deepEqual(shellCalls(fake, 'df')[0].argv, ['df', '-k', "'/sdcard'"])

  assert.equal(result.space.ok, true)
  assert.equal(result.space.totalKb, 132023748)
  assert.match(result.space.message, /剩余/)
  assert.match(result.message, /24 个条目/)
})

await check('list() retries with -H when the path is a symlink to a directory', async () => {
  const fake = createFakeAdb({
    shell: argv => {
      if (argv[0] === 'df') return okResult(DF_SDCARD)
      if (argv[1] === '-laH') return okResult(LS_REAL)
      return okResult(LS_SDCARD_SYMLINK)
    },
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'link-tmp') })
  const result = await files.list({ serial: 'SERIAL-1', path: '/sdcard' })

  assert.equal(result.ok, true, result.message)
  // The `-laH` retry lists the same directory, so the count is unchanged.
  assert.equal(result.count, 24)
  assert.deepEqual(shellCalls(fake, 'ls').map(call => call.argv), [
    ['ls', '-la', "'/sdcard'"],
    ['ls', '-laH', "'/sdcard'"],
  ])
})

await check('list() maps a permission failure to a Chinese message with the adb text', async () => {
  const fake = createFakeAdb({
    shell: argv => (argv[0] === 'df' ? failResult("df: '/data/misc/vpn': Permission denied") : failResult(LS_PERMISSION_DENIED.trim())),
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'deny-tmp') })
  const result = await files.list({ serial: 'SERIAL-1', path: '/data/misc/vpn' })

  assert.equal(result.ok, false)
  assert.deepEqual(result.entries, [])
  assert.equal(result.count, 0)
  assert.match(result.message, /列不出/)
  assert.match(result.message, /没有权限/)
  assert.match(result.message, /Permission denied/)
  assert.equal(result.space.ok, false)
  assert.match(result.space.message, /没有权限|找不到/)
})

await check('list() refuses a file path and filters hidden entries', async () => {
  const fileFake = createFakeAdb({
    shell: argv => (argv[0] === 'df'
      ? okResult(DF_SDCARD)
      : okResult('-rw-rw---- 1 u0_a45 media_rw 7 2026-12-07 17:30 /sdcard/hello.txt\n')),
  })
  const files = createFiles({ adb: fileFake, logger, tempDir: path.join(sandbox, 'file-tmp') })
  const fileResult = await files.list({ serial: 'SERIAL-1', path: '/sdcard/hello.txt' })
  assert.equal(fileResult.ok, false)
  assert.match(fileResult.message, /是文件，不是目录/)

  const dirFake = createFakeAdb({ shell: argv => (argv[0] === 'df' ? okResult(DF_SDCARD) : okResult(LS_REAL)) })
  const dirFiles = createFiles({ adb: dirFake, logger, tempDir: path.join(sandbox, 'hidden-tmp') })
  const visible = await dirFiles.list({ serial: 'SERIAL-1', path: '/sdcard', showHidden: false })
  assert.equal(visible.ok, true, visible.message)
  assert.equal(visible.count, 22)
  assert.equal(visible.entries.some(entry => entry.name === '.hidden'), false)
  assert.equal(visible.hiddenCount, 2)
  assert.match(visible.message, /已隐藏 2 个隐藏条目/)
})

await check('list() explains a directory it cannot follow', async () => {
  const fake = createFakeAdb({
    shell: argv => {
      if (argv[0] === 'df') return okResult(DF_SDCARD)
      if (argv[1] === '-laH') return failResult('ls: /storage/self/primary: Permission denied')
      return okResult(LS_SDCARD_SYMLINK)
    },
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'link-deny-tmp') })
  const result = await files.list({ serial: 'SERIAL-1', path: '/sdcard' })
  assert.equal(result.ok, false)
  assert.match(result.message, /链接/)
  assert.match(result.message, /\/storage\/self\/primary/)
})

await check('list() without a device says what to pass', async () => {
  const fake = createFakeAdb()
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'nodev-tmp') })
  const result = await files.list({})
  assert.equal(result.ok, false)
  assert.match(result.message, /没有指定设备/)
  assert.equal(fake.calls.length, 0)
})

await check('stat() reads one entry and names it after the path', async () => {
  const fake = createFakeAdb({
    shell: () => okResult('-rw-rw---- 1 u0_a45 media_rw 1 2026-12-07 17:30 /sdcard/forge-fixt/plain.txt\n'),
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'stat-tmp') })
  const result = await files.stat({ serial: 'SERIAL-1', path: '/sdcard/forge-fixt/plain.txt' })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.entry.name, 'plain.txt')
  assert.equal(result.entry.path, '/sdcard/forge-fixt/plain.txt')
  assert.equal(result.entry.type, 'file')
  assert.equal(result.entry.bytes, 1)
  assert.match(result.message, /文件/)
  assert.match(result.message, /2026-12-07 17:30/)
  assert.deepEqual(shellCalls(fake, 'ls')[0].argv, ['ls', '-ld', "'/sdcard/forge-fixt/plain.txt'"])

  const missing = createFiles({
    adb: createFakeAdb({ shell: () => failResult('ls: /sdcard/nope: No such file or directory') }),
    logger,
    tempDir: path.join(sandbox, 'stat-missing-tmp'),
  })
  const missingResult = await missing.stat({ serial: 'SERIAL-1', path: '/sdcard/nope' })
  assert.equal(missingResult.ok, false)
  assert.equal(missingResult.entry, null)
  assert.match(missingResult.message, /找不到/)
})

await check('stat() of a symlink keeps the link target', async () => {
  const fake = createFakeAdb({ shell: () => okResult('lrw-r--r-- 1 root root 21 2026-04-08 19:10 /sdcard -> /storage/self/primary\n') })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'stat-link-tmp') })
  const result = await files.stat({ serial: 'SERIAL-1', path: '/sdcard' })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.entry.type, 'link')
  assert.equal(result.entry.linkTarget, '/storage/self/primary')
  assert.match(result.message, /链接/)
})

/* ---------------------------------------------------------------- mkdir */

await check('mkdir() creates a missing directory with a quoted argv', async () => {
  const fake = createFakeAdb({
    shell: argv => (argv[0] === 'mkdir' ? okResult() : failResult('ls: /sdcard/new dir: No such file or directory')),
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'mkdir-tmp') })
  const result = await files.mkdir({ serial: 'SERIAL-1', path: '/sdcard/new dir/' })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.created, true)
  assert.equal(result.path, '/sdcard/new dir')
  assert.deepEqual(shellCalls(fake, 'mkdir')[0].argv, ['mkdir', '-p', "'/sdcard/new dir'"])
  assert.match(result.message, /已创建目录/)
})

await check('mkdir() reports an existing directory without recreating it', async () => {
  const fake = createFakeAdb({ shell: () => okResult(lsLongLine('/sdcard/DCIM', { type: 'dir', bytes: 4096 })) })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'mkdir-exists-tmp') })
  const result = await files.mkdir({ serial: 'SERIAL-1', path: '/sdcard/DCIM' })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.created, false)
  assert.equal(shellCalls(fake, 'mkdir').length, 0)
  assert.match(result.message, /已经存在/)
})

await check('mkdir() refuses to shadow a file and maps a device failure', async () => {
  const fileFake = createFakeAdb({ shell: () => okResult(lsLongLine('/sdcard/x.txt')) })
  const fileFiles = createFiles({ adb: fileFake, logger, tempDir: path.join(sandbox, 'mkdir-file-tmp') })
  const fileResult = await fileFiles.mkdir({ serial: 'SERIAL-1', path: '/sdcard/x.txt' })
  assert.equal(fileResult.ok, false)
  assert.match(fileResult.message, /不是目录/)
  assert.equal(shellCalls(fileFake, 'mkdir').length, 0)

  const denyFake = createFakeAdb({
    shell: argv => (argv[0] === 'mkdir'
      ? failResult("mkdir: '/system/x': Read-only file system")
      : failResult('ls: /system/x: No such file or directory')),
  })
  const denyFiles = createFiles({ adb: denyFake, logger, tempDir: path.join(sandbox, 'mkdir-deny-tmp') })
  const denyResult = await denyFiles.mkdir({ serial: 'SERIAL-1', path: '/system/x' })
  assert.equal(denyResult.ok, false)
  assert.match(denyResult.message, /建目录失败/)
  assert.match(denyResult.message, /只读/)
})

/* ---------------------------------------------------------------- remove */

await check('remove() refuses storage roots without touching the device', async () => {
  const fake = createFakeAdb()
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'remove-root-tmp') })
  const roots = ['/', '/sdcard', '/sdcard/', '/storage', '/storage/emulated/0', '/storage/self', '/system', '/data']
  for (const root of roots) {
    const result = await files.remove({ serial: 'SERIAL-1', path: root, recursive: true })
    assert.equal(result.ok, false, `expected refusal for ${root}`)
    assert.match(result.message, /拒绝删除/)
  }
  assert.equal(fake.calls.length, 0, 'refusals must not run rm on the device')
})

await check('remove() deletes a file and only uses -rf when asked', async () => {
  const fake = createFakeAdb({
    shell: argv => (argv[0] === 'ls' ? okResult(lsLongLine('/sdcard/Download/a.txt')) : okResult()),
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'remove-tmp') })

  const single = await files.remove({ serial: 'SERIAL-1', path: '/sdcard/Download/a.txt' })
  assert.equal(single.ok, true, single.message)
  assert.deepEqual(shellCalls(fake, 'rm')[0].argv, ['rm', '-f', "'/sdcard/Download/a.txt'"])
  assert.match(single.message, /已删除/)

  const deep = await files.remove({ serial: 'SERIAL-1', path: '/sdcard/Download/dir', recursive: true })
  assert.equal(deep.ok, true, deep.message)
  assert.deepEqual(shellCalls(fake, 'rm')[1].argv, ['rm', '-rf', "'/sdcard/Download/dir'"])
  assert.match(deep.message, /已递归删除/)
})

await check('remove() explains that a directory needs recursive', async () => {
  const fake = createFakeAdb({
    shell: argv => {
      if (argv[0] === 'ls') return okResult(lsLongLine('/sdcard/d', { type: 'dir' }))
      return argv[0] === 'rm' ? failResult('rm: /sdcard/d: Is a directory') : okResult()
    },
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'remove-dir-tmp') })
  const result = await files.remove({ serial: 'SERIAL-1', path: '/sdcard/d' })
  assert.equal(result.ok, false)
  assert.match(result.message, /recursive/)
})

await check('remove() reports a missing path instead of claiming success', async () => {
  const fake = createFakeAdb({
    shell: argv => (argv[0] === 'ls' ? failResult('ls: /sdcard/nope: No such file or directory') : okResult()),
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'remove-missing-tmp') })
  const result = await files.remove({ serial: 'SERIAL-1', path: '/sdcard/nope' })
  assert.equal(result.ok, false)
  assert.match(result.message, /找不到/)
  assert.equal(shellCalls(fake, 'rm').length, 0, 'nothing to remove, no rm call')
})

/* ---------------------------------------------------------------- rename */

await check('rename() moves a path after checking the destination', async () => {
  const fake = createFakeAdb({
    shell: argv => {
      if (argv[0] === 'mv') return okResult()
      if (argv[2] === "'/sdcard/b.txt'") return failResult('ls: /sdcard/b.txt: No such file or directory')
      return okResult()
    },
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'rename-tmp') })
  const result = await files.rename({ serial: 'SERIAL-1', from: '/sdcard/a.txt', to: '/sdcard/b.txt' })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.from, '/sdcard/a.txt')
  assert.equal(result.to, '/sdcard/b.txt')
  assert.deepEqual(shellCalls(fake, 'mv')[0].argv, ['mv', "'/sdcard/a.txt'", "'/sdcard/b.txt'"])
  assert.match(result.message, /已重命名/)
})

await check('rename() refuses an existing destination unless overwrite is set', async () => {
  const target = lsLongLine('/sdcard/b.txt', { bytes: 3 })
  const fake = createFakeAdb({ shell: argv => (argv[0] === 'mv' ? okResult() : okResult(target)) })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'rename-exists-tmp') })

  const refused = await files.rename({ serial: 'SERIAL-1', from: '/sdcard/a.txt', to: '/sdcard/b.txt' })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /已经存在/)
  assert.equal(shellCalls(fake, 'mv').length, 0)

  const overwritten = await files.rename({
    serial: 'SERIAL-1',
    from: '/sdcard/a.txt',
    to: '/sdcard/b.txt',
    overwrite: true,
  })
  assert.equal(overwritten.ok, true, overwritten.message)
  assert.equal(shellCalls(fake, 'mv').length, 1)
})

await check('rename() refuses to move into an existing directory and maps mv errors', async () => {
  const dirFake = createFakeAdb({ shell: () => okResult(lsLongLine('/sdcard/b.txt', { type: 'dir', bytes: 4096 })) })
  const dirFiles = createFiles({ adb: dirFake, logger, tempDir: path.join(sandbox, 'rename-dir-tmp') })
  const dirResult = await dirFiles.rename({ serial: 'SERIAL-1', from: '/sdcard/a.txt', to: '/sdcard/b.txt' })
  assert.equal(dirResult.ok, false)
  assert.match(dirResult.message, /目录/)
  assert.equal(shellCalls(dirFake, 'mv').length, 0)

  const failFake = createFakeAdb({
    shell: argv => (argv[0] === 'mv'
      ? failResult("mv: bad '/sdcard/nope.txt': No such file or directory")
      : failResult('ls: /sdcard/b.txt: No such file or directory')),
  })
  const failFiles = createFiles({ adb: failFake, logger, tempDir: path.join(sandbox, 'rename-fail-tmp') })
  const failResultValue = await failFiles.rename({ serial: 'SERIAL-1', from: '/sdcard/nope.txt', to: '/sdcard/b.txt' })
  assert.equal(failResultValue.ok, false)
  assert.match(failResultValue.message, /重命名失败/)
  assert.match(failResultValue.message, /找不到/)

  const same = await failFiles.rename({ serial: 'SERIAL-1', from: '/sdcard/a.txt', to: '/sdcard/a.txt' })
  assert.equal(same.ok, false)
  assert.match(same.message, /相同/)
})

/* ------------------------------------------------------------ pull / push */

await check('pull() creates the local parent and verifies the byte count', async () => {
  let wrote = ''
  const fake = createFakeAdb({
    shell: () => okResult(lsLongLine('/sdcard/Download/report.txt', { bytes: 11 })),
    run: (args, _options) => {
      if (args[0] !== 'pull') return okResult()
      wrote = args[2]
      writeFileSync(args[2], 'hello world')
      return okResult('', '/sdcard/Download/report.txt: 1 file pulled, 0 skipped.')
    },
  })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'pull-tmp') })
  const localPath = path.join(sandbox, 'pull-out', 'deep', 'nested', 'report.txt')
  const result = await files.pull({ serial: 'SERIAL-1', remote: '/sdcard/Download/report.txt', localPath })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.path, localPath)
  assert.equal(result.bytes, 11)
  assert.equal(wrote, localPath)
  assert.equal(existsSync(localPath), true)
  assert.equal(readFileSync(localPath, 'utf8'), 'hello world')
  assert.deepEqual(runCalls(fake, 'pull')[0].args, ['pull', '/sdcard/Download/report.txt', localPath])
  assert.deepEqual(shellCalls(fake, 'ls')[0].argv, ['ls', '-ld', "'/sdcard/Download/report.txt'"])
})

await check('pull() accepts an empty file and refuses a directory', async () => {
  const emptyFake = createFakeAdb({
    shell: () => okResult(lsLongLine('/sdcard/Download/empty.txt', { bytes: 0 })),
    run: args => {
      if (args[0] === 'pull') writeFileSync(args[2], '')
      return okResult()
    },
  })
  const emptyFiles = createFiles({ adb: emptyFake, logger, tempDir: path.join(sandbox, 'pull-empty-tmp') })
  const emptyPath = path.join(sandbox, 'pull-empty', 'empty.txt')
  const empty = await emptyFiles.pull({ serial: 'SERIAL-1', remote: '/sdcard/Download/empty.txt', localPath: emptyPath })
  assert.equal(empty.ok, true, empty.message)
  assert.equal(empty.bytes, 0)
  assert.equal(existsSync(emptyPath), true)

  const dirFake = createFakeAdb({ shell: () => okResult(lsLongLine('/sdcard/DCIM', { type: 'dir', bytes: 4096 })) })
  const dirFiles = createFiles({ adb: dirFake, logger, tempDir: path.join(sandbox, 'pull-dir-tmp') })
  const dir = await dirFiles.pull({ serial: 'SERIAL-1', remote: '/sdcard/DCIM', localPath: path.join(sandbox, 'dcim') })
  assert.equal(dir.ok, false)
  assert.match(dir.message, /目录/)
  assert.match(dir.message, /Windows/)
  assert.equal(runCalls(dirFake, 'pull').length, 0)
})

await check('pull() catches a truncated transfer and a refused directory name', async () => {
  const shortFake = createFakeAdb({
    shell: () => okResult(lsLongLine('/sdcard/big.bin', { bytes: 100 })),
    run: args => {
      if (args[0] === 'pull') writeFileSync(args[2], 'only-a-few')
      return okResult()
    },
  })
  const shortFiles = createFiles({ adb: shortFake, logger, tempDir: path.join(sandbox, 'pull-short-tmp') })
  const short = await shortFiles.pull({
    serial: 'SERIAL-1',
    remote: '/sdcard/big.bin',
    localPath: path.join(sandbox, 'pull-short', 'big.bin'),
  })
  assert.equal(short.ok, false)
  assert.match(short.message, /下载不完整/)
  assert.match(short.message, /100/)

  const denyFake = createFakeAdb({
    shell: () => okResult(lsLongLine('/sdcard/中文目录/x.txt', { bytes: 4 })),
    run: args => (args[0] === 'pull'
      ? failResult("adb: error: failed to create directory 'D:\\out\\中文目录\\': Illegal byte sequence")
      : okResult()),
  })
  const denyFiles = createFiles({ adb: denyFake, logger, tempDir: path.join(sandbox, 'pull-deny-tmp') })
  const deny = await denyFiles.pull({
    serial: 'SERIAL-1',
    remote: '/sdcard/中文目录/x.txt',
    localPath: path.join(sandbox, 'pull-deny', 'x.txt'),
  })
  assert.equal(deny.ok, false)
  assert.match(deny.message, /下载失败/)
  assert.match(deny.message, /Windows/)
})

await check('push() verifies the remote size and follows a directory destination', async () => {
  const localPath = path.join(sandbox, 'push-src.txt')
  writeFileSync(localPath, 'pushed content\n')
  const size = statSync(localPath).size

  const fileFake = createFakeAdb({ shell: () => okResult(lsLongLine('/sdcard/Download/push-src.txt', { bytes: size })) })
  const fileFiles = createFiles({ adb: fileFake, logger, tempDir: path.join(sandbox, 'push-tmp') })
  const pushed = await fileFiles.push({ serial: 'SERIAL-1', local: localPath, remotePath: '/sdcard/Download/push-src.txt' })
  assert.equal(pushed.ok, true, pushed.message)
  assert.equal(pushed.path, '/sdcard/Download/push-src.txt')
  assert.equal(pushed.bytes, size)
  assert.deepEqual(runCalls(fileFake, 'push')[0].args, ['push', localPath, '/sdcard/Download/push-src.txt'])
  assert.match(pushed.message, /已上传/)

  const dirFake = createFakeAdb({
    shell: argv => {
      if (argv[2] === "'/sdcard/Download'") return okResult(lsLongLine('/sdcard/Download', { type: 'dir', bytes: 4096 }))
      return okResult(lsLongLine(`/sdcard/Download/${path.basename(localPath)}`, { bytes: size }))
    },
  })
  const dirFiles = createFiles({ adb: dirFake, logger, tempDir: path.join(sandbox, 'push-dir-tmp') })
  const intoDir = await dirFiles.push({ serial: 'SERIAL-1', local: localPath, remotePath: '/sdcard/Download' })
  assert.equal(intoDir.ok, true, intoDir.message)
  assert.equal(intoDir.path, `/sdcard/Download/${path.basename(localPath)}`)
})

await check('push() refuses a missing or non-file local path and reports a bad remote', async () => {
  const fake = createFakeAdb()
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'push-bad-tmp') })

  const missing = await files.push({ serial: 'SERIAL-1', local: path.join(sandbox, 'nope.txt'), remotePath: '/sdcard/x' })
  assert.equal(missing.ok, false)
  assert.match(missing.message, /找不到要推送的文件/)

  const dir = await files.push({ serial: 'SERIAL-1', local: sandbox, remotePath: '/sdcard/x' })
  assert.equal(dir.ok, false)
  assert.match(dir.message, /只能推送单个文件/)

  assert.equal(runCalls(fake, 'push').length, 0)

  const localPath = path.join(sandbox, 'push-deny.txt')
  writeFileSync(localPath, 'x')
  const denyFake = createFakeAdb({ run: () => failResult('adb: error: failed to copy: remote Permission denied') })
  const denyFiles = createFiles({ adb: denyFake, logger, tempDir: path.join(sandbox, 'push-deny-tmp') })
  const deny = await denyFiles.push({ serial: 'SERIAL-1', local: localPath, remotePath: '/system/x.txt' })
  assert.equal(deny.ok, false)
  assert.match(deny.message, /上传失败/)
  assert.match(deny.message, /没有权限/)
})

await check('push() reports a size mismatch instead of claiming success', async () => {
  const localPath = path.join(sandbox, 'push-size.txt')
  writeFileSync(localPath, '0123456789')
  const fake = createFakeAdb({ shell: () => okResult(lsLongLine('/sdcard/push-size.txt', { bytes: 3 })) })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'push-size-tmp') })
  const result = await files.push({ serial: 'SERIAL-1', local: localPath, remotePath: '/sdcard/push-size.txt' })
  assert.equal(result.ok, false)
  assert.match(result.message, /上传不完整/)
})

/* ---------------------------------------------------------------- readText */

await check('readText() reads bytes through exec-out without shell quoting', async () => {
  const content = Buffer.from('hello\n世界\n')
  const fake = createFakeAdb({ run: () => ({ buffer: content }) })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'read-tmp') })
  const result = await files.readText({ serial: 'SERIAL-1', path: '/sdcard/hello world.txt' })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.text, 'hello\n世界\n')
  assert.equal(result.truncated, false)
  // exec-out runs without a device shell, so the path is a bare argv element.
  assert.deepEqual(runCalls(fake, 'exec-out')[0].args, ['exec-out', 'head', '-c', '200001', '/sdcard/hello world.txt'])
  assert.match(result.message, /读了/)
})

await check('readText() truncates at maxBytes exactly', async () => {
  const fake = createFakeAdb({ run: () => ({ buffer: Buffer.from('0123456789') }) })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'read-trunc-tmp') })
  const result = await files.readText({ serial: 'SERIAL-1', path: '/sdcard/a.txt', maxBytes: 5 })

  assert.equal(result.ok, true, result.message)
  assert.equal(result.truncated, true)
  assert.equal(result.text, '01234')
  assert.deepEqual(runCalls(fake, 'exec-out')[0].args, ['exec-out', 'head', '-c', '6', '/sdcard/a.txt'])
  assert.match(result.message, /只返回前/)

  // Exactly maxBytes is not truncated; one byte more is.
  const exact = createFakeAdb({ run: () => ({ buffer: Buffer.from('01234') }) })
  const exactFiles = createFiles({ adb: exact, logger, tempDir: path.join(sandbox, 'read-exact-tmp') })
  const exactResult = await exactFiles.readText({ serial: 'SERIAL-1', path: '/sdcard/a.txt', maxBytes: 5 })
  assert.equal(exactResult.truncated, false)
  assert.equal(exactResult.text, '01234')
})

await check('readText() rejects binary files and reports head errors', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const binaryFake = createFakeAdb({ run: () => ({ buffer: png }) })
  const binaryFiles = createFiles({ adb: binaryFake, logger, tempDir: path.join(sandbox, 'read-bin-tmp') })
  const binary = await binaryFiles.readText({ serial: 'SERIAL-1', path: '/sdcard/draft.png' })
  assert.equal(binary.ok, false)
  assert.equal(binary.text, '')
  assert.equal(binary.binary, true)
  assert.match(binary.message, /二进制/)

  const errorFake = createFakeAdb({
    run: () => ({ buffer: Buffer.from('head: /sdcard/nope.txt: No such file or directory\n') }),
  })
  const errorFiles = createFiles({ adb: errorFake, logger, tempDir: path.join(sandbox, 'read-err-tmp') })
  const missing = await errorFiles.readText({ serial: 'SERIAL-1', path: '/sdcard/nope.txt' })
  assert.equal(missing.ok, false)
  assert.match(missing.message, /找不到/)
  assert.match(missing.message, /No such file/)

  // exec-out exits 0 even for an error; it is the stdout text that tells.
  assert.equal(missing.message.includes('head:'), true)
})

await check('readText() honours cancellation and rejects a relative path', async () => {
  const fake = createFakeAdb({ run: () => ({ ok: false, cancelled: true, stdout: '', stderr: '' }) })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'read-cancel-tmp') })
  const cancelled = await files.readText({ serial: 'SERIAL-1', path: '/sdcard/a.txt' })
  assert.equal(cancelled.ok, false)
  assert.match(cancelled.message, /取消/)

  const relative = await files.readText({ serial: 'SERIAL-1', path: 'sdcard/a.txt' })
  assert.equal(relative.ok, false)
  assert.match(relative.message, /绝对路径/)
  assert.equal(runCalls(fake, 'exec-out').length, 1)
})

/* ------------------------------------------------------- space / temp / dispose */

await check('space() parses df and explains a failure', async () => {
  const fake = createFakeAdb({ shell: () => okResult(DF_SDCARD) })
  const files = createFiles({ adb: fake, logger, tempDir: path.join(sandbox, 'space-tmp') })
  const result = await files.space({ serial: 'SERIAL-1', path: '/sdcard' })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.totalKb, 132023748)
  assert.equal(result.usedKb, 6515868)
  assert.equal(result.freeKb, 118780712)
  assert.match(result.message, /剩余/)
  assert.deepEqual(shellCalls(fake, 'df')[0].argv, ['df', '-k', "'/sdcard'"])

  const failFake = createFakeAdb({ shell: () => failResult("df: '/nope': No such file or directory") })
  const failFiles = createFiles({ adb: failFake, logger, tempDir: path.join(sandbox, 'space-fail-tmp') })
  const failed = await failFiles.space({ serial: 'SERIAL-1', path: '/nope' })
  assert.equal(failed.ok, false)
  assert.equal(failed.totalKb, 0)
  assert.match(failed.message, /找不到/)
})

await check('pullToTemp() downloads under tempDir and cleanup() removes the file', async () => {
  const tempRoot = path.join(sandbox, 'downloads')
  const fake = createFakeAdb({
    shell: () => okResult(lsLongLine('/sdcard/Download/report.txt', { bytes: 6 })),
    run: args => {
      if (args[0] === 'pull') writeFileSync(args[2], 'report')
      return okResult()
    },
  })
  const files = createFiles({ adb: fake, logger, tempDir: tempRoot })
  const temp = await files.pullToTemp({ serial: 'SERIAL-1', remote: '/sdcard/Download/report.txt', nameHint: '报表.txt' })

  assert.equal(temp.ok, true, temp.message)
  assert.equal(temp.bytes, 6)
  assert.equal(temp.remote, '/sdcard/Download/report.txt')
  assert.equal(existsSync(temp.path), true)
  assert.equal(temp.path.startsWith(tempRoot), true)
  assert.match(path.basename(temp.path), /报表\.txt$/)
  assert.equal(typeof temp.cleanup, 'function')

  temp.cleanup()
  assert.equal(existsSync(temp.path), false)

  files.dispose()
  assert.equal(existsSync(tempRoot), false)
})

await check('pullToTemp() always returns a cleanup function and dispose() is idempotent', async () => {
  const tempRoot = path.join(sandbox, 'downloads-fail')
  const fake = createFakeAdb({
    shell: () => failResult('ls: /sdcard/nope: No such file or directory'),
  })
  const files = createFiles({ adb: fake, logger, tempDir: tempRoot })
  const temp = await files.pullToTemp({ serial: 'SERIAL-1', remote: '/sdcard/nope.txt' })
  assert.equal(temp.ok, false)
  assert.equal(typeof temp.cleanup, 'function')
  temp.cleanup()
  files.dispose()
  files.dispose()
  assert.equal(existsSync(tempRoot), false)

  // Path traversal in a name hint cannot escape the temp directory.
  const evilFake = createFakeAdb({
    shell: () => okResult(lsLongLine('/sdcard/a.txt', { bytes: 1 })),
    run: args => {
      if (args[0] === 'pull') writeFileSync(args[2], 'a')
      return okResult()
    },
  })
  const evilFiles = createFiles({ adb: evilFake, logger, tempDir: path.join(sandbox, 'downloads-evil') })
  const evil = await evilFiles.pullToTemp({ serial: 'SERIAL-1', remote: '/sdcard/a.txt', nameHint: '../../escape.txt' })
  assert.equal(evil.ok, true, evil.message)
  // The file stays one level below the temp root: no traversal out of it.
  const evilRoot = path.join(sandbox, 'downloads-evil')
  const relative = path.relative(evilRoot, evil.path)
  assert.equal(relative.startsWith('..'), false)
  assert.equal(path.isAbsolute(relative), false)
  assert.equal(relative.split(path.sep).length, 2, `unexpected depth: ${relative}`)
  evil.cleanup()
  evilFiles.dispose()
})

await check('an unavailable adb becomes a message, never a rejection', async () => {
  const throwingAdb = {
    async shell() {
      throw new Error('没有找到 adb：请先在「安卓工坊 → 设置」里指定 Android SDK 或 adb 路径。')
    },
    async run() {
      throw new Error('没有找到 adb：请先在「安卓工坊 → 设置」里指定 Android SDK 或 adb 路径。')
    },
  }
  const files = createFiles({ adb: throwingAdb, logger, tempDir: path.join(sandbox, 'no-adb-tmp') })
  const listed = await files.list({ serial: 'SERIAL-1', path: '/sdcard' })
  assert.equal(listed.ok, false)
  assert.match(listed.message, /adb/)
  const read = await files.readText({ serial: 'SERIAL-1', path: '/sdcard/a.txt' })
  assert.equal(read.ok, false)
  assert.match(read.message, /adb/)
})

/* ------------------------------------------------------- real device (gated) */

if (process.env.FORGE_FILES_E2E !== '1') {
  skipLine('E2E: list/mkdir/push/pull/readText/rename/remove on a real device', 'set FORGE_FILES_E2E=1 to run')
} else {
  const { createAdb } = await import('../packages/core/lib/adb.js')
  const { createEnvironment } = await import('../packages/core/lib/env.js')
  const { createSettings } = await import('../packages/core/lib/settings.js')

  const env = createEnvironment({ settings: createSettings({ filePath: path.join(sandbox, 'e2e-settings.json'), logger }), logger })
  let adbPath = ''
  try {
    const report = await env.probe()
    adbPath = report?.tools?.adb ?? ''
  } catch {
    adbPath = ''
  }

  /** First online device, preferring an explicit serial. */
  async function pickDevice() {
    if (adbPath === '') return { serial: '', reason: '本机没有可用的 adb' }
    const adb = createAdb({ adbPath: () => adbPath, logger })
    const wanted = String(process.env.FORGE_FILES_SERIAL ?? '').trim()
    const listed = await adb.devices()
    if (listed.ok !== true) return { serial: '', reason: `adb devices 失败：${listed.error}` }
    const online = listed.rows.filter(row => row.state === 'device')
    if (wanted !== '') {
      return online.some(row => row.serial === wanted) ? { serial: wanted } : { serial: '', reason: `设备 ${wanted} 不在线` }
    }
    const chosen = online.find(row => row.serial === 'emulator-5554') ?? online[0]
    return chosen === undefined ? { serial: '', reason: 'adb devices 里没有在线设备' } : { serial: chosen.serial }
  }

  const device = await pickDevice()
  if (device.serial === '') {
    for (const name of [
      'E2E: list /sdcard',
      'E2E: mkdir + push + pull + readText + rename + remove + quoted names',
    ]) {
      skipLine(name, device.reason)
    }
  } else {
    process.stdout.write(`      设备：${device.serial}\n`)
    const serial = device.serial
    const adb = createAdb({ adbPath: () => adbPath, logger })
    const files = createFiles({ adb, logger, tempDir: path.join(sandbox, 'e2e-downloads') })
    const startedAt = Date.now()
    const remoteDir = `/sdcard/forge-files-e2e-${Date.now().toString(36)}`
    const localFile = path.join(sandbox, 'e2e-upload.txt')
    const localBack = path.join(sandbox, 'e2e-back', 'e2e-upload.txt')
    const content = 'forge files e2e\n中文内容\nline three\n'
    writeFileSync(localFile, content)

    try {
      await check('E2E: list /sdcard', async () => {
        const listing = await files.list({ serial, path: '/sdcard' })
        assert.equal(listing.ok, true, listing.message)
        assert.equal(listing.count > 0, true, 'the sdcard is never empty on this device')
        assert.equal(listing.space.ok, true, listing.space.message)
        assert.equal(listing.space.totalKb > 0, true)
        assert.equal(listing.entries.every(entry => entry.name !== ''), true)
        // /sdcard is a symlink here: the -laH retry is what makes this work.
        assert.equal(listing.entries.some(entry => entry.name === 'Android' || entry.name === 'Download'), true)
      })

      await check('E2E: mkdir + push + pull + readText + rename + remove + quoted names', async () => {
        const created = await files.mkdir({ serial, path: remoteDir })
        assert.equal(created.ok, true, created.message)
        assert.equal(created.created, true)

        const again = await files.mkdir({ serial, path: remoteDir })
        assert.equal(again.ok, true, again.message)
        assert.equal(again.created, false)

        const pushed = await files.push({ serial, local: localFile, remotePath: `${remoteDir}/e2e-upload.txt` })
        assert.equal(pushed.ok, true, pushed.message)
        assert.equal(pushed.bytes, statSync(localFile).size)

        const pulled = await files.pull({ serial, remote: `${remoteDir}/e2e-upload.txt`, localPath: localBack })
        assert.equal(pulled.ok, true, pulled.message)
        assert.equal(pulled.bytes, statSync(localFile).size)
        assert.equal(readFileSync(localBack, 'utf8'), content)

        const text = await files.readText({ serial, path: `${remoteDir}/e2e-upload.txt` })
        assert.equal(text.ok, true, text.message)
        assert.equal(text.text, content)
        assert.equal(text.truncated, false)

        const info = await files.stat({ serial, path: `${remoteDir}/e2e-upload.txt` })
        assert.equal(info.ok, true, info.message)
        assert.equal(info.entry.type, 'file')
        assert.equal(info.entry.bytes, statSync(localFile).size)

        const renamed = await files.rename({ serial, from: `${remoteDir}/e2e-upload.txt`, to: `${remoteDir}/e2e-moved.txt` })
        assert.equal(renamed.ok, true, renamed.message)

        const listing = await files.list({ serial, path: remoteDir })
        assert.equal(listing.ok, true, listing.message)
        assert.equal(listing.entries.some(entry => entry.name === 'e2e-moved.txt'), true)

        const temp = await files.pullToTemp({ serial, remote: `${remoteDir}/e2e-moved.txt`, nameHint: 'e2e.txt' })
        assert.equal(temp.ok, true, temp.message)
        assert.equal(readFileSync(temp.path, 'utf8'), content)
        temp.cleanup()

        // Names that have to survive the device shell: a space, a single quote,
        // a semicolon and Chinese characters. `adb shell` joins argv with
        // spaces, so this only works because the module quotes each path.
        const trickyName = "it's 带 空格;名.txt"
        const trickyContent = 'tricky content\n'
        const trickyLocal = path.join(sandbox, trickyName)
        writeFileSync(trickyLocal, trickyContent)

        const trickyPush = await files.push({ serial, local: trickyLocal, remotePath: `${remoteDir}/${trickyName}` })
        assert.equal(trickyPush.ok, true, trickyPush.message)
        assert.equal(trickyPush.path, `${remoteDir}/${trickyName}`)

        const trickyList = await files.list({ serial, path: remoteDir })
        assert.equal(trickyList.ok, true, trickyList.message)
        const trickyEntry = trickyList.entries.find(entry => entry.name === trickyName)
        assert.ok(trickyEntry !== undefined, `listing lost the tricky name: ${trickyList.entries.map(entry => entry.name).join(', ')}`)
        assert.equal(trickyEntry.path, `${remoteDir}/${trickyName}`)

        const trickyStat = await files.stat({ serial, path: `${remoteDir}/${trickyName}` })
        assert.equal(trickyStat.ok, true, trickyStat.message)
        assert.equal(trickyStat.entry.bytes, statSync(trickyLocal).size)

        const trickyRead = await files.readText({ serial, path: `${remoteDir}/${trickyName}` })
        assert.equal(trickyRead.ok, true, trickyRead.message)
        assert.equal(trickyRead.text, trickyContent)

        const trickyBack = path.join(sandbox, 'e2e-back', trickyName)
        const trickyPull = await files.pull({ serial, remote: `${remoteDir}/${trickyName}`, localPath: trickyBack })
        assert.equal(trickyPull.ok, true, trickyPull.message)
        assert.equal(readFileSync(trickyBack, 'utf8'), trickyContent)

        const trickyRemove = await files.remove({ serial, path: `${remoteDir}/${trickyName}` })
        assert.equal(trickyRemove.ok, true, trickyRemove.message)
        assert.equal((await files.stat({ serial, path: `${remoteDir}/${trickyName}` })).ok, false)

        const space = await files.space({ serial, path: '/sdcard' })
        assert.equal(space.ok, true, space.message)
        assert.equal(space.totalKb > 0, true)

        const removed = await files.remove({ serial, path: remoteDir, recursive: true })
        assert.equal(removed.ok, true, removed.message)

        const gone = await files.stat({ serial, path: remoteDir })
        assert.equal(gone.ok, false)

        const elapsed = Date.now() - startedAt
        assert.equal(elapsed < 30_000, true, `E2E took ${elapsed}ms`)
        process.stdout.write(`      E2E 用时 ${elapsed}ms\n`)
      })
    } finally {
      // Best-effort cleanup: a failed assertion must not leave the tree behind.
      await files.remove({ serial, path: remoteDir, recursive: true }).catch(() => undefined)
      files.dispose()
      try {
        rmSync(path.join(sandbox, 'e2e-back'), { recursive: true, force: true })
      } catch {
        /* nothing to clean */
      }
    }
  }
}

/* ------------------------------------------------------------------ report */

try {
  rmSync(sandbox, { recursive: true, force: true })
} catch {
  /* a leftover temp directory is not a test failure */
}

if (failures.length === 0) {
  process.stdout.write(`\nALL PASS (${passed} cases${skipped > 0 ? `, ${skipped} skipped` : ''})\n`)
  process.exit(0)
}
process.stdout.write(`\n${failures.length} FAILED, ${passed} passed, ${skipped} skipped\n`)
for (const failure of failures) process.stdout.write(`  - ${failure.name}\n`)
process.exit(1)


