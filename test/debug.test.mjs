/**
 * Debug module tests (`lib/debug.js`).
 *
 * Three layers:
 *  - pure helpers (`parseJdbPrompt`, `classifyJdbError`, `parsePidOutput`,
 *    `normalizeJdbCommand`, `parseCrashLog`) against the exact transcript shapes
 *    recorded from JDK 27 on this machine's emulator;
 *  - the facade with an injected `execImpl`/`spawnImpl`, which exercises the
 *    parts that talk to adb and to a jdb process: pid parsing both ways,
 *    debuggable detection both ways, forward port selection and dedupe, echo
 *    stripping, prompt/timeout handling (including a late reply that must not
 *    desynchronise the next command), the session cap, and the stop cleanup
 *    order;
 *  - a gated real session (`FORGE_DEBUG_E2E=1`): install a debuggable APK, start
 *    the app waiting for a debugger, attach, break, resume, inspect and clean up.
 *
 *   node `
 *     test/debug.test.mjs
 *
 * `FORGE_DEBUG_E2E=1` turns on the real-device case; it SKIPs with the exact
 * reason when there is no device, no debuggable APK, or the APK is not
 * debuggable on that device.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_OUTPUT_CHARS,
  MAX_SESSIONS,
  classifyJdbError,
  createDebugger,
  normalizeJdbCommand,
  parseCrashLog,
  parseJdbPrompt,
  parsePidOutput,
  crashReport,
} from '../packages/core/lib/debug.js'
import { createAdb } from '../packages/core/lib/adb.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createSettings } from '../packages/core/lib/settings.js'

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0
let skipped = 0
/** @type {Array<{ name: string, error: any }>} */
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

function skip(name, reason) {
  skipped += 1
  console.log(`SKIP ${name}（${reason}）`)
}

const logger = { debug: () => {}, warn: () => {} }

/** Sleep that keeps the test readable. */
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const WORKSPACE = path.resolve(PLUGIN_DIR, '..')
const SCRATCH = path.join(tmpdir(), 'dsh-android-forge')

/** A jdb binary that exists on disk, so `jdbExecutable()` resolves it. */
async function makeFakeJdk() {
  const home = await mkdtemp(path.join(tmpdir(), 'forge-jdk-'))
  const bin = path.join(home, 'bin')
  await mkdir(bin, { recursive: true })
  const suffix = process.platform === 'win32' ? 'jdb.exe' : 'jdb'
  await writeFile(path.join(bin, suffix), '', 'utf8')
  return home
}

const FAKE_JDK = await makeFakeJdk()

/** Settings stub pointing at the fake JDK. */
function fakeSettings(extra = {}) {
  return {
    get: () => ({
      paths: { javaHome: FAKE_JDK, adb: '' },
      debug: {},
      ...extra,
    }),
  }
}

/**
 * A fake adb facade answering from a small state machine.
 *
 * Every call is recorded with its argv and serial so a test can assert both
 * order (`forward --remove` after stdin end) and content (`pidof com.x`).
 */
function createFakeAdb(config = {}) {
  const calls = []
  /** @type {Map<string, string>} */
  const forwards = new Map()
  const state = {
    pid: config.pid ?? '4242',
    ps: config.ps ?? '',
    logcat: config.logcat ?? '',
    runAsOk: config.runAsOk !== false,
    dumpDebuggable: config.dumpDebuggable === true,
    dumpOk: config.dumpOk !== false,
    forwardFails: new Set(config.forwardFails ?? []),
    removeFails: config.removeFails === true,
    listFails: config.listFails === true,
  }
  const adb = {
    executable: () => 'C:\\fake\\adb.exe',
    available: () => true,
    calls,
    forwards,
    state,
    async run(argv, runOptions = {}) {
      const args = argv.map(String)
      calls.push({ argv: args, serial: runOptions.serial ?? '', timeoutMs: runOptions.timeoutMs })
      const line = args.join(' ')
      if (line === 'forward --list') {
        if (state.listFails) return { ok: false, stdout: '', stderr: 'adb: no devices', code: 1 }
        const rows = [...forwards].map(([port, spec]) => `${runOptions.serial ?? '*'} tcp:${port} ${spec}`)
        return { ok: true, stdout: rows.length === 0 ? '' : `${rows.join('\n')}\n`, stderr: '', code: 0 }
      }
      if (args[0] === 'forward' && args[1] === '--remove') {
        if (state.removeFails) return { ok: false, stdout: '', stderr: "error: listener 'tcp:x' not found", code: 1 }
        forwards.delete(String(args[2]).replace('tcp:', ''))
        return { ok: true, stdout: '', stderr: '', code: 0 }
      }
      if (args[0] === 'forward') {
        const port = String(args[1]).replace('tcp:', '')
        if (state.forwardFails.has(port)) {
          return { ok: false, stdout: '', stderr: 'adb.exe: error: cannot bind listener: Address already in use', code: 1 }
        }
        forwards.set(port, String(args[2]))
        return { ok: true, stdout: '', stderr: '', code: 0 }
      }
      if (args[0] !== 'shell') return { ok: false, stdout: '', stderr: `unexpected adb call: ${line}`, code: 1 }
      const shell = args.slice(1)
      if (shell[0] === 'pidof') return { ok: true, stdout: state.pid === '' ? '' : `${state.pid}\n`, stderr: '', code: 0 }
      if (shell[0] === 'ps') return { ok: true, stdout: state.ps, stderr: '', code: 0 }
      if (shell[0] === 'run-as') {
        return state.runAsOk
          ? { ok: true, stdout: '', stderr: '', code: 0 }
          : { ok: false, stdout: '', stderr: `run-as: package not debuggable: ${shell[1]}`, code: 1 }
      }
      if (shell[0] === 'dumpsys') {
        if (!state.dumpOk) return { ok: false, stdout: '', stderr: 'dumpsys failed', code: 1 }
        const flags = state.dumpDebuggable ? 'flags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ]' : 'flags=[ HAS_CODE ]'
        return { ok: true, stdout: `Package [${shell[2]}]:\n  ${flags}\n  versionName=1.0\n`, stderr: '', code: 0 }
      }
      if (shell[0] === 'logcat') return { ok: true, stdout: state.logcat, stderr: '', code: 0 }
      return { ok: true, stdout: '', stderr: '', code: 0 }
    },
  }
  return adb
}

/**
 * A fake jdb process factory.
 *
 * `script.onSpawn(child)` gets the attach moment, `script.onCommand(child, cmd)`
 * every written command, `script.onEnd(child)` the stdin close. The child emits
 * whatever the test scripts, so prompt shapes can be reproduced exactly.
 */
function createFakeJdb(script = {}) {
  const order = []
  const children = []
  const spawns = []
  function spawnImpl(command, args, spawnOptions) {
    spawns.push({ command, args, options: spawnOptions })
    const child = new EventEmitter()
    child.command = command
    child.args = args
    child.pid = 50_000 + children.length
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    const stdin = {
      writable: true,
      writes: [],
      ended: false,
      write(text) {
        stdin.writes.push(text)
        script.onCommand?.(child, String(text).replace(/\r?\n$/, ''))
        return true
      },
      end() {
        if (stdin.ended) return
        stdin.ended = true
        stdin.writable = false
        order.push('stdin.end')
        script.onEnd?.(child)
      },
    }
    child.stdin = stdin
    child.kill = () => {
      if (child.killed) return
      child.killed = true
      order.push('kill')
      child.emit('exit', null)
    }
    child.emitOut = text => child.stdout.emit('data', Buffer.from(text, 'utf8'))
    child.emitErr = text => child.stderr.emit('data', Buffer.from(text, 'utf8'))
    children.push(child)
    setTimeout(() => script.onSpawn?.(child), 0)
    return child
  }
  return { spawnImpl, children, order, spawns }
}

/** A debugger facade wired to fakes, with fast timers. */
function createFakeDebugger({ adb = createFakeAdb(), jdb = createFakeJdb(), settings = fakeSettings() } = {}) {
  const debuggerFacade = createDebugger({
    adb,
    settings,
    logger,
    execImpl: undefined,
    spawnImpl: jdb.spawnImpl,
    settleMs: 0,
    stopGraceMs: 25,
  })
  return { debuggerFacade, adb, jdb }
}

/* ---------------------------------------------------------------------------
 * 1. Pure helpers, against recorded transcript shapes
 * ------------------------------------------------------------------------- */

/** Real attach prefix from jdb 27 on Windows. */
const ATTACH_OUTPUT = 'Set uncaught java.lang.Throwable\r\nSet deferred java.lang.Throwable\r\nInitializing jdb ...\r\n> '

await test('parseJdbPrompt strips the trailing prompt and keeps the output block', () => {
  assert.equal(parseJdbPrompt(ATTACH_OUTPUT), 'Set uncaught java.lang.Throwable\nSet deferred java.lang.Throwable\nInitializing jdb ...')
  assert.equal(parseJdbPrompt('Deferring breakpoint com.x.Main:23.\r\nIt will be set after the class is loaded.\r\n> '), 'Deferring breakpoint com.x.Main:23.\nIt will be set after the class is loaded.')
  // A thread prompt means the VM is suspended; it must be stripped too.
  assert.equal(parseJdbPrompt('  [1] com.x.Main.onCreate (Main.java:23)\r\nmain[1] '), '  [1] com.x.Main.onCreate (Main.java:23)')
  assert.equal(parseJdbPrompt('> '), '')
  assert.equal(parseJdbPrompt('main[1] '), '')
  assert.equal(parseJdbPrompt(''), '')
})

await test('parseJdbPrompt strips an echoed command (exact and heuristic)', () => {
  // jdb over a pipe does not echo, but a wrapper may; the exact form is best.
  assert.equal(
    parseJdbPrompt('stop in com.x.Main:23\r\nDeferring breakpoint com.x.Main:23.\r\n> ', 'stop in com.x.Main:23'),
    'Deferring breakpoint com.x.Main:23.',
  )
  // Without the command the heuristic still recognises a command-shaped line.
  assert.equal(
    parseJdbPrompt('threads\r\nGroup system:\r\n  (java.lang.Thread)1 main running\r\n> '),
    'Group system:\n  (java.lang.Thread)1 main running',
  )
  // A `locals` row that happens to start with a command word is kept because
  // of its ` = `; jdb's own result lines never look like an invocation.
  assert.equal(parseJdbPrompt('locals\r\nstep = 3\r\n> '), 'step = 3')
  assert.equal(parseJdbPrompt('print 1+1\r\n 1+1 = 2\r\n> ', 'print 1+1'), ' 1+1 = 2')
})

await test('classifyJdbError maps every failure to its code', () => {
  assert.equal(classifyJdbError(''), '')
  assert.equal(classifyJdbError('run-as: package not debuggable: com.x'), 'not-debuggable')
  assert.equal(classifyJdbError('com.x 不是可调试的应用（run-as 失败，dumpsys 里也没有 DEBUGGABLE）'), 'not-debuggable')
  assert.equal(classifyJdbError('应用 com.x 没有在运行（pidof 没有输出）'), 'no-pid')
  assert.equal(classifyJdbError('no process found for com.x'), 'no-pid')
  assert.equal(classifyJdbError('adb.exe: error: cannot bind listener: Address already in use'), 'forward')
  assert.equal(classifyJdbError('端口映射失败（adb forward tcp:8700 jdwp:1）：…'), 'forward')
  assert.equal(classifyJdbError('cont 在 15000ms 内没有回到提示符'), 'timeout')
  assert.equal(classifyJdbError('jdb 在 30000ms 内没有出现提示符'), 'timeout')
  assert.equal(classifyJdbError('Unable to attach to target VM.'), 'attach')
  assert.equal(classifyJdbError('com.sun.jdi.connect.spi.ClosedConnectionException: Connection refused'), 'attach')
  assert.equal(classifyJdbError('Breakpoint hit: "thread=main", com.x.Main.onCreate(), line=23'), '')
})

await test('parsePidOutput reads pidof output, several pids, and ps rows', () => {
  assert.equal(parsePidOutput('4242\n'), 4242)
  // An app with several processes prints several pids; the first one wins.
  assert.equal(parsePidOutput('17726 17790\n'), 17726)
  assert.equal(parsePidOutput(''), 0)
  assert.equal(parsePidOutput('sh: pidof: not found\n'), 0)
  assert.equal(parsePidOutput('0\n'), 0)
  assert.equal(parsePidOutput('1\n'), 0)
  // `ps -A` has no package column: the package name picks the row, and the
  // pid is column 2 (the first bare integer in the table is *not* the answer).
  const ps = [
    'USER           PID  PPID     VSZ    RSS WCHAN            ADDR S NAME',
    'root             1     0   10952   1604 0                   0 S init',
    'u0_a123       4242   431 4321000 120000 0                   0 S com.example.app',
    'u0_a124       4243   431 4321000 120000 0                   0 S com.example.app:worker',
  ].join('\n')
  assert.equal(parsePidOutput(ps, 'com.example.app'), 4242)
  assert.equal(parsePidOutput(ps, 'com.other.app'), 0)
})

await test('normalizeJdbCommand accepts the vocabulary and refuses escapes', () => {
  assert.equal(normalizeJdbCommand('stop in com.x.Main:42').ok, true)
  assert.equal(normalizeJdbCommand('cont').ok, true)
  assert.equal(normalizeJdbCommand('print this.taps').ok, true)
  assert.equal(normalizeJdbCommand('threads').command, 'threads')
  assert.equal(normalizeJdbCommand('').ok, false)
  assert.match(normalizeJdbCommand('').message, /可用命令/)

  const newline = normalizeJdbCommand('where\nlocals')
  assert.equal(newline.ok, false)
  assert.match(newline.message, /不能包含换行/)

  for (const escape of ['quit', 'exit']) {
    const refused = normalizeJdbCommand(escape)
    assert.equal(refused.ok, false, `${escape} must be refused`)
    assert.match(refused.message, /stop/)
  }
  const unknown = normalizeJdbCommand('sh -c rm -rf /data')
  assert.equal(unknown.ok, false)
  assert.match(unknown.message, /不认识/)

  assert.equal(normalizeJdbCommand('x'.repeat(600)).ok, false)
  assert.equal(normalizeJdbCommand('where\u0007').ok, false)
})

await test('parseCrashLog merges the records of one crash into one entry', () => {
  const text = [
    '--------- beginning of crash',
    '12-07 16:05:12.345  1234  1240 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-07 16:05:12.345  1234  1240 E AndroidRuntime: Process: com.example.crasher, PID: 1234',
    '12-07 16:05:12.345  1234  1240 E AndroidRuntime: java.lang.RuntimeException: boom',
    '12-07 16:05:12.345  1234  1240 E AndroidRuntime: \tat com.example.crasher.Main.onCreate(Main.java:10)',
    '12-07 16:05:12.345  1234  1240 E AndroidRuntime: \tat android.app.Activity.performCreate(Activity.java:1)',
    '12-07 16:05:13.000  1234  1240 E AndroidRuntime: Caused by: java.lang.IllegalStateException: x',
    '12-07 16:05:13.100  1234  1240 W ActivityTaskManager: Force finishing activity com.example.crasher/.Main',
  ].join('\n')
  const entries = parseCrashLog(text)
  assert.equal(entries.length, 3, entries.map(entry => `${entry.level}/${entry.tag}: ${entry.message}`).join(' | '))
  assert.equal(entries[0].message, '--------- beginning of crash')
  const crash = entries[1]
  assert.equal(crash.level, 'E')
  assert.equal(crash.tag, 'AndroidRuntime')
  // One crash is one entry with the whole trace, not thirty fragments.
  assert.match(crash.message, /^FATAL EXCEPTION: main/)
  assert.ok(crash.message.includes('Process: com.example.crasher, PID: 1234'))
  assert.ok(crash.message.includes('java.lang.RuntimeException: boom'))
  assert.ok(crash.message.includes('at com.example.crasher.Main.onCreate'))
  assert.ok(crash.message.includes('at android.app.Activity.performCreate'))
  assert.ok(crash.message.includes('Caused by: java.lang.IllegalStateException'))
  // A different tag is never merged in.
  assert.equal(entries[2].tag, 'ActivityTaskManager')
  assert.equal(entries.every(entry => typeof entry.level === 'string' && typeof entry.tag === 'string' && typeof entry.message === 'string'), true)
})

/* ---------------------------------------------------------------------------
 * 2. Facade with injected processes
 * ------------------------------------------------------------------------- */

await test('start finds the pid, proves debuggability and attaches over a forward', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade, adb } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 'emulator-1', package: 'com.example.app', timeoutMs: 2_000 })
    assert.equal(started.ok, true, started.message)
    assert.equal(started.pid, 4242)
    assert.equal(started.port, 8700)
    assert.equal(started.debuggableVia, 'run-as')
    assert.match(started.sessionId, /^dbg-/)
    assert.match(started.attachOutput, /Initializing jdb/)
    assert.equal(started.reused, undefined)

    const calls = adb.calls.map(call => call.argv.join(' '))
    assert.ok(calls.includes('shell pidof com.example.app'), calls.join(' | '))
    assert.ok(calls.includes('shell run-as com.example.app true'), calls.join(' | '))
    assert.ok(calls.includes('forward tcp:8700 jdwp:4242'), calls.join(' | '))
    // Every call must carry the device serial: two emulators are normal here.
    assert.equal(adb.calls.every(call => call.serial === 'emulator-1'), true)

    // The Windows quirk: a bare `-attach host:port` picks the shared-memory
    // connector and fails; the socket connector has to be named.
    assert.equal(jdb.children.length, 1)
    assert.equal(jdb.children[0].args[0], '-connect')
    assert.equal(jdb.children[0].args[1], 'com.sun.jdi.SocketAttach:hostname=localhost,port=8700')
    assert.match(jdb.children[0].command, /jdb(\.exe)?$/)
    assert.match(jdb.spawns[0].options.env.JAVA_TOOL_OPTIONS, /user\.language=en/)

    const listed = await debuggerFacade.list()
    assert.equal(listed.count, 1)
    assert.equal(listed.max, MAX_SESSIONS)
    assert.equal(listed.sessions[0].package, 'com.example.app')
    assert.equal(listed.sessions[0].port, 8700)

    const status = await debuggerFacade.status({ sessionId: started.sessionId })
    assert.equal(status.ok, true)
    assert.equal(status.state, 'attached')
    assert.equal(status.pid, 4242)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('debuggable is also proven by the DEBUGGABLE flag when run-as fails', async () => {
  const adb = createFakeAdb({ runAsOk: false, dumpDebuggable: true })
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade } = createFakeDebugger({ adb, jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    assert.equal(started.ok, true, started.message)
    assert.equal(started.debuggableVia, 'dumpsys')
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('a non-debuggable app fails with a Chinese explanation and no forward', async () => {
  const adb = createFakeAdb({ runAsOk: false, dumpDebuggable: false })
  const jdb = createFakeJdb({ onSpawn: child => child.emitOut(ATTACH_OUTPUT) })
  const { debuggerFacade } = createFakeDebugger({ adb, jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    assert.equal(started.ok, false)
    assert.equal(started.code, 'not-debuggable')
    assert.equal(classifyJdbError(started.message), 'not-debuggable')
    assert.match(started.message, /debug/)
    assert.equal(adb.forwards.size, 0)
    assert.equal(jdb.spawns.length, 0)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('a stopped app is reported as no-pid, before any forward', async () => {
  const adb = createFakeAdb({ pid: '' })
  const { debuggerFacade } = createFakeDebugger({ adb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 1_000 })
    assert.equal(started.ok, false)
    assert.equal(started.code, 'no-pid')
    assert.equal(classifyJdbError(started.message), 'no-pid')
    assert.match(started.message, /启动/)
    assert.equal(adb.forwards.size, 0)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('the ps fallback finds the pid when pidof is missing', async () => {
  const ps = [
    'USER           PID  PPID     VSZ    RSS WCHAN            ADDR S NAME',
    'root             1     0   10952   1604 0                   0 S init',
    'u0_a123       7777   431 4321000 120000 0                   0 S com.example.app',
  ].join('\n')
  const adb = createFakeAdb({ pid: '', ps })
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade } = createFakeDebugger({ adb, jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    assert.equal(started.ok, true, started.message)
    assert.equal(started.pid, 7777)
    assert.equal(started.pidVia, 'ps')
    assert.ok(adb.calls.some(call => call.argv.join(' ') === 'forward tcp:8700 jdwp:7777'))
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('two sessions get different ports and a busy explicit port is refused', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade, adb } = createFakeDebugger({ jdb })
  try {
    const first = await debuggerFacade.start({ serial: 's', package: 'com.example.one', timeoutMs: 2_000 })
    assert.equal(first.ok, true, first.message)
    assert.equal(first.port, 8700)

    // With one live session the cap is not in play yet, so the conflict is the
    // only reason to refuse the port.
    const dedupe = await debuggerFacade.start({ serial: 's', package: 'com.example.two', port: 8700, timeoutMs: 2_000 })
    assert.equal(dedupe.ok, false)
    assert.equal(dedupe.code, 'forward')
    assert.match(dedupe.message, /8700/)

    const second = await debuggerFacade.start({ serial: 's', package: 'com.example.two', timeoutMs: 2_000 })
    assert.equal(second.ok, true, second.message)
    assert.equal(second.port, 8701, 'the second session must not reuse the first port')
    assert.notEqual(second.sessionId, first.sessionId)

    const capped = await debuggerFacade.start({ serial: 's', package: 'com.example.three', timeoutMs: 2_000 })
    assert.equal(capped.ok, false)
    assert.equal(capped.code, 'limit')
    assert.match(capped.message, new RegExp(`最多同时 ${MAX_SESSIONS} 个`))

    // Freeing a slot makes the cap pass again.
    const stopped = await debuggerFacade.stop({ sessionId: first.sessionId })
    assert.equal(stopped.ok, true, stopped.message)
    const third = await debuggerFacade.start({ serial: 's', package: 'com.example.three', port: 8705, timeoutMs: 2_000 })
    assert.equal(third.ok, true, third.message)
    assert.equal(third.port, 8705)
    assert.equal(adb.forwards.size, 2)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('starting the same serial+package twice reuses the session', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const first = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    const again = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    assert.equal(again.ok, true, again.message)
    assert.equal(again.sessionId, first.sessionId)
    assert.equal(again.reused, true)
    assert.equal(jdb.children.length, 1, 'no second jdb process may be spawned')
    assert.equal((await debuggerFacade.list()).count, 1)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('command strips the echoed command and reports the prompt state', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: (child, command) => {
      if (command === 'locals') {
        child.emitOut(`locals\r\nMethod arguments:\r\nLocal variables:\r\nsavedInstanceState = null\r\nmain[1] `)
        return
      }
      child.emitOut('> ')
    },
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    const locals = await debuggerFacade.locals(started.sessionId)
    assert.equal(locals.ok, true, locals.message)
    assert.equal(locals.output, 'Method arguments:\nLocal variables:\nsavedInstanceState = null')
    assert.equal(locals.lines, 3)
    assert.equal(locals.suspended, true)
    assert.equal(locals.thread, 'main')
    assert.equal(jdb.children[0].stdin.writes.includes('locals\n'), true)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('unsafe commands never reach jdb stdin', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    const writesBefore = jdb.children[0].stdin.writes.length
    for (const bad of ['where\nlocals', 'quit', 'exit', 'sh -c "rm -rf /"']) {
      const result = await debuggerFacade.command({ sessionId: started.sessionId, command: bad })
      assert.equal(result.ok, false, `${bad} must be refused`)
      assert.equal(result.code, 'bad-command')
    }
    assert.equal(jdb.children[0].stdin.writes.length, writesBefore, 'nothing may be written for refused commands')
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('a command with no reply times out without desynchronising the next one', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: (child, command) => {
      if (command === 'suspend') {
        // The reply comes only after the caller has already given up on it.
        setTimeout(() => child.emitOut('Threads suspended.\r\n> '), 160)
        return
      }
      if (command === 'where') {
        child.emitOut('  [1] com.example.app.Main.onCreate (Main.java:23)\r\nmain[1] ')
        return
      }
      child.emitOut('> ')
    },
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    const timedOut = await debuggerFacade.command({ sessionId: started.sessionId, command: 'suspend', timeoutMs: 120 })
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.code, 'timeout')
    assert.match(timedOut.message, /没有回到提示符/)

    // Let the late reply land; it must be swallowed, not handed to `where`.
    await delay(220)
    const where = await debuggerFacade.command({ sessionId: started.sessionId, command: 'where', timeoutMs: 1_000 })
    assert.equal(where.ok, true, where.message)
    assert.equal(where.output, '  [1] com.example.app.Main.onCreate (Main.java:23)')
    assert.equal(where.suspended, true)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('a breakpoint hit after cont becomes an event instead of polluting the next reply', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: (child, command) => {
      if (command === 'cont') {
        // Verified order: jdb prints the prompt, then the command's own
        // message, and the breakpoint hit arrives later with a thread prompt.
        child.emitOut('> ')
        child.emitOut('Nothing suspended.\r\n')
        setTimeout(() => child.emitOut('Set deferred breakpoint com.example.app.Main:23\r\n\r\nBreakpoint hit: "thread=main", com.example.app.Main.onCreate(), line=23 bci=8\r\n\r\nmain[1] '), 60)
        return
      }
      if (command === 'locals') {
        child.emitOut('this = com.example.app.Main@1a2b\r\nmain[1] ')
        return
      }
      child.emitOut('> ')
    },
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    const cont = await debuggerFacade.resume(started.sessionId)
    assert.equal(cont.ok, true, cont.message)
    assert.equal(cont.output, 'Nothing suspended.')
    await delay(140)

    const status = await debuggerFacade.status({ sessionId: started.sessionId })
    assert.equal(status.suspended, true)
    assert.equal(status.thread, 'main')
    assert.ok(status.lastEvent !== undefined, 'the breakpoint hit must be recorded')
    assert.equal(status.lastEvent.breakpoint, true)
    assert.match(status.lastEvent.text, /Breakpoint hit/)

    // The next command must see only its own output.
    const locals = await debuggerFacade.locals(started.sessionId)
    assert.equal(locals.ok, true, locals.message)
    assert.equal(locals.output, 'this = com.example.app.Main@1a2b')
    assert.equal(locals.suspended, true)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('output is capped per command without losing the head', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => {
      const body = Array.from({ length: 200 }, (_, index) => `  frame ${index} = value-${index}`).join('\r\n')
      child.emitOut(`${body}\r\nmain[1] `)
    },
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    const result = await debuggerFacade.stack(started.sessionId)
    assert.equal(result.ok, true, result.message)
    assert.equal(result.truncated, true)
    assert.ok(result.output.length <= MAX_OUTPUT_CHARS + 200, `output is ${result.output.length} chars`)
    assert.match(result.output, /^ {2}frame 0 = value-0/)
    assert.match(result.output, /frame 199 = value-199/)
    assert.match(result.output, /已省略/)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('stop closes stdin, removes the forward and kills a hanging jdb', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
    // The fake never exits on stdin close: the kill backstop has to run.
  })
  const { debuggerFacade, adb } = createFakeDebugger({ jdb })
  const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
  assert.equal(started.ok, true, started.message)
  const child = jdb.children[0]
  const order = []
  const originalEnd = child.stdin.end
  child.stdin.end = () => {
    order.push('stdin.end')
    originalEnd()
  }
  const originalRun = adb.run
  adb.run = async (argv, options) => {
    if (argv.join(' ') === 'forward --remove tcp:8700') order.push('forward.remove')
    return await originalRun(argv, options)
  }

  const stopped = await debuggerFacade.stop({ sessionId: started.sessionId })
  assert.equal(stopped.ok, true, stopped.message)
  assert.deepEqual(stopped.cleanup, ['stdin', 'forward', 'kill', 'debug-app'])
  assert.equal(stopped.debugAppCleared, true)
  assert.equal(child.stdin.ended, true)
  assert.equal(child.killed, true)
  assert.equal(stopped.forwardStillPresent, false)
  assert.equal(stopped.forwardRemoved, true)
  assert.equal(stopped.jdbExited, true)
  assert.equal(adb.forwards.size, 0)
  assert.deepEqual(order, ['stdin.end', 'forward.remove'])
  assert.equal((await debuggerFacade.list()).count, 0)

  const missing = await debuggerFacade.stop({ sessionId: stopped.sessionId })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'no-session')
})

await test('stop is idempotent and dispose releases every session', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade, adb } = createFakeDebugger({ jdb })
  const first = await debuggerFacade.start({ serial: 's', package: 'com.example.one', timeoutMs: 2_000 })
  const second = await debuggerFacade.start({ serial: 's', package: 'com.example.two', timeoutMs: 2_000 })
  assert.equal(first.ok && second.ok, true)
  await debuggerFacade.dispose()
  assert.equal(adb.forwards.size, 0, 'dispose must remove every forward')
  assert.equal(jdb.children.every(child => child.stdin.ended === true), true)
  assert.equal((await debuggerFacade.list()).count, 0)
  // A second dispose is a no-op rather than an error.
  await debuggerFacade.dispose()
})

await test('a jdb that dies on attach fails cleanly and removes the forward', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => {
      child.emitErr('java.io.IOException: shmemBase_attach failed\r\n')
      child.emit('exit', 1)
    },
  })
  const { debuggerFacade, adb } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 1_000 })
    assert.equal(started.ok, false)
    assert.equal(started.code, 'attach')
    assert.match(started.message, /jdb/)
    assert.equal(adb.forwards.size, 0, 'a failed attach must not leave a forward behind')
    assert.equal((await debuggerFacade.list()).count, 0)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('an attach that never reaches a prompt times out and cleans up', async () => {
  const jdb = createFakeJdb({ onSpawn: () => {} })
  const { debuggerFacade, adb } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 300 })
    assert.equal(started.ok, false)
    assert.equal(started.code, 'timeout')
    assert.equal(adb.forwards.size, 0)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('status and command report unknown or ambiguous sessions', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('> '),
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const missing = await debuggerFacade.status({ sessionId: 'dbg-nope' })
    assert.equal(missing.ok, false)
    assert.match(missing.message, /没有这个调试会话/)

    const noSessions = await debuggerFacade.command({ command: 'where' })
    assert.equal(noSessions.ok, false)
    assert.match(noSessions.message, /没有调试会话/)

    const first = await debuggerFacade.start({ serial: 's', package: 'com.example.one', timeoutMs: 2_000 })
    const second = await debuggerFacade.start({ serial: 's', package: 'com.example.two', timeoutMs: 2_000 })
    const ambiguous = await debuggerFacade.command({ command: 'where' })
    assert.equal(ambiguous.ok, false)
    assert.match(ambiguous.message, /请指定 sessionId/)

    // With a single live session the id may be omitted.
    await debuggerFacade.stop({ sessionId: second.sessionId })
    const implicit = await debuggerFacade.status({})
    assert.equal(implicit.ok, true)
    assert.equal(implicit.sessionId, first.sessionId)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('breakAt rejects malformed locations before they reach jdb', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut('Deferring breakpoint com.example.app.Main:23.\r\n> '),
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    const writesBefore = jdb.children[0].stdin.writes.length
    for (const bad of ['', 'com.example.app.Main; rm -rf /', 'com.example.app.Main:23\nwhere']) {
      const result = await debuggerFacade.breakAt(started.sessionId, bad)
      assert.equal(result.ok, false, `${JSON.stringify(bad)} must be refused`)
    }
    assert.equal(jdb.children[0].stdin.writes.length, writesBefore)
    const good = await debuggerFacade.breakAt(started.sessionId, 'com.example.app.Main:23')
    assert.equal(good.ok, true, good.message)
    assert.match(good.output, /Deferring breakpoint/)
    assert.equal(jdb.children[0].stdin.writes.includes('stop in com.example.app.Main:23\n'), true)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('print refuses an empty or multi-line expression', async () => {
  const jdb = createFakeJdb({
    onSpawn: child => child.emitOut(ATTACH_OUTPUT),
    onCommand: child => child.emitOut(' taps = 0\r\nmain[1] '),
  })
  const { debuggerFacade } = createFakeDebugger({ jdb })
  try {
    const started = await debuggerFacade.start({ serial: 's', package: 'com.example.app', timeoutMs: 2_000 })
    assert.equal((await debuggerFacade.print(started.sessionId, '')).ok, false)
    assert.equal((await debuggerFacade.print(started.sessionId, 'a\nb')).ok, false)
    const result = await debuggerFacade.print(started.sessionId, 'taps')
    assert.equal(result.ok, true, result.message)
    assert.equal(result.output.trim(), 'taps = 0')
    assert.equal(jdb.children[0].stdin.writes.includes('print taps\n'), true)
  } finally {
    await debuggerFacade.dispose()
  }
})

/* ---------------------------------------------------------------------------
 * 3. crashReport
 * ------------------------------------------------------------------------- */

/** A crash buffer with two apps, so filtering is observable. */
const CRASH_LOG = [
  '12-07 16:00:01.000  1000  1000 E AndroidRuntime: FATAL EXCEPTION: main',
  '12-07 16:00:01.000  1000  1000 E AndroidRuntime: Process: com.example.other, PID: 1000',
  '12-07 16:00:01.000  1000  1000 E AndroidRuntime: java.lang.IllegalStateException: other boom',
  '12-07 16:00:01.000  1000  1000 E AndroidRuntime: \tat com.example.other.Main.onCreate(Main.java:5)',
  '12-07 16:05:12.345  1234  1240 E AndroidRuntime: FATAL EXCEPTION: main',
  '12-07 16:05:12.345  1234  1240 E AndroidRuntime: Process: com.example.crasher, PID: 1234',
  '12-07 16:05:12.345  1234  1240 E AndroidRuntime: java.lang.RuntimeException: boom',
  '12-07 16:05:12.345  1234  1240 E AndroidRuntime: \tat com.example.crasher.Main.onCreate(Main.java:10)',
  '12-07 16:05:12.345  1234  1240 E AndroidRuntime: \tat android.app.Activity.performCreate(Activity.java:1)',
  '12-07 16:05:12.345  1234  1240 W ActivityTaskManager: Force finishing activity com.example.crasher/.Main',
  '12-07 16:05:13.000  1234  1240 I AndroidRuntime: NOTE: attach the debugger',
].join('\n')

await test('crashReport keeps only the requested package and merges its stack', async () => {
  const adb = createFakeAdb({ logcat: CRASH_LOG })
  const { debuggerFacade } = createFakeDebugger({ adb })
  try {
    const report = await debuggerFacade.crashReport({ serial: 's', package: 'com.example.crasher', lines: 100 })
    assert.equal(report.ok, true, report.message)
    assert.ok(report.entries.length > 0, 'expected filtered entries')
    assert.equal(report.entries.some(entry => entry.message.includes('com.example.other')), false)
    const fatal = report.entries.find(entry => entry.message.includes('FATAL EXCEPTION'))
    assert.ok(fatal !== undefined, report.text)
    // The whole crash — process, exception and stack — is one entry.
    assert.ok(fatal.message.includes('Process: com.example.crasher'))
    assert.ok(fatal.message.includes('java.lang.RuntimeException: boom'))
    assert.ok(fatal.message.includes('at com.example.crasher.Main.onCreate'))
    assert.ok(fatal.message.includes('at android.app.Activity.performCreate'))
    assert.match(report.text, /com\.example\.crasher/)
    assert.equal(report.package, 'com.example.crasher')
    assert.match(report.message, /com\.example\.crasher/)
    // `logcat -b crash -d -t <lines>` is the call this must make.
    const call = adb.calls.find(entry => entry.argv.join(' ').startsWith('shell logcat'))
    assert.ok(call !== undefined)
    assert.equal(call.argv.join(' '), 'shell logcat -b crash -d -t 100')
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('crashReport without a package returns the whole buffer', async () => {
  const adb = createFakeAdb({ logcat: CRASH_LOG })
  const { debuggerFacade } = createFakeDebugger({ adb })
  try {
    const report = await debuggerFacade.crashReport({ serial: 's', lines: 50 })
    assert.equal(report.ok, true, report.message)
    assert.equal(report.entries.some(entry => entry.message.includes('com.example.other')), true)
    assert.equal(report.entries.some(entry => entry.message.includes('com.example.crasher')), true)
    assert.equal(report.package, '')
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('crashReport says so when the buffer has nothing for the package', async () => {
  const adb = createFakeAdb({ logcat: CRASH_LOG })
  const { debuggerFacade } = createFakeDebugger({ adb })
  try {
    const report = await debuggerFacade.crashReport({ serial: 's', package: 'com.example.silent' })
    assert.equal(report.ok, true, report.message)
    assert.equal(report.text, '')
    assert.deepEqual(report.entries, [])
    assert.match(report.message, /没有/)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('crashReport flags a native crash without trying to symbolicate', async () => {
  const native = [
    '12-07 16:10:00.000  2222  2222 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***',
    '12-07 16:10:00.000  2222  2222 F DEBUG   : Build fingerprint: \'Android/sdk/sdk:15/AP1A/1:userdebug/test-keys\'',
    '12-07 16:10:00.000  2222  2222 F DEBUG   : pid: 2222, tid: 2222, name: com.example.native  >>> com.example.native <<<',
    '12-07 16:10:00.000  2222  2222 F DEBUG   : signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0',
    '12-07 16:10:00.000  2222  2222 F DEBUG   : backtrace:',
    '12-07 16:10:00.000  2222  2222 F DEBUG   :       #00 pc 0000000000012345  /data/app/lib/arm64/libfoo.so (foo+4)',
  ].join('\n')
  const adb = createFakeAdb({ logcat: native })
  const { debuggerFacade } = createFakeDebugger({ adb })
  try {
    const report = await debuggerFacade.crashReport({ serial: 's', package: 'com.example.native' })
    assert.equal(report.ok, true, report.message)
    assert.equal(report.level, 'native')
    assert.match(report.message, /符号化/)
    assert.match(report.text, /libfoo\.so/)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('crashReport explains a failed logcat read', async () => {
  const adb = createFakeAdb()
  const originalRun = adb.run
  adb.run = async (argv, options) => {
    if (argv[0] === 'shell' && argv[1] === 'logcat') return { ok: false, stdout: '', stderr: 'device offline', code: 1 }
    return await originalRun(argv, options)
  }
  const { debuggerFacade } = createFakeDebugger({ adb })
  try {
    const report = await debuggerFacade.crashReport({ serial: 's' })
    assert.equal(report.ok, false)
    assert.match(report.message, /device offline/)
    assert.match(report.message, /android_devices/)
  } finally {
    await debuggerFacade.dispose()
  }
})

await test('the module-level crashReport works with an adb facade as first argument', async () => {
  const adb = createFakeAdb({ logcat: CRASH_LOG })
  const byOptions = await crashReport({ adb, serial: 's', package: 'com.example.crasher', lines: 40 })
  assert.equal(byOptions.ok, true, byOptions.message)
  assert.ok(byOptions.text.includes('com.example.crasher'))
  const byArgument = await crashReport(adb, { serial: 's', package: 'com.example.crasher' })
  assert.equal(byArgument.ok, true, byArgument.message)
  assert.ok(byArgument.text.includes('com.example.crasher'))
  const without = await crashReport({ serial: 's' })
  assert.equal(without.ok, false)
  assert.equal(without.code, 'no-adb')
})

/* ---------------------------------------------------------------------------
 * 4. Gated real session
 * ------------------------------------------------------------------------- */

/* ---------------------------------------------------------------------------
 * 4. Gated real session
 *
 * Opt-in only (`FORGE_DEBUG_E2E=1`). Device rules, learned the hard way:
 *  - a *dedicated* AVD is preferred (`forge_debug_avd` by default);
 *  - otherwise `FORGE_DEBUG_E2E_DEVICE=<serial>` must name the target;
 *  - a shared MuMu/BlueStacks address such as `127.0.0.1:16384` is never picked
 *    automatically: `am set-debug-app -w` puts a 「Waiting For Debugger」 dialog
 *    on that device, which would block whoever else is using it;
 *  - whatever happens, the cleanup block clears `set-debug-app`, force-stops the
 *    test app, removes every forward this test created and uninstalls the app
 *    again if it was not installed before.
 *
 * Prepare once with:
 *   avdmanager create avd -n forge_debug_avd `
 *     -k "system-images;android-35;google_apis;x86_64" -d medium_phone
 *   emulator -avd forge_debug_avd -no-window -no-audio -no-snapshot `
 *     -gpu swiftshader_indirect
 * and tear down with:
 *   adb -s <serial> emu kill ; avdmanager delete avd -n forge_debug_avd
 * ------------------------------------------------------------------------- */

/** Recursively list files under `root`, bounded so a big tree stays cheap. */
async function walkFiles(root, options = {}) {
  const max = options.max ?? 400
  const maxDepth = options.maxDepth ?? 8
  const skip = new Set(options.skip ?? ['build', '.gradle', '.git', 'node_modules', '.idea', '.cxx'])
  /** @type {string[]} */
  const out = []
  const walk = async (dir, depth) => {
    if (out.length >= max || depth > maxDepth) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= max) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue
        await walk(full, depth + 1)
        continue
      }
      out.push(full)
    }
  }
  await walk(root, 0)
  return out
}

/** True when the path exists (files only matter here). */
function fileExists(target) {
  try {
    return existsSync(target) && statSync(target).isFile()
  } catch {
    return false
  }
}

/** The APKs the gated test is willing to use, most specific first. */
function apkCandidates() {
  const list = []
  if (typeof process.env.FORGE_DEBUG_APK === 'string' && process.env.FORGE_DEBUG_APK !== '') {
    list.push(process.env.FORGE_DEBUG_APK)
  }
  // The path the module contract names first.
  list.push(path.join(SCRATCH, 'buildspike', 'quick-demo', 'build', 'out.apk'))
  // A real Gradle debug build: its manifest carries android:debuggable="true".
  list.push(path.join(SCRATCH, 'buildspike', 'agp-demo', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'))
  return list
}

/**
 * Pick a device for the gated test.
 *
 * @param {any} adbFacade
 * @returns {Promise<{ ok: boolean, serial: string, why: string }>}
 */
async function pickDebugDevice(adbFacade) {
  const explicit = String(process.env.FORGE_DEBUG_E2E_DEVICE ?? '').trim()
  const listing = await adbFacade.devices().catch(() => ({ ok: false, rows: [] }))
  const rows = (Array.isArray(listing.rows) ? listing.rows : []).filter(row => row.state === 'device')
  if (explicit !== '') {
    const hit = rows.find(row => row.serial === explicit)
    if (hit === undefined) return { ok: false, serial: '', why: `FORGE_DEBUG_E2E_DEVICE=${explicit} 不在 adb devices 里` }
    return { ok: true, serial: explicit, why: 'FORGE_DEBUG_E2E_DEVICE' }
  }
  const wanted = String(process.env.FORGE_DEBUG_AVD ?? 'forge_debug_avd').trim() || 'forge_debug_avd'
  const emulators = rows.filter(row => /^emulator-/.test(row.serial))
  for (const row of emulators) {
    // `adb emu avd name` answers with the AVD behind that console port. A
    // third-party emulator answers with an error, which is exactly what makes
    // this a safe test for "is this the dedicated AVD?".
    const answer = await adbFacade.run(['emu', 'avd', 'name'], { serial: row.serial, timeoutMs: 10_000 })
    const name = `${answer.stdout ?? ''}\n${answer.stderr ?? ''}`
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line !== '' && line !== 'OK') ?? ''
    if (name === wanted) return { ok: true, serial: row.serial, why: `专用 AVD ${wanted}` }
  }
  const existing = rows.length === 0 ? '没有在线设备' : `在线设备：${rows.map(row => row.serial).join('、')}`
  return {
    ok: false,
    serial: '',
    why: `${existing}；没有运行中的专用 AVD ${wanted}。`
      + '先启动它（见本段开头的命令），或设 FORGE_DEBUG_E2E_DEVICE=<serial> 明确指定设备。'
      + '不要自动用共享模拟器（127.0.0.1:* 之类），那边的「Waiting For Debugger」弹窗会挡住别人。',
  }
}

/** Walk up from an APK to the project directory that holds `src` (or `app`). */
async function projectRootOf(apkPath) {
  let dir = path.dirname(apkPath)
  for (let depth = 0; depth < 6; depth += 1) {
    if (fileExists(path.join(dir, 'AndroidManifest.xml')) || existsSync(path.join(dir, 'src'))) return dir
    if (existsSync(path.join(dir, 'app', 'src'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return path.dirname(apkPath)
}

/**
 * Find the breakpoint location inside the launcher activity's source.
 *
 * The APK's line table comes from the source it was compiled from, so the line
 * of `setContentView(` in `onCreate` is the first body statement and a valid
 * breakpoint. When no source is found the method form is used instead, which
 * jdb always resolves.
 *
 * @param {string} apkPath
 * @param {string} activityClass fully qualified
 */
async function findBreakpointLocation(apkPath, activityClass) {
  const shortName = activityClass.split('.').pop() ?? ''
  const packageName = activityClass.slice(0, Math.max(0, activityClass.length - shortName.length - 1))
  if (shortName === '') return { line: '', method: '', location: '', source: '' }
  const method = `${activityClass}.onCreate`
  const root = await projectRootOf(apkPath)
  const files = await walkFiles(root, { max: 900, maxDepth: 10 })
  for (const file of files) {
    if (!file.endsWith(`${shortName}.java`)) continue
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    if (!new RegExp(`package\\s+${packageName.replace(/\./g, '\\.')}\\s*;`).test(text)) continue
    const lines = text.split(/\r?\n/)
    const index = lines.findIndex(line => /setContentView\s*\(/.test(line))
    if (index >= 0) return { line: index + 1, method, location: `${activityClass}:${index + 1}`, source: file }
    const fallback = lines.findIndex(line => /onCreate\s*\(/.test(line))
    if (fallback >= 0) return { line: fallback + 1, method, location: `${activityClass}:${fallback + 1}`, source: file }
  }
  return { line: '', method, location: method, source: '' }
}

/** Read the package name out of an APK with aapt2. */
function apkPackageName(aapt2, apkPath) {
  if (aapt2 === '') return ''
  try {
    const text = execFileSync(aapt2, ['dump', 'badging', apkPath], { encoding: 'utf8', timeout: 30_000 })
    return /package: name='([^']+)'/.exec(String(text))?.[1] ?? ''
  } catch {
    return ''
  }
}

/** The launcher component of an installed package, or a best guess. */
async function resolveLauncher(adbFacade, serialArg, packageName) {
  const answer = await adbFacade.shell(serialArg, [
    'cmd', 'package', 'resolve-activity', '--brief',
    '-c', 'android.intent.category.LAUNCHER', packageName,
  ], { timeoutMs: 30_000 })
  for (const line of String(answer.stdout ?? '').split(/\r?\n/)) {
    const candidate = line.trim()
    if (/^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/.test(candidate)) {
      const [pkg, activity] = candidate.split('/')
      const full = activity.startsWith('.') ? `${pkg}${activity}` : activity
      return { component: candidate, activity: full }
    }
  }
  const fallback = `${packageName}.MainActivity`
  return { component: `${packageName}/.MainActivity`, activity: fallback }
}

const E2E_NAME = 'real jdb session (attach, breakpoint, locals, stop)'

if (process.env.FORGE_DEBUG_E2E !== '1') {
  skip(E2E_NAME, '设置 FORGE_DEBUG_E2E=1 才跑（默认不动设备）')
} else {
  const scratch = await mkdtemp(path.join(tmpdir(), 'forge-debug-e2e-'))
  const settings = createSettings({ filePath: path.join(scratch, 'settings.json'), logger })
  await settings.ready()
  const env = createEnvironment({ settings, logger })
  const report = await env.probe().catch(() => undefined)
  const adbPath = report?.tools?.adb ?? ''
  const aapt2 = report?.tools?.aapt2 ?? ''
  const adb = createAdb({ adbPath: () => adbPath, logger })
  const debuggerFacade = createDebugger({ adb, settings, env, logger })

  /** Everything the cleanup block needs, filled in as the test progresses. */
  const cleanupState = { serial: '', package: '', ports: [], installed: false, activity: '' }

  /** Remove every trace this test could have left on the device. */
  async function cleanupDevice() {
    // Collect ports from live sessions first: a crashed assertion must not
    // leave a forward behind either.
    try {
      for (const session of debuggerFacade.__sessions()) cleanupState.ports.push(session.port)
    } catch {
      /* ignore */
    }
    try {
      await debuggerFacade.dispose()
    } catch {
      /* ignore */
    }
    const serialArg = cleanupState.serial
    if (serialArg === '') return
    for (const port of [...new Set(cleanupState.ports)]) {
      await adb.run(['forward', '--remove', `tcp:${port}`], { serial: serialArg, timeoutMs: 10_000 }).catch(() => undefined)
    }
    await adb.shell(serialArg, ['am', 'clear-debug-app'], { timeoutMs: 15_000 }).catch(() => undefined)
    if (cleanupState.package !== '') {
      await adb.shell(serialArg, ['am', 'force-stop', cleanupState.package], { timeoutMs: 15_000 }).catch(() => undefined)
      if (cleanupState.installed) {
        await adb.uninstallApk(cleanupState.package, { serial: serialArg }).catch(() => undefined)
      }
    }
  }

  try {
    if (adbPath === '') {
      skip(E2E_NAME, '没有找到 adb（Android SDK）')
    } else {
      const device = await pickDebugDevice(adb)
      if (device.ok !== true) {
        skip(E2E_NAME, device.why)
      } else {
        cleanupState.serial = device.serial
        const apkPath = apkCandidates().find(candidate => fileExists(candidate)) ?? ''
        if (apkPath === '') {
          skip(E2E_NAME, `没有可调试的 APK（找过：${apkCandidates().join('、')}）`)
        } else if (aapt2 === '') {
          skip(E2E_NAME, '没有找到 aapt2（build-tools），无法读出 APK 的包名')
        } else {
          const packageName = apkPackageName(aapt2, apkPath)
          if (packageName === '') {
            skip(E2E_NAME, `aapt2 读不出 ${apkPath} 的包名`)
          } else {
            cleanupState.package = packageName
            console.log(`     device: ${device.serial}（${device.why}）`)
            console.log(`     apk: ${apkPath}`)

            const startedAt = Date.now()
            const wasInstalled = await adb.isInstalled(device.serial, packageName)
            const installed = await adb.installApk(apkPath, { serial: device.serial, reinstall: true })
            if (installed.ok !== true) {
              // An unsigned or incompatible artifact is a broken prerequisite,
              // not a debugging bug: skip with adb's own words.
              skip(E2E_NAME, `APK 装不上：${installed.message}`)
            } else {
              cleanupState.installed = !wasInstalled

              const launcher = await resolveLauncher(adb, device.serial, packageName)
              cleanupState.activity = launcher.activity
              console.log(`     package: ${packageName} · activity ${launcher.activity}`)

              // A clean launch that waits for the debugger, so a breakpoint in
              // onCreate is guaranteed to be reachable while it is still deferred.
              await adb.shell(device.serial, ['am', 'clear-debug-app'], { timeoutMs: 15_000 })
              await adb.shell(device.serial, ['am', 'force-stop', packageName], { timeoutMs: 15_000 })
              const setDebug = await adb.shell(device.serial, ['am', 'set-debug-app', '-w', packageName], { timeoutMs: 15_000 })
              assert.equal(setDebug.ok, true, setDebug.stderr)
              // No `-W`: it would block until the app finishes starting, which it
              // never does while it waits for the debugger.
              const launch = await adb.shell(device.serial, ['am', 'start', '-n', launcher.component], { timeoutMs: 30_000 })
              assert.equal(launch.ok, true, `${launch.stdout}\n${launch.stderr}`)

              let pid = 0
              for (let attempt = 0; attempt < 40 && pid <= 0; attempt += 1) {
                const answer = await adb.shell(device.serial, ['pidof', packageName], { timeoutMs: 10_000 })
                pid = Number(String(answer.stdout ?? '').trim().split(/\s+/)[0]) || 0
                if (pid <= 0) await delay(250)
              }
              assert.ok(pid > 0, 'the launched app must have a pid')

              const breakpoint = await findBreakpointLocation(apkPath, launcher.activity)
              console.log(`     breakpoint: ${breakpoint.location}${breakpoint.source === '' ? '' : ` (${breakpoint.source})`}`)

              const started = await debuggerFacade.start({ serial: device.serial, package: packageName, timeoutMs: 25_000 })
              cleanupState.ports.push(started.port ?? 0)
              if (started.ok !== true && started.code === 'not-debuggable') {
                skip(E2E_NAME, `APK 不是可调试构建：${started.message}`)
              } else {
                assert.equal(started.ok, true, started.message)
                assert.equal(started.pid, pid)
                assert.ok(started.port >= 1024)
                assert.match(started.attachOutput, /Initializing jdb|Throwable/)

                const id = started.sessionId
                // Try the line form the contract asks for; fall back to the method
                // form when the source line does not resolve in this build.
                let setBreak = await debuggerFacade.breakAt(id, breakpoint.location)
                if (setBreak.ok !== true || /invalid line|no line|unable to find|not found/i.test(setBreak.output)) {
                  setBreak = await debuggerFacade.breakAt(id, breakpoint.method)
                }
                assert.equal(setBreak.ok, true, setBreak.message)
                assert.ok(setBreak.output.length > 0, 'stop in must say something')

                const resumed = await debuggerFacade.resume(id)
                assert.equal(resumed.ok, true, resumed.message)

                let status
                let suspended = resumed.suspended === true || /Breakpoint hit/i.test(resumed.output)
                for (let attempt = 0; attempt < 60 && !suspended; attempt += 1) {
                  await delay(250)
                  status = await debuggerFacade.status({ sessionId: id })
                  suspended = status.suspended === true || status.lastEvent?.breakpoint === true
                }
                if (!suspended) status = await debuggerFacade.status({ sessionId: id })
                assert.equal(suspended, true, `the breakpoint never hit: ${JSON.stringify({
                  set: setBreak.output,
                  resumed: resumed.output,
                  lastEvent: status?.lastEvent,
                })}`)

                const locals = await debuggerFacade.locals(id)
                assert.equal(locals.ok, true, locals.message)
                assert.ok(locals.output.length > 0, 'locals must not be empty')

                const stack = await debuggerFacade.stack(id)
                assert.equal(stack.ok, true, stack.message)
                assert.ok(stack.output.length > 0, 'where must not be empty')
                assert.match(stack.output, /MainActivity|onCreate/)

                const threads = await debuggerFacade.threads(id)
                assert.equal(threads.ok, true, threads.message)
                assert.match(threads.output, /main/)

                const stopped = await debuggerFacade.stop({ sessionId: id })
                assert.equal(stopped.ok, true, stopped.message)
                assert.equal(stopped.cleanup[0], 'stdin')
                assert.equal(stopped.cleanup.includes('forward'), true)
                assert.equal(stopped.forwardStillPresent, false, 'the forward must be gone')

                // Verify from adb itself, not only from the module's own report.
                const forwards = await adb.run(['forward', '--list'], { serial: device.serial, timeoutMs: 10_000 })
                assert.equal(String(forwards.stdout ?? '').includes(`tcp:${started.port}`), false, forwards.stdout)
                assert.equal((await debuggerFacade.list()).count, 0)

                console.log(`     transcript: start ${started.elapsedMs}ms · stop in → ${setBreak.output.split('\n')[0]}`)
                console.log(`     cont: ${resumed.output === '' ? '(no output)' : resumed.output.split('\n')[0]}`)
                console.log(`     locals: ${locals.output.split('\n').filter(Boolean).join(' | ')}`)
                console.log(`     where: ${stack.output.split('\n')[0]}`)
                console.log(`     cleanup: ${stopped.cleanup.join(' → ')} · total ${Date.now() - startedAt}ms`)
              }
            }
          }
        }
      }
    }
  } finally {
    // The dialog must not survive a failed run: this clears set-debug-app,
    // force-stops the test app and removes every forward the test created.
    await cleanupDevice()
  }
}

// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
if (failed > 0) {
  for (const failure of failures) {
    console.log(`\n--- ${failure.name} ---\n${failure.error?.stack ?? failure.error}`)
  }
  process.exitCode = 1
}


