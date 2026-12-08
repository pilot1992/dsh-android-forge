/**
 * Tests for `lib/tests.js` — the test runner and its report readers.
 *
 * Three layers, on purpose:
 *
 * 1. **Pure readers.** JUnit XML (pass/fail/error/skipped, CDATA, entity
 *    encoding, malformed and truncated documents) and the `am instrument -r`
 *    line protocol. These are the parts that break silently when a tool's output
 *    format shifts, so they get the most cases and no environment at all.
 * 2. **The runner against fakes.** A fake `gradle` stand-in that behaves like
 *    `createGradleBuilder` where it matters (it starts a real task in a real
 *    `createTasks` registry, streams log lines, and fails like a failed build),
 *    plus a fake adb. This covers the branch that matters most: a red test is a
 *    *result*, not a thrown error.
 * 3. **Real end-to-end.** A generated Gradle project with a real JUnit 4 test
 *    class, run by the real Gradle distribution through the real builder, whose
 *    real XML report is parsed by this module. It only runs when this machine has
 *    a Gradle-compatible JDK and a cached Gradle distribution; otherwise it
 *    prints SKIP with the exact reason. A real-device `am instrument` check is
 *    gated behind `FORGE_TEST_E2E=1`.
 *
 * Run:
 *   node `
 *     test/tests.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import { createSettings } from '../lib/settings.js'
import { createEnvironment } from '../lib/env.js'
import { createTasks } from '../lib/tasks.js'
import { createAdb } from '../lib/adb.js'
import { createGradleBuilder } from '../lib/build/gradle.js'
import {
  DEFAULT_RUNNER,
  MAX_CASES,
  UNIT_TEST_TASK,
  collectResultFiles,
  createTestRunner,
  parseAmInstrument,
  parseJUnitXml,
  summarizeCases,
} from '../lib/tests.js'

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0
let skipped = 0
const failures = []

/** Thrown by a case that cannot run in this environment (counted as SKIP). */
class SkipError extends Error {}

/** @param {string} name @param {() => Promise<void> | void} body */
async function check(name, body) {
  try {
    await body()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    if (error instanceof SkipError) {
      skipped += 1
      console.log(`SKIP ${name} — ${error.message}`)
      return
    }
    failed += 1
    failures.push(name)
    console.log(`FAIL ${name}`)
    console.log(`     ${String(error?.message ?? error).split('\n').join('\n     ')}`)
  }
}

/** Record a skipped case without failing the run. */
function skip(name, reason) {
  skipped += 1
  console.log(`SKIP ${name} — ${reason}`)
}

/**
 * Assert a value can be JSON round-tripped unchanged.
 *
 * Every folder in this plugin ends up in a tool result, and the executor rejects
 * `undefined` / `NaN` / class instances, so "no undefined anywhere" is a
 * contract worth asserting on every returned object.
 */
function assertLossless(value, where = 'result') {
  const walk = (node, at) => {
    if (node === undefined) throw new Error(`${at} 里出现了 undefined`)
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${at}[${index}]`))
      return
    }
    for (const [key, entry] of Object.entries(node)) walk(entry, `${at}.${key}`)
  }
  walk(value, where)
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${where} 不能无损 JSON 序列化`)
}

/** Empty (or create) a directory. */
async function fresh(dir) {
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  return dir
}

/** Write one file below `root`, creating parents. */
async function writeBelow(root, relative, text) {
  const target = path.join(root, ...relative.split('/'))
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, text, 'utf8')
  return target
}

/** Wait a bounded time. */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const logger = { debug: () => {}, warn: message => console.log(`     [warn] ${message}`) }
const WORK = await mkdtemp(path.join(tmpdir(), 'forge-tests-'))

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A complete Gradle/JUnit report: pass, failure, error, skipped. */
const XML_SIMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.example.CalcTest" tests="5" skipped="1" failures="2" errors="1" time="0.412">
  <properties/>
  <testcase name="adds" classname="com.example.CalcTest" time="0.01"/>
  <testcase name="divides" classname="com.example.CalcTest" time="0.02">
    <failure message="org.opentest4j.AssertionFailedError: expected: &lt;5&gt; but was: &lt;4&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected: <5> but was: <4>
\tat org.junit.jupiter.api.AssertionFailureBuilder.build(AssertionFailureBuilder.java:151)
\tat com.example.CalcTest.divides(CalcTest.java:42)
]]></failure>
  </testcase>
  <testcase name="explodes" classname="com.example.CalcTest" time="0.03">
    <error message="java.lang.NullPointerException: Cannot invoke &quot;String.length()&quot;" type="java.lang.NullPointerException"><![CDATA[java.lang.NullPointerException: Cannot invoke "String.length()"
\tat com.example.CalcTest.explodes(CalcTest.java:57)
\tat java.base/java.lang.reflect.Method.invoke(Method.java:580)
]]></error>
  </testcase>
  <testcase name="skippedOne" classname="com.example.CalcTest" time="0">
    <skipped/>
  </testcase>
  <testcase name="withOuter" classname="com.example.CalcTest$Inner" time="0.35">
    <failure message="boom"><![CDATA[boom
\tat com.example.CalcTest$Inner.&lt;init&gt;(CalcTest.java:88)
]]></failure>
  </testcase>
</testsuite>
`

/** Successful instrumentation: per-test status blocks, then the runner summary. */
const AM_OK = [
  'INSTRUMENTATION_STATUS: class=com.example.SmokeTest',
  'INSTRUMENTATION_STATUS: current=1',
  'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
  'INSTRUMENTATION_STATUS: numtests=3',
  'INSTRUMENTATION_STATUS: stream=',
  'com.example.SmokeTest:',
  'INSTRUMENTATION_STATUS: test=addition',
  'INSTRUMENTATION_STATUS_CODE: 1',
  'INSTRUMENTATION_STATUS: class=com.example.SmokeTest',
  'INSTRUMENTATION_STATUS: current=1',
  'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
  'INSTRUMENTATION_STATUS: stream=.',
  'INSTRUMENTATION_STATUS: test=addition',
  'INSTRUMENTATION_STATUS_CODE: 0',
  'INSTRUMENTATION_STATUS: class=com.example.SmokeTest',
  'INSTRUMENTATION_STATUS: current=2',
  'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
  'INSTRUMENTATION_STATUS: stream=.',
  'INSTRUMENTATION_STATUS: test=subtraction',
  'INSTRUMENTATION_STATUS_CODE: 0',
  'INSTRUMENTATION_STATUS: class=com.example.SmokeTest',
  'INSTRUMENTATION_STATUS: current=3',
  'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
  'INSTRUMENTATION_STATUS: stream=.',
  'INSTRUMENTATION_STATUS: test=division',
  'INSTRUMENTATION_STATUS_CODE: 0',
  'INSTRUMENTATION_RESULT: stream=',
  '',
  'Time: 1.234',
  '',
  'OK (3 tests)',
  '',
  '',
  'INSTRUMENTATION_CODE: -1',
  '',
].join('\n')

/** Failing instrumentation: one failure, raw-mode stack, then FAILURES!!!. */
const AM_FAIL = [
  'INSTRUMENTATION_STATUS: class=com.example.SmokeTest',
  'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
  'INSTRUMENTATION_STATUS: test=addition',
  'INSTRUMENTATION_STATUS_CODE: 0',
  'INSTRUMENTATION_STATUS: class=com.example.SmokeTest',
  'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
  'INSTRUMENTATION_STATUS: test=division',
  'INSTRUMENTATION_STATUS: stack=java.lang.AssertionError: expected:<4> but was:<0>',
  '\tat org.junit.Assert.fail(Assert.java:89)',
  '\tat com.example.SmokeTest.division(SmokeTest.java:23)',
  'INSTRUMENTATION_STATUS_CODE: -2',
  'INSTRUMENTATION_STATUS: class=com.example.SmokeTest',
  'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
  'INSTRUMENTATION_STATUS: test=subtraction',
  'INSTRUMENTATION_STATUS_CODE: 0',
  'INSTRUMENTATION_RESULT: stream=',
  '',
  'Time: 2.5',
  '',
  'FAILURES!!!',
  'Tests run: 3,  Failures: 1',
  '',
  '',
  'INSTRUMENTATION_CODE: -1',
  '',
].join('\n')

/** The Activity Manager refusing to start the instrumentation at all. */
const AM_NOT_FOUND = [
  'INSTRUMENTATION_STATUS: id=ActivityManagerService',
  'INSTRUMENTATION_STATUS: Error=Unable to find instrumentation info for: ComponentInfo{com.nope.test/androidx.test.runner.AndroidJUnitRunner}',
  'INSTRUMENTATION_STATUS_CODE: -1',
  'android.util.AndroidException: INSTRUMENTATION_FAILED: com.nope.test/androidx.test.runner.AndroidJUnitRunner',
  '\tat com.android.internal.os.BaseCommand.run(BaseCommand.java:62)',
].join('\n')

/** Build a report with `count` cases; `failAt` (1-based) marks one as failed. */
function buildReportXml({ suite = 'com.example.BigTest', count, failAt = 0, seconds = 0.01 }) {
  const cases = []
  for (let index = 1; index <= count; index += 1) {
    const name = `case${String(index).padStart(3, '0')}`
    const body = index === failAt
      ? `<failure message="boom ${index}"><![CDATA[boom ${index}\n\tat com.example.BigTest.${name}(BigTest.java:${index})\n]]></failure>`
      : ''
    cases.push(`  <testcase name="${name}" classname="${suite}" time="${seconds}">${body}</testcase>`)
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${suite}" tests="${count}" failures="${failAt === 0 ? 0 : 1}" errors="0" skipped="0" time="${(count * seconds).toFixed(3)}">\n${cases.join('\n')}\n</testsuite>\n`
}

// ---------------------------------------------------------------------------
// 1. JUnit XML
// ---------------------------------------------------------------------------

await check('parseJUnitXml 读出 通过/失败/错误/跳过 四种状态与套件汇总', () => {
  const parsed = parseJUnitXml(XML_SIMPLE)
  assertLossless(parsed, 'parseJUnitXml')
  assert.equal(parsed.suites.length, 1)
  const suite = parsed.suites[0]
  assert.equal(suite.name, 'com.example.CalcTest')
  assert.equal(suite.tests, 5)
  assert.equal(suite.failures, 2)
  assert.equal(suite.errors, 1)
  assert.equal(suite.skipped, 1)
  assert.equal(suite.timeSec, 0.412)
  assert.equal(parsed.cases.length, 5)
  assert.deepEqual(parsed.cases.map(entry => entry.status), ['passed', 'failed', 'error', 'skipped', 'failed'])
  assert.deepEqual(parsed.totals, { tests: 5, failures: 2, errors: 1, skipped: 1 })
})

await check('parseJUnitXml 的 failure/error 消息解码实体，file/line 指向用户代码', () => {
  const parsed = parseJUnitXml(XML_SIMPLE)
  const failure = parsed.cases[1]
  // The `message` attribute is entity-encoded (`&lt;5&gt;`) and must come back raw.
  assert.equal(failure.failureMessage, 'org.opentest4j.AssertionFailedError: expected: <5> but was: <4>')
  // The first stack frame is JUnit's own class; the location must skip it.
  assert.equal(failure.file, 'CalcTest.java')
  assert.equal(failure.line, 42)

  const error = parsed.cases[2]
  assert.equal(error.failureMessage, 'java.lang.NullPointerException: Cannot invoke "String.length()"')
  assert.equal(error.file, 'CalcTest.java')
  assert.equal(error.line, 57)
  assert.equal(error.status, 'error')

  // A CDATA trace may carry XML-ish text (`<init>`), and a nested class still resolves.
  const outer = parsed.cases[4]
  assert.equal(outer.classname, 'com.example.CalcTest$Inner')
  assert.equal(outer.file, 'CalcTest.java')
  assert.equal(outer.line, 88)

  // Passed and skipped cases have no location and no failure message.
  assert.equal(parsed.cases[0].failureMessage, '')
  assert.equal(parsed.cases[0].file, '')
  assert.equal(parsed.cases[0].line, 0)
  assert.equal(parsed.cases[3].failureMessage, '')
})

await check('parseJUnitXml 处理 <testsuites> 包装、BOM、注释与缺失 classname', () => {
  const wrapped = `\uFEFF<testsuites>
  <testsuite name="s.one" tests="1">
    <!-- <testcase name="ghost" classname="s.Ghost"/> -->
    <testcase name="real" classname="s.one.Real" time="0.5"/>
  </testsuite>
  <testsuite name="s.two" tests="1">
    <testcase name="unqualified" time="0.25"><skipped message="not today"/></testcase>
  </testsuite>
</testsuites>`
  const parsed = parseJUnitXml(wrapped)
  assertLossless(parsed, 'parseJUnitXml(testsuites)')
  assert.equal(parsed.suites.length, 2)
  assert.deepEqual(parsed.suites.map(suite => suite.name), ['s.one', 's.two'])
  assert.equal(parsed.cases.length, 2, 'a commented-out testcase must not be counted')
  assert.deepEqual(parsed.cases.map(entry => entry.name), ['real', 'unqualified'])
  // A missing classname belongs to the class the suite is named after.
  assert.equal(parsed.cases[1].classname, 's.two')
  assert.equal(parsed.cases[1].status, 'skipped')
  assert.equal(parsed.totals.tests, 2)
})

await check('parseJUnitXml 对畸形/截断的 XML 不抛异常且保留能读到的用例', () => {
  const truncated = '<testsuite name="cut" tests="2"><testcase name="a" classname="c.A" time="0.1"/>'
  const parsed = parseJUnitXml(truncated)
  assertLossless(parsed, 'parseJUnitXml(truncated)')
  assert.equal(parsed.suites.length, 1)
  assert.equal(parsed.suites[0].tests, 2, 'the declared count is kept verbatim')
  assert.equal(parsed.cases.length, 1, 'the parsed cases are what the totals count')
  assert.deepEqual(parsed.totals, { tests: 1, failures: 0, errors: 0, skipped: 0 })

  // Unclosed testcase: keep the case, it just has no children.
  const unclosed = parseJUnitXml('<testsuite name="c"><testcase name="solo" classname="c.Solo" time="0.2">')
  assert.equal(unclosed.cases.length, 1)
  assert.equal(unclosed.cases[0].status, 'passed')
  assert.equal(unclosed.cases[0].timeSec, 0.2)

  for (const garbage of ['', 'not xml at all', '<<<>>>', '<testsuites></testsuites>', null, undefined]) {
    const empty = parseJUnitXml(garbage)
    assert.deepEqual(empty.suites, [])
    assert.deepEqual(empty.cases, [])
    assert.deepEqual(empty.totals, { tests: 0, failures: 0, errors: 0, skipped: 0 })
  }
})

await check('parseJUnitXml 不会把 <failures> 当成 <failure>', () => {
  const parsed = parseJUnitXml(`<testsuite name="s">
  <testcase name="odd" classname="s.Odd"><failures count="1"/></testcase>
</testsuite>`)
  assert.equal(parsed.cases.length, 1)
  assert.equal(parsed.cases[0].status, 'passed')
})

await check('parseJUnitXml 解码数字实体与 &apos;', () => {
  const parsed = parseJUnitXml(`<testsuite name="s"><testcase name="e" classname="s.E">
  <failure message="it&apos;s &#65; &#x42;">it&apos;s</failure>
</testcase></testsuite>`)
  assert.equal(parsed.cases[0].failureMessage, "it's A B")
})

// ---------------------------------------------------------------------------
// 2. summarizeCases
// ---------------------------------------------------------------------------

await check('summarizeCases 汇总计数、耗时、最慢用例与失败清单', () => {
  const cases = parseJUnitXml(XML_SIMPLE).cases
  const summary = summarizeCases(cases)
  assertLossless(summary, 'summarizeCases')
  assert.equal(summary.total, 5)
  assert.equal(summary.passed, 1)
  assert.equal(summary.failed, 3, 'errors count as failures for a red/green verdict')
  assert.equal(summary.skipped, 1)
  assert.equal(summary.durationMs, 410)
  assert.deepEqual(summary.slowest.map(entry => entry.name), [
    'com.example.CalcTest$Inner#withOuter',
    'com.example.CalcTest#explodes',
    'com.example.CalcTest#divides',
    'com.example.CalcTest#adds',
  ])
  assert.deepEqual(summary.slowest.map(entry => entry.timeMs), [350, 30, 20, 10])
  assert.equal(summary.failures.length, 3)
  assert.equal(summary.failures[0].name, 'com.example.CalcTest#divides')
  assert.match(summary.failures[0].message, /expected: <5> but was: <4>/)
})

await check('summarizeCases 容忍空输入与坏数据', () => {
  const empty = summarizeCases([])
  assert.deepEqual(empty, { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 0, slowest: [], failures: [] })
  assert.equal(summarizeCases(null).total, 0)
  const junk = summarizeCases([
    null,
    { name: 'x', classname: '', status: 'mystery', timeSec: 'nope' },
    { name: 'y', status: 'failed', timeSec: -1 },
  ])
  assert.equal(junk.total, 2)
  assert.equal(junk.passed, 1, 'an unknown status is treated as a pass, not hidden')
  assert.equal(junk.failed, 1)
  assert.equal(junk.durationMs, 0, 'a negative time must not subtract from the total')
  assert.equal(junk.slowest.length, 0)
  assert.equal(junk.failures[0].name, 'y', 'a case with no classname is labelled by its name')
})

await check('summarizeCases 只保留最慢 5 个与最多 50 条失败', () => {
  const cases = Array.from({ length: 60 }, (_, index) => ({
    name: `c${index}`,
    classname: 's.C',
    status: 'failed',
    timeSec: index / 10,
    failureMessage: `m${index}`,
  }))
  const summary = summarizeCases(cases)
  assert.equal(summary.slowest.length, 5)
  assert.equal(summary.slowest[0].timeMs, 5_900)
  assert.equal(summary.failures.length, 50)
  assert.equal(summary.total, 60)
})

// ---------------------------------------------------------------------------
// 3. am instrument
// ---------------------------------------------------------------------------

await check('parseAmInstrument 读懂 OK (3 tests) 与逐条状态码', () => {
  const parsed = parseAmInstrument(AM_OK)
  assertLossless(parsed, 'parseAmInstrument(ok)')
  assert.equal(parsed.ok, true)
  assert.equal(parsed.code, -1)
  assert.equal(parsed.tests, 3)
  assert.equal(parsed.failures, 0)
  assert.equal(parsed.ignored, 0)
  assert.match(parsed.message, /仪器化测试通过：3 个用例/)
  assert.match(parsed.output, /OK \(3 tests\)/)
  assert.match(parsed.output, /Time: 1\.234/)
})

await check('parseAmInstrument 读懂 FAILURES!!! 与 Tests run 汇总', () => {
  const parsed = parseAmInstrument(AM_FAIL)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.code, -1, 'INSTRUMENTATION_CODE stays -1 even for a failed run')
  assert.equal(parsed.tests, 3)
  assert.equal(parsed.failures, 1)
  assert.match(parsed.message, /仪器化测试失败：3 个用例，1 个失败/)
  // The failure stack (a `stack=` continuation) must survive into the output.
  assert.match(parsed.output, /expected:<4> but was:<0>/)
  assert.match(parsed.output, /SmokeTest\.division\(SmokeTest\.java:23\)/)
})

await check('parseAmInstrument 识别 INSTRUMENTATION_FAILED（包没装）', () => {
  const parsed = parseAmInstrument(AM_NOT_FOUND)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.tests, 0, 'nothing ran, so no test may be invented from the -1 status')
  assert.equal(parsed.failures, 0)
  assert.equal(parsed.code, null, 'there is no INSTRUMENTATION_CODE line in this output')
  assert.match(parsed.message, /仪器化测试没能启动/)
  assert.match(parsed.message, /Unable to find instrumentation/)
})

await check('parseAmInstrument 在没有汇总行时用状态码计数（含忽略）', () => {
  const raw = [
    'INSTRUMENTATION_STATUS: test=passing',
    'INSTRUMENTATION_STATUS_CODE: 0',
    'INSTRUMENTATION_STATUS: test=ignored',
    'INSTRUMENTATION_STATUS_CODE: -3',
    'INSTRUMENTATION_CODE: -1',
  ].join('\n')
  const parsed = parseAmInstrument(raw)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.tests, 2)
  assert.equal(parsed.failures, 0)
  assert.equal(parsed.ignored, 1)
  assert.match(parsed.message, /1 个忽略/)

  const assumption = parseAmInstrument([
    'INSTRUMENTATION_STATUS: test=assumed',
    'INSTRUMENTATION_STATUS_CODE: -4',
    'INSTRUMENTATION_STATUS_CODE: 0',
    'INSTRUMENTATION_CODE: -1',
  ].join('\n'))
  assert.equal(assumption.ignored, 1)
  assert.equal(assumption.failures, 0)
  assert.equal(assumption.ok, true)
})

await check('parseAmInstrument 对空/垃圾输出返回未完成且不抛异常', () => {
  for (const garbage of ['', 'adb: device offline', 'INSTRUMENTATION_STATUS: class=X']) {
    const parsed = parseAmInstrument(garbage)
    assertLossless(parsed, 'parseAmInstrument(garbage)')
    assert.equal(parsed.ok, false)
    assert.equal(parsed.code, null)
    assert.equal(parsed.tests, 0)
    assert.match(parsed.message, /没有正常结束/)
  }
})

await check('parseAmInstrument 把 shortMsg 视为失败并写进提示', () => {
  const parsed = parseAmInstrument([
    'INSTRUMENTATION_RESULT: shortMsg=Process crashed.',
    'INSTRUMENTATION_CODE: -1',
  ].join('\n'))
  assert.equal(parsed.ok, false)
  assert.match(parsed.message, /Process crashed/)
})

// ---------------------------------------------------------------------------
// 4. collectResultFiles
// ---------------------------------------------------------------------------

const treeRoot = await fresh(path.join(WORK, 'project'))

await check('collectResultFiles 只认 Gradle 的结果目录，不认源码或 APK', async () => {
  await writeBelow(treeRoot, 'app/build/test-results/testDebugUnitTest/TEST-com.example.CalcTest.xml', XML_SIMPLE)
  await writeBelow(treeRoot, 'app/build/test-results/testDebugUnitTest/TEST-com.example.OtherTest.xml', XML_SIMPLE)
  await writeBelow(treeRoot, 'lib/build/test-results/testReleaseUnitTest/TEST-com.example.LibTest.xml', XML_SIMPLE)
  await writeBelow(treeRoot, 'app/build/outputs/androidTest-results/connected/debug/TEST-com.example.SmokeTest.xml', XML_SIMPLE)
  // Things that look related but are not JUnit reports.
  await writeBelow(treeRoot, 'app/build/outputs/androidTest-results/connected/debug/report.json', '{"ok":true}')
  await writeBelow(treeRoot, 'app/build/outputs/apk/debug/app-debug.apk', 'PK\u0003\u0004')
  await writeBelow(treeRoot, 'src/test/resources/TEST-should-not-appear.xml', XML_SIMPLE)

  const unit = await collectResultFiles(treeRoot, 'unit')
  assertLossless(unit, 'collectResultFiles(unit)')
  assert.equal(unit.length, 3)
  assert.ok(unit.every(entry => entry.kind === 'unit'))
  assert.ok(unit.every(entry => entry.relative.includes('/build/test-results/')), JSON.stringify(unit.map(entry => entry.relative)))
  assert.ok(unit.every(entry => entry.relative.endsWith('.xml')))
  assert.ok(!unit.some(entry => entry.relative.includes('src/')), 'source trees are never scanned')
  assert.ok(!unit.some(entry => entry.relative.includes('androidTest')), 'connected results are not unit results')
  assert.equal(unit.filter(entry => entry.relative.startsWith('lib/')).length, 1, 'a second module is found too')

  const instrumented = await collectResultFiles(treeRoot, 'instrumented')
  assert.equal(instrumented.length, 1)
  assert.equal(instrumented[0].kind, 'instrumented')
  assert.match(instrumented[0].relative, /^app\/build\/outputs\/androidTest-results\/connected\/debug\/TEST-.*\.xml$/)

  // Scoping to one Gradle task is what keeps a debug run from reading a release
  // variant's report.
  const scoped = await collectResultFiles(treeRoot, 'unit', { task: 'testDebugUnitTest' })
  assert.equal(scoped.length, 2)
  assert.ok(scoped.every(entry => entry.relative.includes('/test-results/testDebugUnitTest/')))
  const scopedRelease = await collectResultFiles(treeRoot, 'unit', { task: 'testReleaseUnitTest' })
  assert.equal(scopedRelease.length, 1)
  assert.ok(scopedRelease.every(entry => entry.relative.startsWith('lib/')))
})

await check('collectResultFiles 按 mtime 倒序并支持 sinceMs 过滤', async () => {
  const old = Date.now() - 600_000
  for (const entry of await collectResultFiles(treeRoot, 'unit')) {
    await utimes(entry.path, new Date(old) / 1000, new Date(old) / 1000)
  }
  const sorted = await collectResultFiles(treeRoot, 'unit')
  assert.equal(sorted.length, 3)
  assert.ok(sorted[0].mtimeMs <= sorted[1].mtimeMs, 'newest first')

  const freshOnly = await collectResultFiles(treeRoot, 'unit', { sinceMs: Date.now() - 60_000 })
  assert.deepEqual(freshOnly, [], 'a report older than the run must not be attributed to it')
  const wide = await collectResultFiles(treeRoot, 'unit', { sinceMs: Date.now() - 3_600_000 })
  assert.equal(wide.length, 3)
  const capped = await collectResultFiles(treeRoot, 'unit', { max: 2 })
  assert.equal(capped.length, 2)
})

await check('collectResultFiles 对不存在的目录返回空数组', async () => {
  assert.deepEqual(await collectResultFiles(path.join(WORK, 'nope'), 'unit'), [])
  assert.deepEqual(await collectResultFiles(path.join(WORK, 'nope'), 'instrumented'), [])
  assert.deepEqual(await collectResultFiles('', 'unit'), [])
})

// ---------------------------------------------------------------------------
// 5. The runner against fakes
// ---------------------------------------------------------------------------

const settingsFile = path.join(WORK, 'settings.json')
const settings = createSettings({ filePath: settingsFile, logger })
await settings.ready()
const tasks = createTasks({ logger })
const fakeEnv = { get: () => ({ tools: { adb: '' } }) }

/** Write one report at the exact path AGP/Gradle use for unit tests. */
async function writeUnitReport(projectDir, text, name = 'TEST-com.example.CalcTest.xml') {
  await writeBelow(projectDir, `app/build/test-results/testDebugUnitTest/${name}`, text)
}

/**
 * Stand-in for `createGradleBuilder`.
 *
 * It mimics the two things `runGradleTests` depends on: a `build()` call with
 * `wait: false` that registers a real task (so cancellation and waiting go
 * through the real registry), and a failed build that throws out of the task.
 */
function fakeGradle({ report, taskOk = true, lines = [], calls = [] } = {}) {
  const runBody = async (input, control) => {
    for (const line of lines) control.log(line)
    for (const line of lines) input.onLine?.(line)
    if (report !== undefined) await writeUnitReport(input.projectDir, report)
    if (!taskOk) throw new Error('Gradle 构建失败：测试任务失败。')
    return { ok: true, output: 'BUILD SUCCESSFUL in 1s', message: '构建成功', durationMs: 12, apkPaths: [] }
  }
  return {
    calls,
    async build(input) {
      calls.push(input)
      if (input.wait === false) {
        const started = tasks.start({
          kind: 'build-gradle',
          title: `Gradle 构建：${path.basename(input.projectDir)}`,
          run: control => runBody(input, control),
        })
        return { ok: true, taskId: started.id, apkPaths: [], durationMs: 0, output: '', message: '已开始' }
      }
      const control = { log: () => {}, progress: () => {}, signal: input.signal ?? new AbortController().signal, setPid: () => {} }
      try {
        const result = await runBody(input, control)
        return result
      } catch (error) {
        return { ok: false, apkPaths: [], durationMs: 1, output: '', message: String(error?.message ?? error) }
      }
    },
  }
}

/**
 * A Gradle stand-in whose task only settles when it is aborted.
 *
 * A real build stops when its process is killed, and `runProcess` then rejects;
 * this promise behaves the same way, which is what makes both the cancellation
 * and the dispose paths testable without a real Gradle.
 */
function stallingGradle() {
  return {
    build: async input => {
      if (input.wait === false) {
        const started = tasks.start({
          kind: 'build-gradle',
          title: 'stall',
          run: control => new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve({ ok: true, output: '', message: 'done', durationMs: 1 }), 5_000)
            control.signal.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(new Error('已取消'))
            }, { once: true })
          }),
        })
        return { ok: true, taskId: started.id }
      }
      return { ok: true, output: '', message: '', durationMs: 1 }
    },
  }
}

/** Fake adb facade: canned device rows and canned `shell` output. */function fakeAdb({ rows = [{ serial: 'emulator-5554', state: 'device' }], stdout = '', ok = true, result } = {}) {
  const calls = []
  return {
    calls,
    async devices() {
      return { ok: true, rows, error: '' }
    },
    async shell(serial, argv, options) {
      calls.push({ serial, argv, options })
      if (result !== undefined) return result
      return { ok, code: ok ? 0 : 1, stdout, stderr: '', cancelled: false, timedOut: false }
    },
  }
}

const runnerFor = overrides => createTestRunner({
  env: fakeEnv,
  settings,
  tasks,
  logger,
  now: () => Date.now(),
  ...overrides,
})

await check('runGradleTests：失败的用例是结果，不是抛出的异常', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-fail'))
  const gradle = fakeGradle({ report: XML_SIMPLE, lines: ['> Task :app:testDebugUnitTest FAILED'] })
  const runner = runnerFor({ gradle, adb: fakeAdb() })
  const run = await runner.runGradleTests({ projectDir })
  assertLossless(run, 'runGradleTests(fail)')
  assert.equal(run.ok, false)
  assert.equal(run.mode, 'unit')
  assert.equal(run.taskOk, true, 'the fake task succeeded; the red case is what fails the run')
  assert.equal(run.summary.total, 5)
  assert.equal(run.summary.failed, 3)
  assert.equal(run.results.length, 5)
  // The failing cases survive the round trip (order is the report's, until the
  // 500-case cap reorders failures to the front).
  assert.equal(run.results.filter(entry => entry.status === 'failed').length, 2)
  assert.equal(run.results.filter(entry => entry.status === 'error').length, 1)
  assert.equal(run.results.filter(entry => entry.status === 'skipped').length, 1)
  assert.equal(run.results.find(entry => entry.name === 'divides').file, 'CalcTest.java')
  assert.equal(run.files.length, 1)
  assert.equal(run.files[0].kind, 'unit')
  assert.equal(run.files[0].cases, 5)
  assert.equal(run.truncated, 0)
  assert.match(run.message, /^单元测试：5 个用例，1 通过、3 失败、1 跳过（/)
  assert.match(run.message, /（[\d.]+ (?:毫秒|秒)）。$/)
  assert.ok(run.output.length > 0 && run.output.length <= 7_000, `output length ${run.output.length}`)
  await runner.dispose()
})

await check('runGradleTests：全绿时 ok=true，并且 filter 变成 --tests', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-pass'))
  const gradle = fakeGradle({ report: buildReportXml({ count: 3 }) })
  const runner = runnerFor({ gradle, adb: fakeAdb() })
  const run = await runner.runGradleTests({ projectDir, filter: 'com.example.BigTest.case001', extraArgs: ['--offline'] })
  assertLossless(run, 'runGradleTests(pass)')
  assert.equal(run.ok, true)
  assert.equal(run.taskOk, true)
  assert.equal(run.summary.total, 3)
  assert.equal(run.summary.passed, 3)
  assert.match(run.message, /^单元测试通过：3 个用例（/)
  const graded = gradle.calls[0]
  assert.deepEqual(graded.tasks, [UNIT_TEST_TASK])
  assert.deepEqual(graded.extraArgs, ['--offline', '--tests', 'com.example.BigTest.case001'], 'the caller args come first, then --tests')
  await runner.dispose()
})

await check('runGradleTests：Gradle 在产出报告前失败时，把最后一条错误写进提示', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-broken'))
  const gradle = fakeGradle({
    taskOk: false,
    lines: [
      '> Task :app:testDebugUnitTest FAILED',
      '',
      '* What went wrong:',
      "Execution failed for task ':app:testDebugUnitTest'.",
      '> There were failing tests.',
      '',
      '* Try:',
      'Run with --stacktrace option to get the stack trace.',
      '',
      'BUILD FAILED in 3s',
    ],
  })
  const runner = runnerFor({ gradle, adb: fakeAdb() })
  const run = await runner.runGradleTests({ projectDir })
  assert.equal(run.ok, false)
  assert.equal(run.taskOk, false)
  assert.equal(run.summary.total, 0)
  assert.deepEqual(run.results, [])
  assert.match(run.message, /单元测试失败：Gradle 在产出测试报告之前就失败了/)
  assert.match(run.message, /Execution failed for task/)
  assert.ok(run.output.length > 0, 'the streamed log must survive a failed build')
  await runner.dispose()
})

await check('runGradleTests：任务成功但没有新报告时，说明用的是上一次的结果', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-reuse'))
  // A report from an earlier run, older than the mtime tolerance.
  const previous = await writeBelow(
    projectDir,
    'app/build/test-results/testDebugUnitTest/TEST-com.example.CalcTest.xml',
    buildReportXml({ count: 2 }),
  )
  const old = Date.now() - 60_000
  await utimes(previous, new Date(old), new Date(old))
  // This run succeeds without writing anything, the way an UP-TO-DATE test task does.
  const runner = runnerFor({ gradle: fakeGradle({}), adb: fakeAdb() })
  const run = await runner.runGradleTests({ projectDir })
  assert.equal(run.ok, true)
  assert.equal(run.summary.total, 2)
  assert.match(run.message, /用的是上一次运行的结果/)
  assert.ok(run.files.length > 0)
  await runner.dispose()
})

await check('runGradleTests：Gradle 失败时不会把上一次的报告当成本次结果', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-stale'))
  const previous = await writeBelow(
    projectDir,
    'app/build/test-results/testDebugUnitTest/TEST-com.example.CalcTest.xml',
    buildReportXml({ count: 3 }),
  )
  const old = Date.now() - 60_000
  await utimes(previous, new Date(old), new Date(old))
  const runner = runnerFor({
    gradle: fakeGradle({ taskOk: false, lines: ["Execution failed for task ':app:testDebugUnitTest'."] }),
    adb: fakeAdb(),
  })
  const run = await runner.runGradleTests({ projectDir })
  assert.equal(run.ok, false)
  assert.equal(run.summary.total, 0, 'a stale report must not be attributed to a failed run')
  assert.deepEqual(run.files, [])
  assert.match(run.message, /单元测试失败/)
  await runner.dispose()
})

await check('runGradleTests：结果超过 500 条时保留失败用例并报告截断数', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-many'))
  const report = buildReportXml({ count: MAX_CASES + 2, failAt: MAX_CASES + 2 })
  const runner = runnerFor({ gradle: fakeGradle({ report }), adb: fakeAdb() })
  const run = await runner.runGradleTests({ projectDir })
  assert.equal(run.summary.total, MAX_CASES + 2)
  assert.equal(run.summary.failed, 1)
  assert.equal(run.results.length, MAX_CASES)
  assert.equal(run.truncated, 2)
  assert.equal(run.results[0].status, 'failed', 'the failing case is the one that must never be dropped')
  assert.match(run.message, /另有 2 个未列出/)
  await runner.dispose()
})

await check('runGradleTests：没有任务注册表时走 build({wait:true}) 的兜底路径', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-notasks'))
  const gradle = fakeGradle({ report: buildReportXml({ count: 2 }) })
  const runner = runnerFor({ gradle, adb: fakeAdb(), tasks: undefined })
  const run = await runner.runGradleTests({ projectDir })
  assert.equal(run.ok, true)
  assert.equal(run.summary.total, 2)
  assert.equal(gradle.calls[0].wait, true)
  await runner.dispose()
})

await check('runGradleTests：仪器化测试缺少设备时先报前置条件，不跑 Gradle', async () => {
  const projectDir = await fresh(path.join(WORK, 'inst-noddevice'))
  const gradle = fakeGradle({ report: XML_SIMPLE })
  const runner = runnerFor({ gradle, adb: fakeAdb({ rows: [] }) })
  const run = await runner.runGradleTests({ projectDir, mode: 'instrumented' })
  assertLossless(run, 'runGradleTests(no device)')
  assert.equal(run.ok, false)
  assert.equal(run.mode, 'instrumented')
  assert.equal(run.taskOk, false)
  assert.match(run.message, /仪器化测试需要一台已连接的设备/)
  assert.match(run.message, /启动模拟器|连上手机/)
  assert.equal(gradle.calls.length, 0, 'no Gradle run should be attempted without a device')

  const unauthorized = runnerFor({
    gradle,
    adb: fakeAdb({ rows: [{ serial: 'emulator-5554', state: 'unauthorized' }] }),
  })
  const blocked = await unauthorized.runGradleTests({ projectDir, mode: 'instrumented' })
  assert.match(blocked.message, /unauthorized/)
  assert.match(blocked.message, /允许 USB 调试/)
  assert.equal(gradle.calls.length, 0)
  await runner.dispose()
  await unauthorized.dispose()
})

await check('runGradleTests：仪器化测试有设备时会跑 connectedDebugAndroidTest', async () => {
  const projectDir = await fresh(path.join(WORK, 'inst-ok'))
  const gradle = fakeGradle({ report: XML_SIMPLE })
  const adb = fakeAdb({ rows: [{ serial: 'emulator-5554', state: 'device' }] })
  const runner = runnerFor({ gradle, adb })
  // Give the connected report its own (instrumented) layout, otherwise this run
  // finds nothing — which is also a case worth asserting below.
  const run = await runner.runGradleTests({ projectDir, mode: 'instrumented' })
  assert.equal(run.mode, 'instrumented')
  assert.deepEqual(gradle.calls[0].tasks, ['connectedDebugAndroidTest'])
  assert.equal(run.summary.total, 0, 'the fake wrote a unit-layout report, not a connected one')
  assert.equal(run.taskOk, true)
  assert.match(run.message, /仪器化测试：Gradle 任务成功，但没有产出任何测试报告/)
  await runner.dispose()
})

await check('runGradleTests：instrumented + filter 直接报错并指路 amInstrument', async () => {
  const projectDir = await fresh(path.join(WORK, 'inst-filter'))
  const runner = runnerFor({ gradle: fakeGradle({ report: XML_SIMPLE }), adb: fakeAdb() })
  await assert.rejects(
    () => runner.runGradleTests({ projectDir, mode: 'instrumented', filter: 'com.example.FooTest' }),
    /amInstrument/,
  )
  await runner.dispose()
})

await check('runGradleTests：参数校验给中文提示而不是抛异常', async () => {
  const runner = runnerFor({ gradle: fakeGradle({}), adb: fakeAdb() })
  const noDir = await runner.runGradleTests({})
  assert.equal(noDir.ok, false)
  assert.match(noDir.message, /需要给出工程目录/)

  const badDir = await runner.runGradleTests({ projectDir: path.join(WORK, 'does-not-exist') })
  assert.equal(badDir.ok, false)
  assert.match(badDir.message, /工程目录不存在/)

  const badMode = await runner.runGradleTests({ projectDir: WORK, mode: 'smoke' })
  assert.equal(badMode.ok, false)
  assert.match(badMode.message, /不认识的测试类型：smoke/)

  const badFilter = await runner.runGradleTests({ projectDir: WORK, filter: '-x' })
  assert.equal(badFilter.ok, false)
  assert.match(badFilter.message, /过滤条件不合法/)

  const cancelled = await runner.runGradleTests({ projectDir: WORK, signal: AbortSignal.abort() })
  assert.equal(cancelled.ok, false)
  assert.match(cancelled.message, /已取消/)
  await runner.dispose()
})

await check('runGradleTests：中途取消会真的取消 Gradle 任务', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-cancel'))
  const runner = runnerFor({ gradle: stallingGradle(), adb: fakeAdb() })
  const controller = new AbortController()
  const pending = runner.runGradleTests({ projectDir, signal: controller.signal })
  await delay(60)
  controller.abort()
  const run = await pending
  assert.equal(run.ok, false)
  assert.equal(run.cancelled, true)
  assert.match(run.message, /取消/)
  await runner.dispose()
})

await check('dispose()：插件卸载时停掉正在跑的测试任务', async () => {
  const projectDir = await fresh(path.join(WORK, 'unit-dispose'))
  const runner = runnerFor({ gradle: stallingGradle(), adb: fakeAdb() })
  const pending = runner.runGradleTests({ projectDir })
  await delay(60)
  await runner.dispose()
  const run = await pending
  assert.equal(run.ok, false)
  assert.equal(run.cancelled, true)
  assert.match(run.message, /取消/)
})

await check('amInstrument：命令形状、解析与中文结论', async () => {
  const adb = fakeAdb({ stdout: AM_OK })
  const runner = runnerFor({ gradle: fakeGradle({}), adb })
  const run = await runner.amInstrument({
    serial: 'emulator-5554',
    package: 'com.example.app.test',
    filter: 'com.example.SmokeTest#addition',
  })
  assertLossless(run, 'amInstrument(ok)')
  assert.equal(run.ok, true)
  assert.equal(run.code, -1)
  assert.equal(run.tests, 3)
  assert.equal(run.failures, 0)
  assert.equal(run.component, `com.example.app.test/${DEFAULT_RUNNER}`)
  assert.match(run.message, /仪器化测试通过：3 个用例/)
  assert.equal(adb.calls.length, 1)
  assert.equal(adb.calls[0].serial, 'emulator-5554')
  assert.deepEqual(adb.calls[0].argv, [
    'am', 'instrument', '-w', '-r',
    '-e', 'class', 'com.example.SmokeTest#addition',
    `com.example.app.test/${DEFAULT_RUNNER}`,
  ])
  assert.equal(adb.calls[0].options.signal.aborted, false)
  assert.ok(adb.calls[0].options.timeoutMs >= 10_000)
  await runner.dispose()
})

await check('amInstrument：不给 filter 时不传 -e class，runner 可覆盖', async () => {
  const adb = fakeAdb({ stdout: AM_OK })
  const runner = runnerFor({ gradle: fakeGradle({}), adb })
  const run = await runner.amInstrument({ package: 'com.example.app.test', runner: 'com.example.CustomRunner' })
  assert.equal(run.ok, true)
  assert.deepEqual(adb.calls[0].argv, ['am', 'instrument', '-w', '-r', 'com.example.app.test/com.example.CustomRunner'])
  assert.equal(adb.calls[0].serial, '', 'no serial means "the only device" for adb')
  await runner.dispose()
})

await check('amInstrument：失败输出、包名校验、adb 异常与超时', async () => {
  const failing = runnerFor({ gradle: fakeGradle({}), adb: fakeAdb({ stdout: AM_FAIL }) })
  const failure = await failing.amInstrument({ package: 'com.example.app.test' })
  assert.equal(failure.ok, false)
  assert.equal(failure.failures, 1)
  assert.match(failure.message, /仪器化测试失败：3 个用例，1 个失败/)
  await failing.dispose()

  const runner = runnerFor({ gradle: fakeGradle({}), adb: fakeAdb() })
  const badPackage = await runner.amInstrument({ package: 'com.example/app .test' })
  assert.equal(badPackage.ok, false)
  assert.match(badPackage.message, /包名不合法/)
  const emptyPackage = await runner.amInstrument({})
  assert.match(emptyPackage.message, /需要给出测试包名/)
  const badFilter = await runner.amInstrument({ package: 'com.example.app.test', filter: 'a\nb' })
  assert.match(badFilter.message, /过滤条件不合法/)
  const badRunner = await runner.amInstrument({ package: 'com.example.app.test', runner: 'not a class' })
  assert.match(badRunner.message, /测试组件不合法/)

  const throwing = runnerFor({
    gradle: fakeGradle({}),
    adb: { devices: async () => ({ ok: true, rows: [] }), shell: async () => { throw new Error('device offline') } },
  })
  const broken = await throwing.amInstrument({ package: 'com.example.app.test' })
  assert.equal(broken.ok, false)
  assert.match(broken.message, /无法执行 adb shell am instrument/)
  assert.match(broken.message, /device offline/)
  await throwing.dispose()

  const timingOut = runnerFor({
    gradle: fakeGradle({}),
    adb: fakeAdb({ result: { ok: false, code: null, stdout: '', stderr: '', timedOut: true } }),
  })
  const timeout = await timingOut.amInstrument({ package: 'com.example.app.test', timeoutMs: 30_000 })
  assert.equal(timeout.ok, false)
  assert.match(timeout.message, /超过 30 秒仍未结束/)
  await timingOut.dispose()

  const crashing = runnerFor({
    gradle: fakeGradle({}),
    adb: fakeAdb({ result: { ok: false, code: 1, stdout: '', stderr: 'error: no devices/emulators found' } }),
  })
  const crash = await crashing.amInstrument({ package: 'com.example.app.test' })
  assert.equal(crash.ok, false)
  assert.match(crash.message, /no devices\/emulators found/)
  await crashing.dispose()
  await runner.dispose()
})

await check('amInstrument：没有 adb facade 时用 env 里的 adb 路径走 execImpl', async () => {
  await settings.updateSection('paths', { adb: 'E:/fake/platform-tools/adb.exe' })
  const calls = []
  const execImpl = async (command, args, options) => {
    calls.push({ command, args, options })
    return { ok: true, code: 0, stdout: AM_OK, stderr: '' }
  }
  const runner = createTestRunner({
    env: fakeEnv,
    settings,
    tasks,
    logger,
    gradle: fakeGradle({}),
    adb: undefined,
    execImpl,
  })
  const run = await runner.amInstrument({ serial: 'emulator-5556', package: 'com.example.app.test' })
  assert.equal(run.ok, true)
  assert.equal(run.tests, 3)
  assert.equal(calls.length, 1)
  // Settings normalise a configured path, so compare against the normalised form.
  assert.equal(calls[0].command, path.normalize('E:/fake/platform-tools/adb.exe'))
  assert.deepEqual(calls[0].args.slice(0, 3), ['-s', 'emulator-5556', 'shell'])
  assert.deepEqual(calls[0].args.slice(3, 6), ['am', 'instrument', '-w'])
  await settings.updateSection('paths', { adb: '' })
  await runner.dispose()
})

await check('results：列出已有报告与汇总，且不运行任何东西', async () => {
  const projectDir = await fresh(path.join(WORK, 'results-project'))
  await writeBelow(projectDir, 'app/build/test-results/testDebugUnitTest/TEST-com.example.CalcTest.xml', XML_SIMPLE)
  await writeBelow(projectDir, 'app/build/outputs/androidTest-results/connected/debug/TEST-com.example.SmokeTest.xml', XML_SIMPLE)
  const gradle = fakeGradle({})
  const runner = runnerFor({ gradle, adb: fakeAdb() })
  const listed = await runner.results({ projectDir })
  assertLossless(listed, 'results()')
  assert.equal(listed.ok, true)
  assert.equal(listed.files.length, 2)
  assert.ok(listed.files.every(entry => typeof entry.relative === 'string' && entry.relative.length > 0))
  assert.equal(listed.unit.total, 5)
  assert.equal(listed.unit.failed, 3)
  assert.equal(listed.instrumented.total, 5)
  assert.match(listed.message, /工程里已有 2 个测试报告文件/)
  assert.equal(gradle.calls.length, 0, 'results() must never run Gradle')

  const emptyDir = await fresh(path.join(WORK, 'results-empty'))
  const nothing = await runner.results({ projectDir: emptyDir })
  assert.equal(nothing.ok, true)
  assert.deepEqual(nothing.files, [])
  assert.equal(nothing.unit, null)
  assert.equal(nothing.instrumented, null)
  assert.match(nothing.message, /没有找到测试报告 XML/)

  const missing = await runner.results({ projectDir: path.join(WORK, 'no-such-project') })
  assert.equal(missing.ok, false)
  assert.match(missing.message, /工程目录不存在/)
  const noArg = await runner.results({})
  assert.equal(noArg.ok, false)
  assert.match(noArg.message, /需要给出工程目录/)
  await runner.dispose()
})

// ---------------------------------------------------------------------------
// 6. Real Gradle end-to-end (needs a compatible JDK + a cached Gradle)
// ---------------------------------------------------------------------------

/** Gradle launchers already unpacked on this machine, newest version first. */
async function findGradleLaunchers() {
  const found = []
  const roots = [path.join(homedir(), '.gradle', 'wrapper', 'dists')]
  for (const root of roots) {
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^gradle-\d/.test(entry.name)) continue
      const distRoot = path.join(root, entry.name)
      const hashes = await readdir(distRoot, { withFileTypes: true }).catch(() => [])
      for (const hash of hashes.slice(0, 3)) {
        if (!hash.isDirectory()) continue
        const versions = await readdir(path.join(distRoot, hash.name), { withFileTypes: true }).catch(() => [])
        for (const version of versions.slice(0, 3)) {
          const bat = path.join(distRoot, hash.name, version.name, 'bin', process.platform === 'win32' ? 'gradle.bat' : 'gradle')
          if (existsSync(bat)) found.push({ path: bat, version: /^gradle-([\d.]+)/.exec(version.name)?.[1] ?? '' })
        }
      }
    }
  }
  // Prefer Gradle 8: it is what AGP 8 projects use, and it is less strict about
  // the deprecated Groovy this generated project would otherwise hit on 9.x.
  found.sort((left, right) => {
    const leftMajor = Number(left.version.split('.')[0]) || 99
    const rightMajor = Number(right.version.split('.')[0]) || 99
    return leftMajor - rightMajor
  })
  return found.slice(0, 3)
}

/** JDK homes Gradle 8/9 accepts (17–23), outside the default JDK 27. */
async function findGradleJdks() {
  /** @type {string[]} */
  const roots = [
    process.env.FORGE_TEST_JAVA_HOME ?? '',
    'D:/Documents/Tools/.scratch/forge-android/buildspike/jdk21',
    'D:/Documents/Tools/.scratch/forge-android/buildspike/jdk17',
    path.join(homedir(), '.gradle', 'jdks'),
    path.join(homedir(), '.jdks'),
    'C:/Program Files/Java',
    'C:/Program Files/Eclipse Adoptium',
    'C:/Program Files/Microsoft',
    'C:/Program Files/Zulu',
    'D:/Java',
    'E:/Java',
  ].filter(root => root !== '' && existsSync(root))

  /** @type {Set<string>} */
  const homes = new Set()
  const isJdkHome = dir => existsSync(path.join(dir, 'bin', 'javac.exe')) || existsSync(path.join(dir, 'bin', 'javac'))
  for (const root of roots) {
    if (isJdkHome(root)) {
      homes.add(root)
      continue
    }
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.slice(0, 40)) {
      if (!entry.isDirectory()) continue
      const first = path.join(root, entry.name)
      if (isJdkHome(first)) {
        homes.add(first)
        continue
      }
      // A zip extraction usually nests one more folder (jdk-21.0.5+11/…).
      const inner = await readdir(first, { withFileTypes: true }).catch(() => [])
      for (const sub of inner.slice(0, 20)) {
        const second = path.join(first, sub.name)
        if (sub.isDirectory() && isJdkHome(second)) homes.add(second)
      }
    }
  }

  /** @type {Array<{ home: string, major: number }>} */
  const usable = []
  for (const home of homes) {
    const release = await readFile(path.join(home, 'release'), 'utf8').catch(() => '')
    const major = Number(/JAVA_VERSION="(\d+)/.exec(release)?.[1] ?? 0)
    if (major >= 17 && major <= 23) usable.push({ home, major })
  }
  return usable
}

/** JUnit 4 + hamcrest jars already in this machine's Gradle cache. */
async function findJunitJars() {
  const cacheRoot = path.join(homedir(), '.gradle', 'caches', 'modules-2', 'files-2.1')
  /** @param {string} group @param {string} module @param {RegExp} pattern */
  async function find(group, module, pattern) {
    const root = path.join(cacheRoot, group, module)
    const versions = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const version of versions) {
      if (!version.isDirectory()) continue
      const hashDirs = await readdir(path.join(root, version.name), { withFileTypes: true }).catch(() => [])
      for (const hash of hashDirs) {
        const files = await readdir(path.join(root, version.name, hash.name), { withFileTypes: true }).catch(() => [])
        for (const file of files) {
          if (file.isFile() && pattern.test(file.name)) {
            return { path: path.join(root, version.name, hash.name, file.name), version: version.name }
          }
        }
      }
    }
    return undefined
  }
  const junit = await find('junit', 'junit', /^junit-[\d.]+\.jar$/)
  const hamcrest = await find('org.hamcrest', 'hamcrest-core', /^hamcrest-core-[\d.]+\.jar$/)
  return junit === undefined || hamcrest === undefined ? undefined : { junit, hamcrest }
}

/** A one-test-class Java project laid out the way AGP lays a module out. */
async function writeJUnitProject(dir, { junit, hamcrest }) {
  await fresh(dir)
  const groovyPath = value => value.replace(/\\/g, '/')
  await writeFile(path.join(dir, 'settings.gradle'), "rootProject.name = 'forge-tests-e2e'\n", 'utf8')
  await writeFile(path.join(dir, 'build.gradle'), [
    "// A real `java` project that reproduces AGP's unit-test task name and report",
    '// layout, so the collector under test sees the same paths it sees in an app.',
    "plugins { id 'java' }",
    '',
    'repositories {',
    '    // Both jars are already in this machine\'s Gradle cache; a directory',
    '    // repository needs no network and no metadata cache, which keeps this',
    '    // run hermetic (a real dependency would download from Maven Central).',
    `    flatDir { dirs '${groovyPath(path.dirname(junit.path))}', '${groovyPath(path.dirname(hamcrest.path))}' }`,
    '}',
    '',
    'dependencies {',
    `    testImplementation 'junit:junit:${junit.version}'`,
    `    testImplementation 'org.hamcrest:hamcrest-core:${hamcrest.version}'`,
    '}',
    '',
    'java {',
    '    sourceCompatibility = JavaVersion.VERSION_17',
    '    targetCompatibility = JavaVersion.VERSION_17',
    '}',
    '',
    '// AGP\'s unit-test task is a `Test` task named testDebugUnitTest and writes its',
    '// report to build/test-results/testDebugUnitTest. Reproducing both is what makes',
    '// `--tests` and the collector behave exactly as they do in an Android project',
    '// (a plain task rejects `--tests` with "Unknown command-line option").',
    "tasks.register('testDebugUnitTest', Test) {",
    '    testClassesDirs = sourceSets.test.output.classesDirs',
    '    classpath = sourceSets.test.runtimeClasspath',
    '    useJUnit()',
    '    outputs.upToDateWhen { false }',
    '    reports.junitXml.required = true',
    "    reports.junitXml.outputLocation = layout.buildDirectory.dir('test-results/testDebugUnitTest')",
    '}',
    '',
    'test {',
    '    enabled = false',
    '}',
    '',
  ].join('\n'), 'utf8')

  const sourceDir = path.join(dir, 'src', 'test', 'java', 'com', 'forge', 'e2e')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(path.join(sourceDir, 'CalcTest.java'), [
    'package com.forge.e2e;',
    '',
    'import static org.junit.Assert.assertEquals;',
    '',
    'import org.junit.Ignore;',
    'import org.junit.Test;',
    '',
    '/** Two green tests, one deliberate failure, one ignored test. */',
    'public class CalcTest {',
    '    @Test',
    '    public void adds() {',
    '        assertEquals(4, 2 + 2);',
    '    }',
    '',
    '    @Test',
    '    public void subtracts() {',
    '        assertEquals(1, 3 - 2);',
    '    }',
    '',
    '    @Test',
    '    public void failsOnPurpose() {',
    '        assertEquals("3 + 3", 7, 3 + 3);',
    '    }',
    '',
    '    @Ignore("skipped on purpose")',
    '    @Test',
    '    public void skippedOnPurpose() {',
    '        assertEquals(0, 1);',
    '    }',
    '}',
    '',
  ].join('\n'), 'utf8')
  return dir
}

const gradleLaunchers = await findGradleLaunchers()
const gradleJdks = await findGradleJdks()
const junitJars = await findJunitJars()

console.log(`\n# gradle distributions: ${gradleLaunchers.map(entry => `${entry.version || '?'} (${entry.path})`).join(' | ') || '无'}`)
console.log(`# gradle-compatible JDKs: ${gradleJdks.map(entry => `${entry.home} (${entry.major})`).join(' | ') || '无（只有默认 JDK）'}`)
console.log(`# junit jars: ${junitJars === undefined ? '无' : `${junitJars.junit.path} + ${junitJars.hamcrest.path}`}`)

if (gradleLaunchers.length === 0) {
  skip(
    '真实 Gradle：生成工程 → 跑 testDebugUnitTest → 解析真实 JUnit XML',
    '机器上找不到缓存的 Gradle 发行版（~/.gradle/wrapper/dists 下没有 gradle-*/bin/gradle.bat）',
  )
} else if (gradleJdks.length === 0) {
  skip(
    '真实 Gradle：生成工程 → 跑 testDebugUnitTest → 解析真实 JUnit XML',
    '本机没有 Gradle 能用的 JDK（默认 JDK 27 会让 Gradle 报 Unsupported class file major version 71；需要 JDK 17–23，可设 FORGE_TEST_JAVA_HOME）',
  )
} else {
  /**
   * Where the generated project goes.
   *
   * Not the OS temp directory: on this machine Gradle cannot open its file-hash
   * cache — nor load `native-platform.dll` — for anything under `C:\Users\…`,
   * while the same project on the workspace drive works. A project created under
   * `%TEMP%` therefore fails at configuration time for reasons that have nothing
   * to do with the module under test.
   */
  async function e2eWorkRoot() {
    const preferred = [
      process.env.FORGE_TEST_WORK ?? '',
      'D:/Documents/Tools/.scratch/forge-android/test-work/tests-e2e',
      path.join(process.cwd(), '.forge-tests-e2e'),
    ].filter(entry => entry !== '')
    for (const root of preferred) {
      try {
        await mkdir(root, { recursive: true })
        return root
      } catch {
        /* try the next candidate */
      }
    }
    return ''
  }

  const e2eRoot = await e2eWorkRoot()
  const e2eProject = path.join(e2eRoot === '' ? WORK : e2eRoot, 'gradle-junit')
  if (e2eRoot === '') console.log('     no writable workspace drive; the Gradle run will fall back to the OS temp directory')
  const e2eProjectDir = junitJars === undefined
    ? await fresh(e2eProject)
    : await writeJUnitProject(e2eProject, junitJars)
  if (junitJars === undefined) {
    // Fall back to a self-written report so the Gradle → collector path still
    // gets exercised on a machine without a JUnit jar in its cache.
    await writeFile(path.join(e2eProjectDir, 'settings.gradle'), "rootProject.name = 'forge-tests-e2e'\n", 'utf8')
    await writeFile(path.join(e2eProjectDir, 'build.gradle'), [
      "// No JUnit jar in the local Gradle cache: this task writes the same report",
      '// layout AGP writes, so the Gradle → collector → parser path is still real.',
      "tasks.register('testDebugUnitTest') {",
      '    def outDir = layout.buildDirectory.dir(\'test-results/testDebugUnitTest\')',
      '    outputs.dir(outDir)',
      '    doLast {',
      '        def dir = outDir.get().asFile',
      '        dir.mkdirs()',
      '        new File(dir, \'TEST-com.forge.e2e.CalcTest.xml\').text = \'\'\'<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuite name="com.forge.e2e.CalcTest" tests="1" failures="0" errors="0" skipped="0" time="0.01">',
      '  <testcase name="adds" classname="com.forge.e2e.CalcTest" time="0.01"/>',
      '</testsuite>',
      '\'\'\'',
      '    }',
      '}',
      '',
    ].join('\r\n'), 'utf8')
  }

  const e2eSettingsFile = path.join(WORK, 'settings-e2e.json')
  const e2eSettings = createSettings({ filePath: e2eSettingsFile, logger })
  await e2eSettings.ready()
  const e2eTasks = createTasks({ logger })
  const e2eEnv = createEnvironment({ settings: e2eSettings, logger })
  const e2eJdk = gradleJdks[0].home
  await e2eSettings.updateSection('paths', { javaHome: e2eJdk })

  /**
   * Candidate private GRADLE_USER_HOMEs, best first.
   *
   * The OS temp directory is deliberately absent: on this machine a *fresh* home
   * under `C:\Users\…\Temp` — and under the profile too — fails with "Could not
   * initialize native services / Failed to load native library
   * 'native-platform.dll'", while the same fresh home on D: works. The user's own
   * home is the last resort: it already has those DLLs unpacked, but it is shared
   * with any other Gradle process (daemon lock).
   */
  async function gradleHomeCandidates() {
    const candidates = [
      process.env.FORGE_TEST_GRADLE_HOME ?? '',
      'D:/Documents/Tools/.scratch/forge-android/test-work/gradle-home-tests',
      path.join(process.cwd(), '.forge-tests-gradle-home'),
    ].filter(entry => entry !== '')
    const userHome = path.join(homedir(), '.gradle')
    if (existsSync(path.join(userHome, 'native'))) candidates.push(userHome)
    return candidates
  }

  const homes = await gradleHomeCandidates()
  console.log(`# e2e project: ${e2eProjectDir}`)
  console.log(`# e2e jdk: ${e2eJdk}`)
  console.log(`# candidate GRADLE_USER_HOME: ${homes.join(' | ') || '无'}`)

  /** Try each (home, distribution) pair until one of them produces a report. */
  let chosen
  /** @type {string[]} */
  const attempts = []
  for (const home of homes.slice(0, 3)) {
    // Created lazily: the later candidates are only for machines where an
    // earlier one is unusable, and a test run should not litter the workspace.
    try {
      await mkdir(home, { recursive: true })
    } catch {
      console.log(`     ${home} is not creatable on this machine`)
      continue
    }
    for (const launcher of gradleLaunchers.slice(0, 2)) {
      await e2eSettings.updateSection('paths', { gradle: launcher.path })
      const gradle = createGradleBuilder({ env: e2eEnv, settings: e2eSettings, tasks: e2eTasks, logger })
      const runner = createTestRunner({ env: e2eEnv, settings: e2eSettings, tasks: e2eTasks, gradle, logger })
      const run = await runner.runGradleTests({
        projectDir: e2eProjectDir,
        timeoutMs: 300_000,
        extraArgs: ['--offline'],
        env: { JAVA_HOME: e2eJdk, GRADLE_USER_HOME: home },
      })
      const label = `${launcher.version || launcher.path} @ ${home}`
      attempts.push(`${label}: ok=${run.ok} cases=${run.summary.total} → ${run.message.split('\n')[0].slice(0, 220)}`)
      if (run.summary.total > 0) {
        chosen = { launcher, gradle, runner, run, home }
        break
      }
      await runner.dispose()
      console.log(`     ${label} produced no report: ${run.message.slice(0, 300)}`)
    }
    if (chosen !== undefined) break
  }

  if (chosen === undefined) {
    const environmental = attempts.every(entry => /Unsupported class file major version|requires Java \d+|Unsupported Java|Failed to load native library|Could not initialize native services|Could not open file hash cache|Timeout waiting to lock|Could not (?:resolve|GET|download)|offline mode|No cached version/i.test(entry))
    if (environmental) {
      skip('真实 Gradle：生成工程 → 跑 testDebugUnitTest → 解析真实 JUnit XML', `Gradle 起不来或依赖不可用：${attempts.join(' || ')}`)
    } else {
      assert.fail(`every Gradle candidate failed to produce a report: ${attempts.join(' || ')}`)
    }
  } else {
    const { launcher, runner, run, home } = chosen
    console.log(`# using Gradle ${launcher.version || '?'} from ${launcher.path} (GRADLE_USER_HOME ${home})`)

    await check('真实 Gradle：跑出真实 JUnit XML，失败用例带文件与行号', () => {
      assertLossless(run, 'e2e runGradleTests')
      assert.equal(run.mode, 'unit')
      assert.equal(run.summary.total, 4, `expected 2 green + 1 red + 1 ignored; message: ${run.message}`)
      assert.equal(run.summary.passed, 2)
      assert.equal(run.summary.failed, 1)
      assert.equal(run.summary.skipped, 1)
      assert.equal(run.ok, false, 'a red test means the run is not ok')
      assert.equal(run.taskOk, false, 'Gradle fails testDebugUnitTest when a test fails')
      const red = run.results.find(entry => entry.status === 'failed')
      assert.ok(red !== undefined, `no failing case in ${JSON.stringify(run.results.map(entry => entry.status))}`)
      assert.equal(red.name, 'failsOnPurpose')
      assert.equal(red.file, 'CalcTest.java')
      assert.ok(red.line > 0, `a real stack trace must yield a line number, got ${red.line}`)
      assert.match(red.failureMessage, /3 \+ 3/)
      assert.match(run.message, /^单元测试：4 个用例，2 通过、1 失败、1 跳过（/)
      assert.ok(run.files.length >= 1)
      assert.ok(run.files.every(entry => entry.kind === 'unit'))
      assert.ok(run.output.length > 0)
    })

    await check('真实 Gradle：--tests 过滤只跑一个方法，且报告被重新生成', async () => {
      if (junitJars === undefined) {
        throw new SkipError('本机 Gradle 缓存里没有 junit jar：合成报告任务不是 Test 任务，Gradle 不接受 --tests')
      }
      const filtered = await runner.runGradleTests({
        projectDir: e2eProjectDir,
        filter: 'com.forge.e2e.CalcTest.adds',
        timeoutMs: 300_000,
        extraArgs: ['--offline'],
        env: { JAVA_HOME: e2eJdk, GRADLE_USER_HOME: home },
      })
      assertLossless(filtered, 'e2e filtered run')
      assert.equal(filtered.summary.total, 1, `expected exactly one case; message: ${filtered.message}`)
      assert.equal(filtered.summary.passed, 1)
      assert.equal(filtered.summary.failed, 0)
      assert.equal(filtered.ok, true)
      assert.equal(filtered.taskOk, true)
      assert.match(filtered.message, /^单元测试通过：1 个用例（/)
      assert.equal(filtered.results[0].name, 'adds')
    })

    await check('真实 Gradle：results() 读出刚才的落盘报告', async () => {
      const listed = await runner.results({ projectDir: e2eProjectDir })
      assertLossless(listed, 'e2e results()')
      assert.equal(listed.ok, true)
      assert.ok(listed.files.length >= 1)
      assert.ok(listed.unit !== null && listed.unit.total >= 1)
      assert.match(listed.message, /工程里已有 \d+ 个测试报告文件/)
    })

    await check('真实 Gradle：仪器化任务在纯 Java 工程里不存在 → 中文失败提示，不抛异常', async () => {
      // A fake device makes the device prerequisite pass, so Gradle really runs
      // and really fails on the missing task; the message must carry that error.
      const instrumentedRunner = createTestRunner({
        env: e2eEnv,
        settings: e2eSettings,
        tasks: e2eTasks,
        gradle: chosen.gradle,
        adb: fakeAdb(),
        logger,
      })
      const broken = await instrumentedRunner.runGradleTests({
        projectDir: e2eProjectDir,
        mode: 'instrumented',
        timeoutMs: 300_000,
        env: { JAVA_HOME: e2eJdk, GRADLE_USER_HOME: home },
      })
      assertLossless(broken, 'e2e instrumented failure')
      assert.equal(broken.ok, false)
      assert.equal(broken.mode, 'instrumented')
      assert.equal(broken.summary.total, 0)
      assert.match(broken.message, /^仪器化测试失败：Gradle 在产出测试报告之前就失败了/)
      assert.match(broken.message, /connectedDebugAndroidTest/)
      await instrumentedRunner.dispose()
    })

    await runner.dispose()
    e2eTasks.dispose()
  }
}

// ---------------------------------------------------------------------------
// 7. Real device (`am instrument`) — gated
// ---------------------------------------------------------------------------

if (process.env.FORGE_TEST_E2E !== '1') {
  skip('真机：am instrument 走一次真实 adb', '设置 FORGE_TEST_E2E=1 才会调用真实设备（adb shell am instrument）')
} else {
  const adbCandidates = [
    process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe') : '',
    process.env.ANDROID_SDK_ROOT ? path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb.exe') : '',
    'E:\\AndroidSDK\\platform-tools\\adb.exe',
    'C:\\Users\\Administrator\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe',
  ].filter(candidate => candidate !== '' && existsSync(candidate))
  const adbPath = adbCandidates[0] ?? ''
  if (adbPath === '') {
    skip('真机：am instrument 走一次真实 adb', '找不到 adb.exe（设 ANDROID_HOME 或 FORGE_TEST_E2E 环境）')
  } else {
    const realAdb = createAdb({ adbPath: () => adbPath, logger })
    const listing = await realAdb.devices()
    const serial = (listing.rows ?? []).find(row => row.state === 'device')?.serial ?? ''
    if (serial === '') {
      skip('真机：am instrument 走一次真实 adb', `adb devices 里没有 device 状态的设备（输出：${String(listing.error || '空').slice(0, 120)}）`)
    } else {
      const runner = createTestRunner({ env: fakeEnv, settings, tasks, adb: realAdb, gradle: fakeGradle({}), logger })
      await check('真机：am instrument 一个不存在的测试包会给出 INSTRUMENTATION_FAILED 的中文结论', async () => {
        const run = await runner.amInstrument({
          serial,
          package: 'com.forge.e2e.doesnotexist.test',
          timeoutMs: 120_000,
        })
        assertLossless(run, 'real amInstrument')
        console.log(`     ${run.message}`)
        assert.equal(run.ok, false)
        assert.match(run.message, /仪器化测试没能启动/)
        assert.match(`${run.message}\n${run.output}`, /INSTRUMENTATION_FAILED|Unable to find instrumentation/)
        assert.ok(run.component.startsWith('com.forge.e2e.doesnotexist.test/'))
      })
      await runner.dispose()
    }
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

await tasks.dispose()
console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${passed + failed} (skipped ${skipped}): ${failures.join(', ')}`)
  process.exit(1)
}
console.log(`ALL PASS — ${passed} cases passed, ${skipped} skipped`)
process.exit(0)
