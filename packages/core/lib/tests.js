/**
 * Running a project's tests, and reading what they produced.
 *
 * Three ways a test run happens on this machine, and apart from the report
 * format they have nothing in common:
 *
 * - **`testDebugUnitTest`** — Gradle compiles the unit tests and runs them on
 *   the JVM. Reports land in `<module>/build/test-results/testDebugUnitTest/*.xml`.
 * - **`connectedDebugAndroidTest`** — AGP builds the test APK, installs it on
 *   every connected device, runs it, and writes
 *   `<module>/build/outputs/androidTest-results/connected/**\/*.xml`. This needs
 *   a *device* before it needs anything else, so that prerequisite is checked
 *   first and reported as a sentence instead of as a Gradle failure twenty
 *   seconds later.
 * - **`am instrument` on an APK somebody already installed** — no Gradle and no
 *   report files, only the runner's stdout, which `-r` turns into a line
 *   protocol that has to be parsed back into counts.
 *
 * The single most important rule in here: **a failing test is a result, not an
 * exception.** A project whose tests go red must come back with the failing
 * cases, a count, and a sentence a model can act on. Nothing in this module
 * throws because a test failed; only misuse of the API (an instrumented run with
 * a Gradle `--tests` filter, which cannot work) does.
 *
 * The XML reader is hand-written rather than a dependency: JUnit's schema is
 * tiny, the files are machine-generated, and a tolerant reader that keeps going
 * on a truncated report is worth more here than a strict one that rejects it.
 *
 * @module dsh-android-forge/lib/tests
 */

import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { resolveExecutable, runProcess } from './process.js'
import { clampInt, clip, oneLine } from './util.js'

/** Gradle task that runs the debug unit tests. */
export const UNIT_TEST_TASK = 'testDebugUnitTest'

/** Gradle task that builds, installs, and runs the instrumented tests. */
export const INSTRUMENTED_TEST_TASK = 'connectedDebugAndroidTest'

/** Runner class AGP wires into the test APK. */
export const DEFAULT_RUNNER = 'androidx.test.runner.AndroidJUnitRunner'

/** How many cases a tool result may carry (failures are kept first). */
export const MAX_CASES = 500

/** Longest process output a result carries (contract: 6 KB). */
export const OUTPUT_LIMIT = 6_000

/** Default deadline for one Gradle test task. */
export const DEFAULT_GRADLE_TEST_TIMEOUT_MS = 600_000

/** Default deadline for one `am instrument` run. */
export const DEFAULT_INSTRUMENT_TIMEOUT_MS = 300_000

/** Ceiling on cases one report file may contribute, so a runaway report stays bounded. */
const MAX_CASES_PER_FILE = 20_000

/** How many streamed Gradle lines are kept before the oldest are dropped. */
const MAX_OUTPUT_LINES = 4_000

/** How many entries `slowest` reports. */
const MAX_SLOWEST = 5

/** How many failure entries the summary carries. */
const MAX_FAILURES = 50

/** Ceiling on collected report files, and on how deep the project is scanned. */
const MAX_RESULT_FILES = 400
const MAX_SCAN_DEPTH = 4

/** Extra time given to a Gradle task's own timeout before the waiter gives up. */
const WAIT_SLACK_MS = 15_000

/**
 * Tolerance on a report's mtime when deciding whether it came from this run.
 * Report files are written by a child process on the same clock, so this only
 * has to absorb coarse filesystem timestamps (FAT has 2 s granularity).
 */
const REPORT_SLACK_MS = 2_000

/** Longest failure message/skip reason kept per case. */
const FAILURE_MESSAGE_LIMIT = 400

/** Directories that never hold test reports; skipping them keeps the scan cheap. */
const SKIP_DIRS = new Set([
  '.git', '.gradle', '.idea', '.kotlin', 'node_modules', 'src', 'res', 'assets', 'libs', 'test', 'androidTest',
])

/** A test package name / runner class name. */
const PACKAGE_PATTERN = /^[A-Za-z0-9_.]+$/

// ---------------------------------------------------------------------------
// XML reading
// ---------------------------------------------------------------------------

/** Decode the five XML entities and numeric character references in one pass. */
function decodeXmlEntities(value) {
  const text = String(value ?? '')
  if (!text.includes('&')) return text
  return text.replace(/&(#x?[0-9a-fA-F]+|lt|gt|amp|quot|apos);/gi, (match, code) => {
    const key = String(code).toLowerCase()
    if (key === 'lt') return '<'
    if (key === 'gt') return '>'
    if (key === 'amp') return '&'
    if (key === 'quot') return '"'
    if (key === 'apos') return "'"
    const numeric = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number.parseInt(key.slice(1), 10)
    if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 0x10ffff) return match
    try {
      return String.fromCodePoint(numeric)
    } catch {
      return match
    }
  })
}

/** Unwrap `<![CDATA[...]]>` sections so their text can be read as a message. */
function stripCdata(value) {
  return String(value ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
}

/** Remove XML comments so a commented-out testcase is not mistaken for a real one. */
function stripComments(value) {
  return String(value ?? '').replace(/<!--[\s\S]*?-->/g, '')
}

/**
 * Find the `>` that closes the tag starting at `start`, ignoring `>` inside
 * attribute values.
 * @returns {number} Offset of the `>`, or -1 when the tag is unterminated.
 */
function tagEnd(text, start) {
  let quote = ''
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== '') {
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '>') return index
  }
  return -1
}

/** Read the attributes of one tag into a decoded map. */
function parseAttributes(tagText) {
  /** @type {Record<string, string>} */
  const attrs = {}
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match
  while ((match = pattern.exec(String(tagText ?? ''))) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '')
  }
  return attrs
}

/**
 * Locate the first `<name ...>` element inside `text`.
 *
 * Returns `{ attrs, inner }`, where `inner` is the raw text between the open and
 * close tags (CDATA intact). A tag-name boundary check keeps `<failure>` from
 * matching `<failures>`.
 *
 * @param {string} text
 * @param {string} name
 * @returns {{ attrs: Record<string, string>, inner: string } | undefined}
 */
function findElement(text, name) {
  const source = String(text ?? '')
  let cursor = 0
  for (;;) {
    const open = source.indexOf(`<${name}`, cursor)
    if (open === -1) return undefined
    const boundary = source.charAt(open + name.length + 1)
    if (boundary !== '' && boundary !== '>' && boundary !== '/' && !/\s/.test(boundary)) {
      cursor = open + 1
      continue
    }
    const end = tagEnd(source, open)
    if (end === -1) return undefined
    const tag = source.slice(open, end + 1)
    const selfClosing = /\/\s*>$/.test(tag)
    let inner = ''
    if (!selfClosing) {
      const close = source.indexOf(`</${name}>`, end + 1)
      inner = close === -1 ? source.slice(end + 1) : source.slice(end + 1, close)
    }
    return { attrs: parseAttributes(tag), inner }
  }
}

/** Element body text: CDATA unwrapped, entities decoded, trimmed. */
function elementText(inner) {
  return decodeXmlEntities(stripCdata(inner)).trim()
}

/** First non-empty line of a block, clipped. */
function firstLine(value, limit = FAILURE_MESSAGE_LIMIT) {
  const line = String(value ?? '').split(/\r?\n/).map(part => part.trim()).find(part => part !== '')
  return line === undefined ? '' : oneLine(line, limit)
}

/** Parse a numeric attribute (seconds, counts), falling back when absent/garbage. */
function numberAttr(value, fallback = 0) {
  const parsed = Number.parseFloat(String(value ?? '').trim())
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Parse a count attribute. */
function intAttr(value, fallback = 0) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Packages whose stack frames never point at the test that failed. */
const LIBRARY_PACKAGES = /^(?:org\.junit|junit\.|org\.opentest4j|java\.|javax\.|jdk\.|sun\.|kotlin\.|kotlinx\.|android\.|androidx\.|org\.mockito|org\.hamcrest|com\.google\.|org\.robolectric|com\.android\.)/i

/**
 * Find the source location of a failure inside its stack trace.
 *
 * The *first* frame is almost never the test: an assertion failure starts in
 * `org.junit...Assert`, and a `NullPointerException` starts in the JDK. The first
 * frame whose class is not a library package is the line the user has to open;
 * when every frame is a library frame (a setup failure), the first frame wins.
 *
 * @param {string} value Failure body (a stack trace, usually in CDATA).
 * @returns {{ file: string, line: number }}
 */
function parseFailureLocation(value) {
  const text = String(value ?? '')
  const pattern = /at\s+([A-Za-z0-9_$<>.]*[A-Za-z0-9_$>])\(([^():]+\.(?:java|kt|scala)):(\d+)\)/g
  /** @type {{ file: string, line: number } | undefined} */
  let first
  let match
  while ((match = pattern.exec(text)) !== null) {
    const owner = match[1].replace(/\.[A-Za-z0-9_$<>]+$/, '')
    const frame = { file: match[2], line: Number(match[3]) || 0 }
    if (first === undefined) first = frame
    if (!LIBRARY_PACKAGES.test(owner)) return frame
  }
  return first ?? { file: '', line: 0 }
}

/**
 * Parse one JUnit XML report into suites, cases, and totals.
 *
 * Tolerant by design: an unterminated tag, a stray `>>>`, or a report cut off
 * mid-file yields whatever was parseable instead of throwing. Totals are counted
 * from the cases that were actually parsed (so a truncated report cannot claim
 * tests it never listed); the per-suite numbers are the values the report
 * declares, which is what a test runner display wants.
 *
 * @param {unknown} text
 * @returns {{
 *   suites: Array<{ name: string, tests: number, failures: number, errors: number, skipped: number, timeSec: number }>,
 *   cases: Array<{
 *     suite: string, name: string, classname: string, timeSec: number,
 *     status: 'passed'|'failed'|'error'|'skipped', failureMessage: string, file: string, line: number,
 *   }>,
 *   totals: { tests: number, failures: number, errors: number, skipped: number },
 * }}
 */
export function parseJUnitXml(text) {
  const source = stripComments(String(text ?? '').replace(/^\uFEFF/, ''))
  const suites = []
  const cases = []
  let cursor = 0
  while (cases.length < MAX_CASES_PER_FILE) {
    const open = source.indexOf('<testsuite', cursor)
    if (open === -1) break
    const boundary = source.charAt(open + '<testsuite'.length)
    // `<testsuites>` is the wrapper element, not a suite.
    if (boundary !== '' && boundary !== '>' && boundary !== '/' && !/\s/.test(boundary)) {
      cursor = open + 1
      continue
    }
    const end = tagEnd(source, open)
    if (end === -1) break
    const tag = source.slice(open, end + 1)
    const attrs = parseAttributes(tag)
    const name = String(attrs.name ?? '')
    const suiteCases = []
    let next = end + 1
    if (!/\/\s*>$/.test(tag)) {
      const close = source.indexOf('</testsuite>', next)
      const body = close === -1 ? source.slice(next) : source.slice(next, close)
      next = close === -1 ? source.length : close + '</testsuite>'.length
      collectTestCases(body, name, suiteCases)
    }
    const declaredTime = numberAttr(attrs.time, Number.NaN)
    suites.push({
      name,
      tests: intAttr(attrs.tests, suiteCases.length),
      failures: intAttr(attrs.failures, suiteCases.filter(entry => entry.status === 'failed').length),
      errors: intAttr(attrs.errors, suiteCases.filter(entry => entry.status === 'error').length),
      skipped: intAttr(attrs.skipped, suiteCases.filter(entry => entry.status === 'skipped').length),
      timeSec: Number.isFinite(declaredTime)
        ? declaredTime
        : Math.round(suiteCases.reduce((sum, entry) => sum + entry.timeSec, 0) * 1000) / 1000,
    })
    for (const entry of suiteCases) {
      if (cases.length >= MAX_CASES_PER_FILE) break
      cases.push(entry)
    }
    cursor = next
  }

  const totals = { tests: cases.length, failures: 0, errors: 0, skipped: 0 }
  for (const entry of cases) {
    if (entry.status === 'failed') totals.failures += 1
    else if (entry.status === 'error') totals.errors += 1
    else if (entry.status === 'skipped') totals.skipped += 1
  }
  return { suites, cases, totals }
}

/**
 * Collect the `<testcase>` elements of one suite body.
 *
 * @param {string} body
 * @param {string} suiteName
 * @param {ReturnType<typeof parseJUnitXml>['cases']} out
 */
function collectTestCases(body, suiteName, out) {
  const text = String(body ?? '')
  let cursor = 0
  while (out.length < MAX_CASES_PER_FILE) {
    const open = text.indexOf('<testcase', cursor)
    if (open === -1) return
    const boundary = text.charAt(open + '<testcase'.length)
    if (boundary !== '' && boundary !== '>' && boundary !== '/' && !/\s/.test(boundary)) {
      cursor = open + 1
      continue
    }
    const end = tagEnd(text, open)
    if (end === -1) return
    const tag = text.slice(open, end + 1)
    const attrs = parseAttributes(tag)
    let content = ''
    let next = end + 1
    if (!/\/\s*>$/.test(tag)) {
      const close = text.indexOf('</testcase>', next)
      content = close === -1 ? text.slice(next) : text.slice(next, close)
      next = close === -1 ? text.length : close + '</testcase>'.length
    }

    const failure = findElement(content, 'failure')
    const error = findElement(content, 'error')
    const skipped = findElement(content, 'skipped')
    /** @type {'passed'|'failed'|'error'|'skipped'} */
    let status = 'passed'
    /** @type {{ attrs: Record<string, string>, inner: string } | undefined} */
    let detail
    if (skipped !== undefined) status = 'skipped'
    else if (error !== undefined) {
      status = 'error'
      detail = error
    } else if (failure !== undefined) {
      status = 'failed'
      detail = failure
    }

    let failureMessage = ''
    let file = ''
    let line = 0
    if (detail !== undefined) {
      const bodyText = elementText(detail.inner)
      // The `message` attribute is the one-line assertion; the body is the trace.
      const message = String(detail.attrs.message ?? '').trim() || firstLine(bodyText)
      failureMessage = oneLine(message, FAILURE_MESSAGE_LIMIT)
      const location = parseFailureLocation(bodyText)
      file = location.file
      line = location.line
    }

    out.push({
      suite: suiteName,
      name: String(attrs.name ?? ''),
      // A case with no classname belongs to the class the suite is named after.
      classname: String(attrs.classname ?? '') || suiteName,
      timeSec: Math.max(0, numberAttr(attrs.time, 0)),
      status,
      failureMessage,
      file,
      line,
    })
    cursor = next
  }
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

/** True when the case did not pass (an error counts as a failure). */
function isFailure(entry) {
  return entry !== null && typeof entry === 'object' && (entry.status === 'failed' || entry.status === 'error')
}

/** Display label for one case: `com.example.FooTest#adds`. */
function caseLabel(entry) {
  const name = String(entry?.name ?? '')
  const classname = String(entry?.classname ?? '')
  if (classname !== '' && name !== '') return `${classname}#${name}`
  if (name !== '') return name
  if (classname !== '') return classname
  return '（未命名用例）'
}

/**
 * Aggregate cases into the numbers a UI or a sentence needs.
 *
 * Errors count as failures on purpose: to a user looking at a red run there is no
 * difference between "the assertion failed" and "the test threw".
 *
 * @param {ReadonlyArray<Record<string, any>>} cases
 * @returns {{
 *   total: number, passed: number, failed: number, skipped: number, durationMs: number,
 *   slowest: Array<{ name: string, timeMs: number }>,
 *   failures: Array<{ name: string, message: string }>,
 * }}
 */
export function summarizeCases(cases) {
  const list = Array.isArray(cases) ? cases.filter(entry => entry !== null && typeof entry === 'object') : []
  let passed = 0
  let failed = 0
  let skipped = 0
  let durationMs = 0
  for (const entry of list) {
    const status = String(entry.status ?? '')
    if (status === 'skipped') skipped += 1
    else if (status === 'failed' || status === 'error') failed += 1
    else passed += 1
    const seconds = Number(entry.timeSec)
    if (Number.isFinite(seconds) && seconds > 0) durationMs += seconds * 1000
  }
  const timed = list
    .filter(entry => Number.isFinite(Number(entry.timeSec)) && Number(entry.timeSec) > 0)
    .map(entry => ({ name: caseLabel(entry), timeMs: Math.round(Number(entry.timeSec) * 1000) }))
    .sort((left, right) => right.timeMs - left.timeMs)
    .slice(0, MAX_SLOWEST)
  return {
    total: list.length,
    passed,
    failed,
    skipped,
    durationMs: Math.round(durationMs),
    slowest: timed,
    failures: list
      .filter(isFailure)
      .slice(0, MAX_FAILURES)
      .map(entry => ({ name: caseLabel(entry), message: String(entry.failureMessage ?? '') })),
  }
}

// ---------------------------------------------------------------------------
// `am instrument` output
// ---------------------------------------------------------------------------

/** Line protocol `am instrument -r` prints. */
const AM_STATUS_CODE = /^INSTRUMENTATION_STATUS_CODE:\s*(-?\d+)\s*$/
const AM_STATUS = /^INSTRUMENTATION_STATUS:\s?(.*)$/
const AM_RESULT = /^INSTRUMENTATION_RESULT:\s?(.*)$/
const AM_CODE = /^INSTRUMENTATION_CODE:\s*(-?\d+)\s*$/
const AM_FAILED = /^INSTRUMENTATION_FAILED:\s?(.*)$/
const AM_ABORTED = /^INSTRUMENTATION_ABORTED:\s?(.*)$/

/**
 * Split one `key=value` payload of the line protocol.
 * @param {string} payload
 */
function splitKeyValue(payload) {
  const equals = payload.indexOf('=')
  if (equals === -1) return { key: payload.trim(), value: '' }
  return { key: payload.slice(0, equals).trim(), value: payload.slice(equals + 1) }
}

/**
 * Parse the output of `adb shell am instrument -w -r <component>`.
 *
 * In raw mode the runner speaks a line protocol: every test reports
 * `INSTRUMENTATION_STATUS` blocks with a numeric `INSTRUMENTATION_STATUS_CODE`,
 * multi-line values (`stream=`, `stack=`) continue on the following lines, and
 * the run ends with `INSTRUMENTATION_RESULT` plus `INSTRUMENTATION_CODE`. The
 * final counts are printed by the runner itself (`OK (3 tests)` or
 * `FAILURES!!!` + `Tests run: 3,  Failures: 1`), so those lines win; the status
 * codes are the fallback when a run was cut off before it printed a summary.
 *
 * `adb` exits 0 even when the instrumentation failed, so the verdict here is the
 * only one that counts.
 *
 * @param {unknown} text
 * @returns {{
 *   ok: boolean, code: number | null, tests: number, failures: number, ignored: number,
 *   output: string, message: string,
 * }}
 */
export function parseAmInstrument(text) {
  const source = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  /** @type {string[]} */
  const statusStream = []
  /** @type {string[]} */
  const stackStream = []
  /** @type {string[]} */
  const resultStream = []
  /** @type {string[]} */
  const loose = []
  /** @type {number[]} */
  const statusCodes = []
  /** @type {Record<string, string>} */
  const resultValues = {}
  let lastCode = null
  /** @type {'' | 'status' | 'stack' | 'result'} */
  let stream = ''
  let failureReason = ''
  let statusError = ''

  for (const raw of source.split('\n')) {
    const line = raw.trimEnd()

    const statusCode = AM_STATUS_CODE.exec(line)
    if (statusCode !== null) {
      stream = ''
      const value = Number(statusCode[1])
      if (Number.isFinite(value)) statusCodes.push(value)
      continue
    }
    const finalCode = AM_CODE.exec(line)
    if (finalCode !== null) {
      stream = ''
      const value = Number(finalCode[1])
      if (Number.isFinite(value)) lastCode = value
      continue
    }
    const failed = AM_FAILED.exec(line)
    if (failed !== null) {
      stream = ''
      if (failed[1].trim() !== '') failureReason = failed[1].trim()
      loose.push(line)
      continue
    }
    const aborted = AM_ABORTED.exec(line)
    if (aborted !== null) {
      stream = ''
      if (aborted[1].trim() !== '') failureReason = aborted[1].trim()
      loose.push(line)
      continue
    }
    const status = AM_STATUS.exec(line)
    if (status !== null) {
      const { key, value } = splitKeyValue(status[1])
      stream = ''
      if (key === 'stream') {
        stream = 'status'
        if (value !== '') statusStream.push(value)
      } else if (key === 'stack') {
        stream = 'stack'
        if (value !== '') stackStream.push(value)
      } else if (key === 'Error' && value.trim() !== '') {
        statusError = value.trim()
      }
      continue
    }
    const result = AM_RESULT.exec(line)
    if (result !== null) {
      const { key, value } = splitKeyValue(result[1])
      stream = ''
      if (key === 'stream') {
        stream = 'result'
        if (value !== '') resultStream.push(value)
      } else {
        if (key !== '') resultValues[key] = value
        if (key === 'shortMsg' && value.trim() !== '') failureReason = value.trim()
      }
      continue
    }

    // Everything else is either a continuation of the current multi-line value or
    // chatter (a `Picked up JAVA_TOOL_OPTIONS` banner, an adb daemon notice).
    if (stream === 'status') statusStream.push(line)
    else if (stream === 'stack') stackStream.push(line)
    else if (stream === 'result') resultStream.push(line)
    else if (line !== '') loose.push(line)
  }

  const startError = String(resultValues.Error ?? '').trim() || statusError
  const instrumentationFailed = startError !== '' || /INSTRUMENTATION_FAILED:/.test(source) || /INSTRUMENTATION_ABORTED:/.test(source)
  if (startError !== '' && failureReason === '') failureReason = startError

  const summary = /Tests run:\s*(\d+)\s*,\s*Failures:\s*(\d+)(?:\s*,\s*Errors:\s*(\d+))?(?:\s*,\s*Ignored:\s*(\d+))?/i.exec(source)
  const okLine = /^OK\s*\((\d+)\s+tests?\)/im.exec(source)

  let tests = 0
  let failures = 0
  let ignored = 0
  if (!instrumentationFailed) {
    // -2 failure, -1 error, -3 ignored, -4 assumption failure, 0 pass, 1 start.
    const codePassed = statusCodes.filter(code => code === 0).length
    const codeFailed = statusCodes.filter(code => code === -2 || code === -1).length
    const codeIgnored = statusCodes.filter(code => code === -3 || code === -4).length
    tests = summary !== null ? Number(summary[1]) : okLine !== null ? Number(okLine[1]) : codePassed + codeFailed + codeIgnored
    failures = summary !== null ? Number(summary[2]) : codeFailed
    ignored = summary !== null && summary[4] !== undefined ? Number(summary[4]) : codeIgnored
  }

  const completed = lastCode !== null || summary !== null || okLine !== null
  const ok = completed
    && !instrumentationFailed
    && failures === 0
    && !/FAILURES!!!/.test(source)
    && String(resultValues.shortMsg ?? '').trim() === ''

  /** @type {string[]} */
  const chunks = []
  const statusText = statusStream.join('\n').trim()
  if (statusText !== '') chunks.push(clip(statusText, 1_500, { fromEnd: true }))
  const stackText = stackStream.join('\n').trim()
  if (stackText !== '') chunks.push(clip(stackText, 3_000, { fromEnd: true }))
  const resultText = (resultStream.length > 0 ? resultStream : loose).join('\n').trim()
  if (resultText !== '') chunks.push(clip(resultText, 3_000, { fromEnd: true }))
  const output = clip(chunks.length > 0 ? chunks.join('\n\n') : source.trim(), OUTPUT_LIMIT, { fromEnd: true })

  let message
  if (instrumentationFailed) {
    message = `仪器化测试没能启动：${oneLine(failureReason !== '' ? failureReason : '设备拒绝了这次 instrumentation 请求', 240)}`
  } else if (!completed) {
    message = '仪器化测试没有正常结束：没有看到 INSTRUMENTATION_CODE 或结果行，输出可能被截断。'
  } else if (String(resultValues.shortMsg ?? '').trim() !== '') {
    message = `仪器化测试异常结束：${oneLine(resultValues.shortMsg, 200)}`
  } else if (failures > 0) {
    message = `仪器化测试失败：${tests} 个用例，${failures} 个失败${ignored > 0 ? `、${ignored} 个忽略` : ''}。`
  } else if (tests > 0) {
    message = `仪器化测试通过：${tests} 个用例${ignored > 0 ? `（${ignored} 个忽略）` : ''}。`
  } else {
    message = '仪器化测试结束了，但没有任何用例被报告（检查 filter 是否匹配到测试类）。'
  }

  return { ok, code: lastCode, tests, failures, ignored, output, message }
}

// ---------------------------------------------------------------------------
// Report file discovery
// ---------------------------------------------------------------------------

/**
 * Find the directories Gradle writes build outputs into.
 *
 * Only module `build/` directories can hold test reports, and a project is at
 * most a few levels deep, so the scan stops there instead of walking `src/`,
 * `.git/` and `node_modules/`.
 *
 * @param {string} root
 * @returns {Promise<string[]>}
 */
async function findBuildDirs(root) {
  /** @type {string[]} */
  const found = []
  if (path.basename(root) === 'build') found.push(root)
  /** @type {Array<{ dir: string, depth: number }>} */
  const queue = [{ dir: root, depth: 0 }]
  while (queue.length > 0 && found.length < 64) {
    const current = queue.shift()
    if (current === undefined) break
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'build') {
        found.push(path.join(current.dir, entry.name))
        continue
      }
      if (current.depth + 1 > MAX_SCAN_DEPTH || SKIP_DIRS.has(entry.name)) continue
      queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 })
    }
  }
  return found
}

/** Recursively collect `*.xml` files below `dir`, bounded by depth and count. */
async function collectXmlFiles(dir, depth, maxDepth, out) {
  if (out.length >= MAX_RESULT_FILES) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (out.length >= MAX_RESULT_FILES) return
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth < maxDepth) await collectXmlFiles(full, depth + 1, maxDepth, out)
      continue
    }
    if (entry.isFile() && /\.xml$/i.test(entry.name)) out.push(full)
  }
}

/**
 * Find the JUnit XML reports a project already has.
 *
 * `kind: 'unit'` reads Gradle's unit-test layout
 * (`build/test-results/<task>/*.xml`); `kind: 'instrumented'` reads AGP's
 * connected-test layout (`build/outputs/androidTest-results/**\/*.xml`).
 *
 * @param {string} rootDir Project root.
 * @param {'unit'|'instrumented'} kind
 * @param {{ sinceMs?: number, max?: number, task?: string }} [options]
 *   `sinceMs` drops reports older than that timestamp — a test run uses it so an
 *   earlier run's report cannot be attributed to this one. `task` narrows the
 *   scan to one Gradle task's own report directory
 *   (`build/test-results/testDebugUnitTest`), which is what keeps a run from
 *   mixing in another variant's report.
 * @returns {Promise<Array<{ path: string, relative: string, bytes: number, mtimeMs: number, kind: 'unit'|'instrumented' }>>}
 */
export async function collectResultFiles(rootDir, kind, options = {}) {
  const root = path.resolve(String(rootDir ?? '.'))
  const normalized = kind === 'instrumented' ? 'instrumented' : 'unit'
  const sinceMs = Number.isFinite(options?.sinceMs) ? Number(options.sinceMs) : null
  const max = clampInt(options?.max, 1, MAX_RESULT_FILES, MAX_RESULT_FILES)
  // A task name is a directory name here; anything unexpected is ignored.
  const taskName = typeof options?.task === 'string' && /^[A-Za-z0-9_.]+$/.test(options.task) ? options.task : ''

  /** @type {string[]} */
  const paths = []
  for (const buildDir of await findBuildDirs(root)) {
    if (normalized === 'unit') {
      const base = path.join(buildDir, 'test-results')
      await collectXmlFiles(taskName === '' ? base : path.join(base, taskName), 0, 2, paths)
    } else {
      await collectXmlFiles(path.join(buildDir, 'outputs', 'androidTest-results'), 0, 4, paths)
    }
  }

  /** @type {Array<{ path: string, relative: string, bytes: number, mtimeMs: number, kind: 'unit'|'instrumented' }>} */
  const files = []
  for (const file of paths) {
    let info
    try {
      info = await stat(file)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    if (sinceMs !== null && info.mtimeMs < sinceMs) continue
    files.push({
      path: file,
      relative: path.relative(root, file).replace(/\\/g, '/'),
      bytes: info.size,
      mtimeMs: info.mtimeMs,
      kind: normalized,
    })
  }
  files.sort((left, right) => right.mtimeMs - left.mtimeMs || left.relative.localeCompare(right.relative))
  return files.slice(0, max)
}

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------

/** A Chinese duration: `1.2 秒`, `12 秒`, `3 分 05 秒`. */
function secondsText(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return '未知时长'
  if (value < 1000) return `${Math.round(value)} 毫秒`
  const seconds = value / 1000
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : String(Math.round(seconds))} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  if (minutes < 60) return `${minutes} 分 ${rest} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

/** Gradle lines that carry no diagnosis on their own. */
const NOISE_LINE = /^(?:BUILD (?:FAILED|SUCCESSFUL)\b|> Task \S+ (?:FAILED|UP-TO-DATE|SKIPPED|NO-SOURCE)\b|FAILURE: Build failed|\* What went wrong:|\* Try:|\* Exception is:|Deprecated\b|Picked up JAVA_TOOL_OPTIONS|Try:|w: |Note: )/i

/** Lines that name a real cause. */
const ERROR_LINE = /error:|Error:|FAILED|failed|Could not |Unsupported|Exception|not found|No such|失败|无法|找不到/i

/**
 * The most useful line Gradle printed, for a one-sentence message.
 * @param {unknown} value
 */
function lastErrorLine(value) {
  const lines = String(value ?? '').split(/\r?\n/).map(part => part.trim()).filter(part => part !== '')
  /** @type {string[]} */
  const meaningful = []
  for (const line of lines) {
    if (NOISE_LINE.test(line)) continue
    meaningful.push(line)
  }
  for (let index = meaningful.length - 1; index >= 0; index -= 1) {
    if (ERROR_LINE.test(meaningful[index])) return oneLine(meaningful[index], 240)
  }
  return meaningful.length === 0 ? '' : oneLine(meaningful[meaningful.length - 1], 240)
}

/** A bounded ring of streamed output lines. */
function createLineTail(limit = MAX_OUTPUT_LINES) {
  /** @type {string[]} */
  const lines = []
  return {
    /** @param {unknown} line */
    push(line) {
      lines.push(String(line ?? ''))
      if (lines.length > limit) lines.splice(0, lines.length - limit)
    },
    text() {
      return lines.join('\n')
    },
  }
}

/**
 * Keep the first {@link MAX_CASES} cases, but never drop a failure before a pass:
 * a 500-case budget that threw away the one red test would be worse than useless.
 * @param {ReadonlyArray<Record<string, any>>} cases
 */
function capCases(cases) {
  const list = Array.isArray(cases) ? cases : []
  if (list.length <= MAX_CASES) return { cases: [...list], dropped: 0 }
  const kept = [...list.filter(isFailure), ...list.filter(entry => !isFailure(entry))].slice(0, MAX_CASES)
  return { cases: kept, dropped: list.length - kept.length }
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/**
 * Create the test runner.
 *
 * @param {{
 *   env?: { get?: () => any, probe?: (options?: any) => Promise<any> },
 *   settings?: { get?: () => any },
 *   tasks?: { start?: Function, wait?: Function, cancel?: Function },
 *   adb?: { devices?: Function, shell?: Function },
 *   gradle?: { build?: Function },
 *   logger?: { debug?: (message: string) => void, warn?: (message: string) => void },
 *   execImpl?: (command: string, args?: readonly string[], options?: Record<string, unknown>) => Promise<any>,
 *   now?: () => number,
 * }} [options]
 */
export function createTestRunner(options = {}) {
  const { env, settings, tasks, adb, gradle } = options
  const logger = options.logger ?? {}
  /** Clock seam: tests pin durations instead of measuring the machine. */
  const clock = typeof options.now === 'function' ? options.now : () => Date.now()
  /**
   * Process seam. The adb facade is the normal path; when a caller builds a
   * runner without one, `am instrument` still runs through this runner and the
   * adb executable resolved from settings/the environment.
   */
  const execImpl = typeof options.execImpl === 'function' ? options.execImpl : runProcess
  /** Runs in flight, so `dispose()` can stop them. */
  const active = new Set()

  /** Settings snapshot, tolerating a stub or a failed read. */
  function readSettings() {
    try {
      const value = settings?.get?.()
      return value !== undefined && value !== null ? value : {}
    } catch (error) {
      logger.warn?.(`android-forge: 读取设置失败：${String(error)}`)
      return {}
    }
  }

  /** Combine the caller's signal with this runner's own, so dispose() can abort work. */
  function createScope(signal) {
    const controller = new AbortController()
    const external = signal !== undefined && signal !== null && typeof signal === 'object' ? signal : null
    const onAbort = () => {
      try {
        controller.abort()
      } catch {
        /* already aborted */
      }
    }
    if (external !== null) {
      if (external.aborted === true) onAbort()
      else external.addEventListener?.('abort', onAbort, { once: true })
    }
    return {
      signal: controller.signal,
      abort: onAbort,
      /** Unhook the caller's abort listener once the run is over. */
      release() {
        external?.removeEventListener?.('abort', onAbort)
      },
    }
  }

  /** adb executable, resolved the same way the Host resolves it. */
  function resolveAdbPath() {
    const configured = String(readSettings()?.paths?.adb ?? '').trim()
    if (configured !== '') return configured
    const detected = String(env?.get?.()?.tools?.adb ?? '').trim()
    if (detected !== '') return detected
    for (const variable of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
      const root = process.env[variable]
      if (typeof root !== 'string' || root === '') continue
      const candidate = path.join(root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
      if (existsSync(candidate)) return candidate
    }
    return resolveExecutable([], ['adb'])
  }

  /** `adb shell <argv>` through the facade, or through adb directly when absent. */
  async function runAdbShell(serial, argv, runOptions = {}) {
    if (adb !== undefined && adb !== null && typeof adb.shell === 'function') {
      return await adb.shell(serial, argv, runOptions)
    }
    const executable = resolveAdbPath()
    if (executable === '') {
      throw new Error('没有找到 adb：请先在「安卓工坊 → 设置」里指定 Android SDK 或 adb 路径。')
    }
    const args = []
    if (serial !== '') args.push('-s', String(serial))
    args.push('shell', ...argv)
    return await execImpl(executable, args, { mustSucceed: false, ...runOptions })
  }

  /**
   * The device an instrumented test needs, or a sentence naming what is missing.
   * @param {{ signal?: AbortSignal }} [runOptions]
   */
  async function requireDevice(runOptions = {}) {
    if (adb === undefined || adb === null || typeof adb.devices !== 'function') {
      return {
        ok: false,
        serials: [],
        message: '仪器化测试需要一台已连接的设备：没有可用的 adb。先在「安卓工坊 → 设置」里指定 Android SDK 或 adb 路径。',
      }
    }
    let listing
    try {
      listing = await adb.devices({ signal: runOptions.signal })
    } catch (error) {
      return {
        ok: false,
        serials: [],
        message: `仪器化测试需要一台已连接的设备，但读取设备列表失败：${oneLine(String(/** @type {any} */ (error)?.message ?? error), 200)}`,
      }
    }
    if (listing !== undefined && listing !== null && listing.ok === false) {
      return {
        ok: false,
        serials: [],
        message: `仪器化测试需要一台已连接的设备，但 adb devices 执行失败：${oneLine(String(listing.error ?? ''), 200) || '没有输出'}`,
      }
    }
    const rows = Array.isArray(listing?.rows) ? listing.rows.filter(row => row !== null && typeof row === 'object') : []
    const serials = rows
      .filter(row => String(row.state ?? '') === 'device' && String(row.serial ?? '') !== '')
      .map(row => String(row.serial))
    if (serials.length > 0) return { ok: true, serials, message: '' }
    if (rows.length === 0) {
      return {
        ok: false,
        serials: [],
        message: '仪器化测试需要一台已连接的设备：adb devices 里一台设备都没有。先在「安卓工坊」页面启动模拟器或连上手机，再重试。',
      }
    }
    const states = rows.map(row => `${String(row.serial ?? '?')}=${String(row.state ?? '?')}`)
    return {
      ok: false,
      serials: [],
      message: `仪器化测试需要一台已就绪的设备：现在的状态是 ${oneLine(states.join('、'), 200)}（需要 device；unauthorized 要先在手机上允许 USB 调试，offline 要等它启动完成）。`,
    }
  }

  /**
   * Run one Gradle task and normalise the answer.
   *
   * Two phases on purpose. The builder starts the build and hands back a task id;
   * this waits for it, and a timeout or abort cancels *that* task — which aborts
   * the controller the Gradle process is wired to, so the JVM really stops.
   * Waiting through `build({ wait: true })` would instead leave the build running
   * after the tool call returned.
   */
  async function runGradleTask(projectDir, gradleTask, runOptions) {
    const { timeoutMs, extraArgs, env: childEnv, signal, onLine } = runOptions
    /** @type {Record<string, any>} */
    const base = { projectDir, tasks: [gradleTask], timeoutMs, extraArgs }
    if (childEnv !== undefined && childEnv !== null) base.env = childEnv
    if (onLine !== undefined) base.onLine = onLine

    const registry = tasks !== undefined && tasks !== null ? tasks : null
    if (registry !== null && typeof registry.start === 'function' && typeof registry.wait === 'function') {
      let started
      try {
        started = await gradle.build({ ...base, wait: false })
      } catch (error) {
        return { ok: false, cancelled: false, timedOut: false, output: '', message: String(/** @type {any} */ (error)?.message ?? error) }
      }
      const taskId = String(started?.taskId ?? '')
      if (taskId !== '') {
        if (signal?.aborted === true) {
          try {
            registry.cancel?.(taskId)
          } catch {
            /* the task already finished */
          }
          return { ok: false, cancelled: true, timedOut: false, output: '', message: '测试已取消。' }
        }
        const view = await registry.wait(taskId, { timeoutMs: timeoutMs + WAIT_SLACK_MS, signal })
        if (view === undefined) {
          return { ok: false, cancelled: false, timedOut: false, output: '', message: '测试任务丢失（可能已被清理），请重试。' }
        }
        if (view.timedOut === true) {
          try {
            registry.cancel?.(taskId)
          } catch {
            /* the task already finished */
          }
          return {
            ok: false,
            cancelled: false,
            timedOut: true,
            output: '',
            message: `Gradle 测试超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已取消。看输出判断是卡在下载、编译还是设备。`,
          }
        }
        if (view.cancelledWaiter === true || view.status === 'cancelled') {
          try {
            registry.cancel?.(taskId)
          } catch {
            /* the task already finished */
          }
          return { ok: false, cancelled: true, timedOut: false, output: '', message: '测试已取消。' }
        }
        const result = view.result !== null && typeof view.result === 'object' ? view.result : {}
        return {
          ok: view.status === 'succeeded' && result.ok === true,
          cancelled: false,
          timedOut: false,
          output: String(result.output ?? ''),
          message: String(result.message ?? view.error ?? ''),
          durationMs: Number(view.durationMs) || 0,
        }
      }
    }

    let result
    try {
      result = await gradle.build({ ...base, wait: true, signal })
    } catch (error) {
      return { ok: false, cancelled: false, timedOut: false, output: '', message: String(/** @type {any} */ (error)?.message ?? error) }
    }
    return {
      ok: result?.ok === true,
      cancelled: false,
      timedOut: false,
      output: String(result?.output ?? ''),
      message: String(result?.message ?? ''),
      durationMs: Number(result?.durationMs) || 0,
    }
  }

  /** Read and parse every report file, keeping the compact per-file view. */
  async function readCases(files) {
    /** @type {ReturnType<typeof parseJUnitXml>['cases']} */
    const cases = []
    /** @type {Array<{ relative: string, bytes: number, mtimeMs: number, kind: string, cases: number }>} */
    const used = []
    for (const entry of files) {
      let text = ''
      try {
        text = await readFile(entry.path, 'utf8')
      } catch (error) {
        logger.warn?.(`android-forge: 读取测试报告失败 ${entry.path}: ${String(error)}`)
        continue
      }
      const parsed = parseJUnitXml(text)
      for (const item of parsed.cases) cases.push(item)
      used.push({ relative: entry.relative, bytes: entry.bytes, mtimeMs: entry.mtimeMs, kind: entry.kind, cases: parsed.cases.length })
    }
    return { cases, files: used }
  }

  /**
   * Run the project's tests through Gradle.
   *
   * `mode: 'unit'` runs `testDebugUnitTest`; `mode: 'instrumented'` runs
   * `connectedDebugAndroidTest` and therefore needs a connected device first.
   * A filter maps to Gradle's `--tests` (unit only).
   *
   * A red test is never thrown: `ok` says whether the Gradle task succeeded *and*
   * no case failed, `results`/`summary` carry the cases, and `message` is one
   * Chinese sentence.
   *
   * @param {{
   *   projectDir: string, mode?: 'unit'|'instrumented', filter?: string,
   *   timeoutMs?: number, extraArgs?: string[], env?: Record<string, string>,
   *   signal?: AbortSignal,
   * }} input
   */
  async function runGradleTests(input = {}) {
    const startedAt = clock()
    const runMode = input?.mode === undefined || input?.mode === null || String(input.mode).trim() === ''
      ? 'unit'
      : String(input.mode).trim()
    const scope = createScope(input?.signal)
    active.add(scope)
    /** @param {string} message @param {Record<string, any>} [overrides] */
    const failedRun = (message, overrides = {}) => ({
      ok: false,
      mode: runMode === 'instrumented' ? 'instrumented' : 'unit',
      taskOk: false,
      results: [],
      summary: summarizeCases([]),
      files: [],
      truncated: 0,
      durationMs: Math.max(0, Math.round(clock() - startedAt)),
      output: '',
      message,
      ...overrides,
    })

    try {
      if (runMode !== 'unit' && runMode !== 'instrumented') {
        return failedRun(`不认识的测试类型：${oneLine(runMode, 40)}（只支持 unit / instrumented）。`)
      }
      if (scope.signal.aborted === true) return failedRun('测试已取消。', { cancelled: true })

      const projectDirText = String(input?.projectDir ?? '').trim()
      if (projectDirText === '') return failedRun('需要给出工程目录（projectDir）。')
      const projectDir = path.resolve(projectDirText)
      let directory = false
      try {
        directory = (await stat(projectDir)).isDirectory()
      } catch {
        directory = false
      }
      if (!directory) return failedRun(`工程目录不存在：${projectDir}`)

      const filter = String(input?.filter ?? '').trim()
      if (filter.length > 300 || /[\r\n]/.test(filter) || filter.startsWith('-')) {
        return failedRun('过滤条件不合法：filter 是一段类名/方法名模式（如 com.example.FooTest），不能以 - 开头，也不能包含换行。')
      }
      if (runMode === 'instrumented' && filter !== '') {
        // Misuse, not a test result: Gradle has no per-class filter for connected
        // tests, and silently dropping it would run the whole suite instead.
        throw new Error('仪器化测试不支持 Gradle 的 --tests 过滤（connectedDebugAndroidTest 会跑整台设备上的全部用例）。要只跑几个类：先用 apk 工具装好测试 APK，再用 amInstrument 并给出 filter="com.example.FooTest#bar"。')
      }

      const gradleTask = runMode === 'unit' ? UNIT_TEST_TASK : INSTRUMENTED_TEST_TASK
      const timeoutMs = clampInt(input?.timeoutMs, 10_000, 3_600_000, DEFAULT_GRADLE_TEST_TIMEOUT_MS)

      if (runMode === 'instrumented') {
        const device = await requireDevice({ signal: scope.signal })
        if (!device.ok) return failedRun(device.message)
      }

      if (gradle === undefined || gradle === null || typeof gradle.build !== 'function') {
        return failedRun('没有可用的 Gradle 构建器：createTestRunner 缺少 gradle 依赖。')
      }

      /** @type {string[]} */
      const extraArgs = (Array.isArray(input?.extraArgs) ? input.extraArgs : [])
        .map(value => String(value ?? ''))
        .filter(value => value !== '')
      if (filter !== '') extraArgs.push('--tests', filter)

      const tail = createLineTail()
      const gradleResult = await runGradleTask(projectDir, gradleTask, {
        timeoutMs,
        extraArgs,
        env: input?.env,
        signal: scope.signal,
        onLine: line => tail.push(line),
      })
      const capturedOutput = tail.text().trim() !== '' ? tail.text() : String(gradleResult.output ?? '')
      const output = clip(capturedOutput, OUTPUT_LIMIT, { fromEnd: true })

      if (gradleResult.cancelled === true) return failedRun('测试已取消。', { cancelled: true, output })
      if (gradleResult.timedOut === true) return failedRun(gradleResult.message, { output })

      const taskOk = gradleResult.ok === true
      const reportKind = runMode === 'unit' ? 'unit' : 'instrumented'
      // Reports are dated: an XML left by an earlier run must not be attributed
      // to this one — and a build that fails during configuration writes nothing,
      // so the previous report would otherwise look like this run's result.
      let files = await collectResultFiles(projectDir, reportKind, {
        sinceMs: startedAt - REPORT_SLACK_MS,
        task: gradleTask,
      })
      let reused = false
      if (files.length === 0 && taskOk) {
        // A second identical run is UP-TO-DATE, and Gradle leaves the previous
        // report in place. That report still describes the same inputs, so it is
        // the honest answer — as long as the message says it was reused.
        const existing = await collectResultFiles(projectDir, reportKind, { task: gradleTask })
        if (existing.length > 0) {
          files = existing
          reused = true
        }
      }
      const parsed = await readCases(files)
      const summary = summarizeCases(parsed.cases)
      const capped = capCases(parsed.cases)
      const label = runMode === 'unit' ? '单元测试' : '仪器化测试'
      const detail = lastErrorLine(output) || oneLine(gradleResult.message, 240)
      const reusedNote = reused ? '（本次没有重新生成报告，用的是上一次运行的结果。）' : ''

      let message
      if (summary.total === 0) {
        if (taskOk) {
          message = `${label}：Gradle 任务成功，但没有产出任何测试报告（${gradleTask} 可能因为没有测试源码被跳过）。`
        } else if (output === '' && gradleResult.message === '') {
          message = `${label}失败：Gradle 在产出测试报告之前就失败了，而且没有留下输出。`
        } else {
          message = `${label}失败：Gradle 在产出测试报告之前就失败了。${detail}`
        }
      } else {
        // Only spell out the breakdown when there is something to break down;
        // "3 个用例，3 通过" would just repeat itself.
        const counts = summary.failed > 0 || summary.skipped > 0
          ? `${summary.total} 个用例，${summary.passed} 通过`
            + (summary.failed > 0 ? `、${summary.failed} 失败` : '')
            + (summary.skipped > 0 ? `、${summary.skipped} 跳过` : '')
          : `${summary.total} 个用例`
        if (summary.failed > 0) {
          message = `${label}：${counts}（${secondsText(clock() - startedAt)}）。`
        } else if (!taskOk) {
          message = `${label}：${counts}（${secondsText(clock() - startedAt)}），但 Gradle 任务本身失败了。${detail}`
        } else {
          message = `${label}通过：${counts}（${secondsText(clock() - startedAt)}）。`
        }
        if (capped.dropped > 0) {
          message += `（结果只列出前 ${MAX_CASES} 个用例，另有 ${capped.dropped} 个未列出。）`
        }
      }
      message += reusedNote

      return {
        ok: taskOk && summary.failed === 0,
        mode: runMode,
        taskOk,
        results: capped.cases,
        summary,
        files: parsed.files,
        truncated: capped.dropped,
        durationMs: Math.max(0, Math.round(clock() - startedAt)),
        output,
        message,
      }
    } finally {
      active.delete(scope)
      scope.release()
    }
  }

  /**
   * Run a prebuilt test APK through `am instrument`.
   *
   * @param {{
   *   serial?: string, package: string, runner?: string, filter?: string,
   *   extraArgs?: string[], timeoutMs?: number, signal?: AbortSignal,
   * }} input
   */
  async function amInstrument(input = {}) {
    const startedAt = clock()
    const scope = createScope(input?.signal)
    active.add(scope)
    let component = ''
    /** @param {string} message @param {Record<string, any>} [overrides] */
    const fail = (message, overrides = {}) => ({
      ok: false,
      code: null,
      tests: 0,
      failures: 0,
      ignored: 0,
      output: '',
      component,
      durationMs: Math.max(0, Math.round(clock() - startedAt)),
      message,
      ...overrides,
    })

    try {
      const pkg = String(input?.package ?? '').trim()
      if (pkg === '') return fail('需要给出测试包名（package），例如 com.example.app.test。')
      if (!PACKAGE_PATTERN.test(pkg)) {
        return fail(`包名不合法：${oneLine(pkg, 80)}。只允许字母、数字、下划线和点，例如 com.example.app.test。`)
      }
      const runnerText = String(input?.runner ?? '').trim() || DEFAULT_RUNNER
      component = runnerText.includes('/') ? runnerText : `${pkg}/${runnerText}`
      const slash = component.indexOf('/')
      if (slash <= 0 || slash === component.length - 1
        || !PACKAGE_PATTERN.test(component.slice(0, slash))
        || !PACKAGE_PATTERN.test(component.slice(slash + 1))) {
        return fail(`测试组件不合法：${oneLine(component, 120)}。需要 <测试包名>/<runner 类名>。`)
      }

      const filter = String(input?.filter ?? '').trim()
      if (filter.length > 300 || /[\r\n]/.test(filter) || filter.startsWith('-')) {
        return fail('过滤条件不合法：filter 是类名/方法名（如 com.example.FooTest#bar），不能以 - 开头或包含换行。')
      }
      if (scope.signal.aborted === true) return fail('仪器化测试已取消。', { cancelled: true })

      const timeoutMs = clampInt(input?.timeoutMs, 10_000, 3_600_000, DEFAULT_INSTRUMENT_TIMEOUT_MS)
      /** @type {string[]} */
      const extraArgs = (Array.isArray(input?.extraArgs) ? input.extraArgs : [])
        .map(value => String(value ?? '').trim())
        .filter(value => value !== '')
      if (extraArgs.length > 32) return fail('extraArgs 最多 32 项。')

      const argv = ['am', 'instrument', '-w', '-r']
      for (const extra of extraArgs) argv.push(extra)
      if (filter !== '') argv.push('-e', 'class', filter)
      argv.push(component)

      const explicitSerial = String(input?.serial ?? '').trim()
      const serial = explicitSerial !== '' ? explicitSerial : String(readSettings()?.defaults?.serial ?? '').trim()

      let result
      try {
        result = await runAdbShell(serial, argv, { timeoutMs, signal: scope.signal })
      } catch (error) {
        return fail(`无法执行 adb shell am instrument：${oneLine(String(/** @type {any} */ (error)?.message ?? error), 240)}`, { cancelled: /** @type {any} */ (error)?.cancelled === true })
      }

      const text = `${String(result?.stdout ?? '')}\n${String(result?.stderr ?? '')}`.trim()
      if (result?.cancelled === true) {
        return fail('仪器化测试已取消（adb 命令被中断）。', { cancelled: true, output: clip(text, OUTPUT_LIMIT, { fromEnd: true }) })
      }
      if (result?.timedOut === true) {
        return fail(`仪器化测试超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已终止。`, { output: clip(text, OUTPUT_LIMIT, { fromEnd: true }) })
      }
      if (text === '') {
        return fail('adb 没有返回任何输出：确认设备还在线，并且测试包已经安装（adb install -t <test.apk>）。')
      }

      const parsed = parseAmInstrument(text)
      const adbFailed = result?.ok === false
      // adb itself can fail before any instrumentation line exists ("no
      // devices/emulators found", "more than one device"); then its own message
      // is the only useful thing to say.
      const adbDetail = adbFailed
        ? (lastErrorLine(text) || oneLine(text, 200))
        : ''
      let message = parsed.message
      if (adbFailed && parsed.ok !== true) {
        const exit = `adb 退出码 ${result?.code ?? '未知'}`
        message = adbDetail !== '' && !parsed.message.includes(adbDetail)
          ? `${parsed.message} ${adbDetail}（${exit}）`
          : `${parsed.message}（${exit}）`
      }
      return {
        ok: parsed.ok,
        code: parsed.code,
        tests: parsed.tests,
        failures: parsed.failures,
        ignored: parsed.ignored,
        output: parsed.output,
        component,
        durationMs: Math.max(0, Math.round(clock() - startedAt)),
        message,
      }
    } finally {
      active.delete(scope)
      scope.release()
    }
  }

  /**
   * List the test reports the project already has, without running anything.
   *
   * @param {{ projectDir: string }} input
   */
  async function results(input = {}) {
    const startedAt = clock()
    const projectDirText = String(input?.projectDir ?? '').trim()
    if (projectDirText === '') {
      return { ok: false, projectDir: '', files: [], unit: null, instrumented: null, durationMs: 0, message: '需要给出工程目录（projectDir）。' }
    }
    const projectDir = path.resolve(projectDirText)
    let directory = false
    try {
      directory = (await stat(projectDir)).isDirectory()
    } catch {
      directory = false
    }
    if (!directory) {
      return { ok: false, projectDir, files: [], unit: null, instrumented: null, durationMs: Math.max(0, Math.round(clock() - startedAt)), message: `工程目录不存在：${projectDir}` }
    }

    const unitFiles = await collectResultFiles(projectDir, 'unit')
    const instrumentedFiles = await collectResultFiles(projectDir, 'instrumented')
    const unit = unitFiles.length === 0 ? null : summarizeCases((await readCases(unitFiles)).cases)
    const instrumented = instrumentedFiles.length === 0 ? null : summarizeCases((await readCases(instrumentedFiles)).cases)

    const files = [...unitFiles, ...instrumentedFiles]
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
      .slice(0, 100)
      .map(entry => ({ relative: entry.relative, kind: entry.kind, bytes: entry.bytes, mtimeMs: entry.mtimeMs }))

    /** @type {string[]} */
    const parts = []
    if (unit !== null) {
      parts.push(`单元测试 ${unit.total} 个用例（${unit.passed} 通过${unit.failed > 0 ? `、${unit.failed} 失败` : ''}${unit.skipped > 0 ? `、${unit.skipped} 跳过` : ''}）`)
    }
    if (instrumented !== null) {
      parts.push(`仪器化测试 ${instrumented.total} 个用例（${instrumented.passed} 通过${instrumented.failed > 0 ? `、${instrumented.failed} 失败` : ''}${instrumented.skipped > 0 ? `、${instrumented.skipped} 跳过` : ''}）`)
    }
    const message = files.length === 0
      ? '工程里没有找到测试报告 XML：先跑一次单元测试或仪器化测试（runGradleTests）。'
      : `工程里已有 ${files.length} 个测试报告文件：${parts.join('；')}。`

    return {
      ok: true,
      projectDir,
      files,
      unit,
      instrumented,
      durationMs: Math.max(0, Math.round(clock() - startedAt)),
      message,
    }
  }

  /** Abort in-flight runs (plugin unload). */
  async function dispose() {
    for (const scope of [...active]) {
      try {
        scope.abort()
      } catch {
        /* already aborted */
      }
    }
    active.clear()
    logger.debug?.('android-forge: test runner disposed')
  }

  return { runGradleTests, amInstrument, results, dispose }
}
