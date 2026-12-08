/**
 * Performance module tests.
 *
 * Three layers, matching how `lib/perf.js` is built:
 *  - every parser runs against **real** `dumpsys` output captured on this
 *    machine's device (Android 15, `127.0.0.1:16384`), trimmed to the lines the
 *    parser reads but otherwise verbatim, so a format change shows up here first;
 *  - the pure summary/CSV/compare helpers are checked against hand-computed
 *    values, including the empty and single-sample cases a stopped-early
 *    session produces;
 *  - the real device is exercised end to end (snapshot, a 3 s monitoring
 *    session, report + CSV, a second session, the concurrency cap). Those cases
 *    SKIP when `adb devices` has no row in state `device`.
 *
 *   node `
 *     test/perf.test.mjs
 *
 * `FORGE_PERF_TRACE=1` additionally captures a real 3 s Perfetto trace; without
 * it that case SKIPs (it is the only test that writes a multi-megabyte file).
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  CSV_COLUMNS,
  compareSummaries,
  createPerf,
  isSafePackage,
  parseBattery,
  parseCpuInfo,
  parseDisk,
  parseFrameStats,
  parseGfxInfo,
  parseMemInfo,
  parseMemTotal,
  parseProcStat,
  parseThermal,
  summarizeSamples,
  toCsv,
} from '../packages/core/lib/perf.js'
import { createAdb } from '../packages/core/lib/adb.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createSettings } from '../packages/core/lib/settings.js'
import { createTasks } from '../packages/core/lib/tasks.js'

// ---------------------------------------------------------------------------
// Fixtures: real device output, trimmed
// ---------------------------------------------------------------------------

/** `adb shell dumpsys gfxinfo com.android.settings` (HISTOGRAM trimmed). */
const GFXINFO_FIXTURE = `Applications Graphics Acceleration Info:
Uptime: 7220120 Realtime: 7220120

** Graphics info for pid 4891 [com.android.settings] **

Stats since: 604864188461ns
Total frames rendered: 301
Janky frames: 6 (1.99%)
Janky frames (legacy): 25 (8.31%)
50th percentile: 5ms
90th percentile: 17ms
95th percentile: 21ms
99th percentile: 48ms
Number Missed Vsync: 2
Number High input latency: 79
Number Slow UI thread: 5
Number Slow bitmap uploads: 0
Number Slow issue draw commands: 3
Number Frame deadline missed: 6
Number Frame deadline missed (legacy): 9
HISTOGRAM: 5ms=242 6ms=1 7ms=5 8ms=4 9ms=3
50th gpu percentile: 1ms
90th gpu percentile: 1ms
95th gpu percentile: 1ms
99th gpu percentile: 1ms
Pipeline=Skia (OpenGL)
`

/** `adb shell dumpsys meminfo com.android.settings` (table rows trimmed). */
const MEMINFO_FIXTURE = `Applications Memory Usage (in Kilobytes):
Uptime: 7220171 Realtime: 7220171

** MEMINFO in pid 4891 [com.android.settings] **
                   Pss  Private  Private     Swap      Rss     Heap     Heap     Heap
                 Total    Dirty    Clean    Dirty    Total     Size    Alloc     Free
                ------   ------   ------   ------   ------   ------   ------   ------
  Native Heap    10200    10092        0        0    12748    19316     9430     5943
  Dalvik Heap     6714     6432        0        0    12696    13198     6599     6599
 Dalvik Other     3013     2968        0        0     3500
        Stack      732      732        0        0      740
     .apk mmap    16869        0    15908        0    18528
     .art mmap     2611     1156       32        0    31756
   Other mmap     4072        4     3104        0     6524
      Unknown     2044     2028        0        0     2800
        TOTAL    63488    24376    23600        0   185620    32514    16029    12542

 App Summary
                       Pss(KB)                        Rss(KB)
                        ------                         ------
           Java Heap:     7620                          44452
         Native Heap:    10092                          12748
                Code:    21296                          113540
               Stack:      732                            740
            Graphics:        0                              0
       Private Other:     8236
              System:     15512
             Unknown:                                   14140

           TOTAL PSS:    63488            TOTAL RSS:   185620      TOTAL SWAP (KB):        0

 Objects
               Views:      132         ViewRootImpl:        1
`

/** `adb shell dumpsys cpuinfo` (verbatim). */
const CPUINFO_FIXTURE = `Load: 1.22 / 1.13 / 1.1
CPU usage from 20241ms to 13088ms ago (2026-12-07 16:12:02.402 to 2026-12-07 16:12:09.555):
  6.2% 1069/app.lawnchair: 5.5% user + 0.6% kernel / faults: 345 minor
  2.5% 691/surfaceflinger: 0.6% user + 1.8% kernel
  0% 757/storaged: 0% user + 0% kernel / faults: 107827 minor
  0.4% 835/system_server: 0.2% user + 0.1% kernel / faults: 218 minor
  0.1% 1/init: 0% user + 0.1% kernel / faults: 47 minor
  0% 679/iptables-restore: 0% user + 0% kernel
  0% 1582/com.android.permissioncontroller: 0% user + 0% kernel / faults: 5 minor
2.5% TOTAL: 1.6% user + 0.7% kernel + 0% iowait + 0% softirq
`

/** `adb shell dumpsys gfxinfo com.android.settings framestats` (3 data rows). */
const FRAMESTATS_FIXTURE = `Applications Graphics Acceleration Info:
Uptime: 7220592 Realtime: 7220592

** Graphics info for pid 4891 [com.android.settings] **

Stats since: 604864188461ns
Total frames rendered: 301

---PROFILEDATA---
Flags,FrameTimelineVsyncId,IntendedVsync,Vsync,InputEventId,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,FrameDeadline,FrameInterval,FrameStartTime,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted,DequeueBufferDuration,QueueBufferDuration,GpuCompleted,SwapBuffersCompleted,DisplayPresentTime,CommandSubmissionCompleted,
0,215491,6542684071626,6542684071626,0,6542684424787,6542684428777,6542684428907,6542687218253,6542700738292,6542684421371,16666666,6542687582654,6542687631551,6542687777375,6542688766317,6542689174066,1332,83889,6542688766317,6542689174066,0,6542688766317,
0,215499,6542700738292,6542700738292,0,6542701116586,6542701117630,6542701299395,6542701391119,6542717404958,6542701113480,16666666,6542702138868,6542702182922,6542702460421,6542703238790,6542703579434,1015,114765,6542703238790,6542703579434,0,6542703238790,
0,215507,6542717404958,6542717404958,0,6542718413153,6542718417810,6542718878498,6542719187311,6542734071624,6542718393267,16666666,6542719509068,6542719530775,6542719639727,6542720231055,6542720588316,1278,133225,6542720231055,6542720588316,0,6542720231055,
---PROFILEDATA---
`

/** `adb shell cat /proc/4891/stat` (comm truncated by Android to 15 chars). */
const PROC_STAT_FIXTURE = '4891 (ndroid.settings) S 657 657 1 0 -1 4194624 21551 0 955 0 141 48 0 0 20 0 41 0 60428 16748101632 45511 18446744073709551615 1 1 0 0 0 0 4612 5 1073775864 0 0 0 17 0 0 0 0 0 0 0 0 0 0 0 0 0 0'

/** First line of `adb shell cat /proc/stat`. */
const PROC_CPU_FIXTURE = 'cpu  16416 5427 9946 2842683 1643 0 1074 0 0 0'

/** What the batched procfs read of one monitoring tick returns. */
const PROC_BATCH_FIXTURE = `@@stat
${PROC_CPU_FIXTURE}
@@load
1.05 1.13 1.10 1/1211 13980
@@mem
MemTotal:        5052968 kB
MemAvailable:    4081268 kB
MemFree:         3574672 kB
@@pid
4242 (ndroid.settings) S 657 657 1 0 -1 4194624 21551 0 955 0 141 48 0 0 20 0 41 0 60428 16748101632 45511 18446744073709551615 1 1 0 0 0 0 4612 5 1073775864 0 0 0 17 0 0 0 0 0 0 0 0 0 0 0 0 0 0
`

/** `adb shell cat /proc/meminfo` (head). */
const MEMINFO_PROC_FIXTURE = `MemTotal:        5052968 kB
MemFree:         3574672 kB
MemAvailable:    4081268 kB
Buffers:           17664 kB
Cached:           636524 kB
SwapCached:            0 kB
`

/** `adb shell dumpsys thermalservice` (head; note the listener block above). */
const THERMAL_FIXTURE = `IsStatusOverride: false
ThermalEventListeners:
\tcallbacks: 4
\tkilled: false
\tbroadcasts count: -1
ThermalStatusListeners:
\tcallbacks: 2
\tkilled: false
\tbroadcasts count: -1
Thermal Status: 0
Cached temperatures:
HAL Ready: false
`

/** `adb shell dumpsys battery` (head). */
const BATTERY_FIXTURE = `Current Battery Service state:
  AC powered: true
  USB powered: false
  Wireless powered: false
  Max charging current: 0
  status: 3
  health: 2
  present: true
  level: 98
  scale: 100
  voltage: 3
  temperature: 360
  technology: Li-ion
  Charging state: 0
`

/** `adb shell df -k /data` (mount point resolves to /data/user/0 here). */
const DF_FIXTURE = `Filesystem      1K-blocks    Used Available Use% Mounted on
/dev/block/sdc3 132023748 6510524 118786056   6% /data/user/0
`

/** A small meminfo dump for the offline snapshot test's demo package. */
const MEMINFO_DEMO_FIXTURE = `Applications Memory Usage (in Kilobytes):
Uptime: 100 Realtime: 100

** MEMINFO in pid 4242 [com.example.demo] **
                   Pss  Private  Private     Swap      Rss     Heap     Heap     Heap
                 Total    Dirty    Clean    Dirty    Total     Size    Alloc     Free
                ------   ------   ------   ------   ------   ------   ------   ------
  Native Heap    20000    19000        0        0    30000    32000    18000     9000
        TOTAL    50000    25000    20000        0   150000    32000    18000     9000

 App Summary
                       Pss(KB)                        Rss(KB)
                        ------                         ------
           Java Heap:    12000                          30000
         Native Heap:    19000                          30000
                Code:    15000                          90000
               Stack:      800                            900
            Graphics:     3200                           4000

           TOTAL PSS:    50000            TOTAL RSS:   150000      TOTAL SWAP (KB):        0
`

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

/** Build ten samples with constant metric values, for compare tests. */
function summaryOf(values) {
  return summarizeSamples(Array.from({ length: 10 }, (_, index) => ({
    ts: 1_700_000_000_000 + index * 1000,
    cpuPercentApp: values.cpu,
    pssKbApp: values.pss,
    recentFps: values.fps,
    jankPercent: values.jank,
    thermalStatus: 0,
  })))
}

/** Outputs the offline stub device answers with, keyed by the adb argv line. */
const STUB_OUTPUTS = {
  'pidof com.example.demo': '4242\n',
  'dumpsys meminfo com.example.demo': MEMINFO_DEMO_FIXTURE,
  'dumpsys gfxinfo com.example.demo': GFXINFO_FIXTURE,
  'dumpsys gfxinfo com.example.demo framestats': FRAMESTATS_FIXTURE,
  'dumpsys cpuinfo': CPUINFO_FIXTURE,
  'cat /proc/meminfo': MEMINFO_PROC_FIXTURE,
  'dumpsys thermalservice': THERMAL_FIXTURE,
  'dumpsys battery': BATTERY_FIXTURE,
  'df -k /data': DF_FIXTURE,
}

/**
 * A fake adb that answers from {@link STUB_OUTPUTS}; commands whose argv starts
 * with an entry of `fail` throw instead, like an adb call that died.
 */
function stubAdb({ fail = [], outputs = STUB_OUTPUTS } = {}) {
  return {
    available: () => true,
    devices: async () => ({ ok: true, rows: [] }),
    shell: async (serialArg, command) => {
      const key = Array.isArray(command) ? command.join(' ') : String(command)
      if (fail.some(prefix => key.startsWith(prefix))) throw new Error(`stub 失败：${key.slice(0, 40)}`)
      if (key.startsWith('echo @@stat')) return { ok: true, stdout: PROC_BATCH_FIXTURE, stderr: '', code: 0 }
      return { ok: true, stdout: outputs[key] ?? '', stderr: '', code: 0 }
    },
    run: async () => ({ ok: false, stdout: '', stderr: 'pull failed' }),
  }
}

/** Settings stub for the offline facades. */
const stubSettings = { get: () => ({ defaults: { serial: 'stub-serial' }, screenshots: { dir: '' } }) }

const scratch = await mkdtemp(path.join(tmpdir(), 'forge-perf-'))
const settings = createSettings({ filePath: path.join(scratch, 'settings.json'), logger })
await settings.ready()
const env = createEnvironment({ settings, logger })
await env.probe()
const adb = createAdb({ adbPath: () => env.get()?.tools?.adb ?? '', logger })
const tasks = createTasks({ logger })
const perf = createPerf({ adb, settings, tasks, logger })

/** First device adb reports in state `device`, or ''. */
const listing = await adb.devices().catch(() => ({ rows: [] }))
const device = Array.isArray(listing.rows) ? listing.rows.find(row => row.state === 'device') : undefined
const serial = device?.serial ?? ''

try {
  // ------------------------------------------------------------- 1. parsers
  await test('parseCpuInfo reads the load header and per-process percentages', () => {
    const value = parseCpuInfo(CPUINFO_FIXTURE)
    assert.deepEqual(value.load, [1.22, 1.13, 1.1])
    assert.equal(value.processes.length, 7)
    assert.deepEqual(value.processes[0], { pid: 1069, name: 'app.lawnchair', cpuPercent: 6.2, user: 5.5, kernel: 0.6 })
    assert.equal(value.processes[1].name, 'surfaceflinger')
    assert.equal(value.processes[1].kernel, 1.8)
    assert.equal(value.processes.some(process => process.name === 'TOTAL'), false)
  })

  await test('parseMemInfo reads the header, the TOTAL row and the App Summary', () => {
    const value = parseMemInfo(MEMINFO_FIXTURE)
    assert.equal(value.pid, 4891)
    assert.equal(value.package, 'com.android.settings')
    assert.equal(value.pssKb, 63488)
    assert.equal(value.rssKb, 185620)
    assert.equal(value.privateDirtyKb, 24376)
    assert.equal(value.swapKb, 0)
    assert.equal(value.javaHeapKb, 7620)
    assert.equal(value.nativeHeapKb, 10092)
    assert.equal(value.codeKb, 21296)
    assert.equal(value.stackKb, 732)
    assert.equal(value.graphicsKb, 0)
    assert.equal(value.rows.length, 8)
    assert.equal(value.rows[0].name, 'Native Heap')
    assert.equal(value.rows[0].pssKb, 10200)
    assert.equal(value.rows.some(row => row.name === 'TOTAL'), false)
  })

  await test('parseGfxInfo reads jank and the CPU percentiles, not the GPU ones', () => {
    const value = parseGfxInfo(GFXINFO_FIXTURE)
    assert.equal(value.totalFrames, 301)
    assert.equal(value.jankyFrames, 6)
    assert.equal(value.jankPercent, 1.99)
    assert.equal(value.legacyJanky, 25)
    assert.equal(value.p50, 5)
    assert.equal(value.p90, 17)
    assert.equal(value.p95, 21)
    assert.equal(value.p99, 48)
    assert.equal(value.sinceUptimeSec, 604.9)
    assert.equal(value.missedVsync, 2)
    assert.equal(value.frameDeadlineMissed, 6)
    assert.equal(value.slowDrawCommands, 3)
  })

  await test('parseFrameStats reads named columns and derives the frame rate', () => {
    const value = parseFrameStats(FRAMESTATS_FIXTURE)
    assert.equal(value.frameCount, 3)
    assert.equal(value.frames.length, 3)
    assert.equal(value.frames[0].frameCompletedMs, 6542689.174)
    assert.equal(value.frames[0].durationMs, 5.102)
    assert.equal(value.frames[1].durationMs, 2.841)
    assert.equal(value.frames[2].durationMs, 3.183)
    assert.equal(value.spanMs, 31.414)
    assert.equal(value.fpsRecent, 63.7)
    assert.equal(value.windowFps, 63.7)
  })

  await test('parseProcStat slices the truncated (comm) field', () => {
    const value = parseProcStat(PROC_STAT_FIXTURE)
    assert.equal(value.pid, 4891)
    assert.equal(value.name, 'ndroid.settings')
    assert.equal(value.utimeTicks, 141)
    assert.equal(value.stimeTicks, 48)
    assert.equal(value.cpuTicks, 189)
    assert.equal(value.cpuSec, 1.89)
  })

  await test('parseMemTotal prefers MemAvailable over MemFree', () => {
    const value = parseMemTotal(MEMINFO_PROC_FIXTURE)
    assert.equal(value.totalKb, 5052968)
    assert.equal(value.availableKb, 4081268)
    assert.equal(value.freeKb, 3574672)
  })

  await test('parseThermal ignores the listener block and labels the level', () => {
    const value = parseThermal(THERMAL_FIXTURE)
    assert.equal(value.status, 0)
    assert.equal(value.statusLabel, '正常（无节流）')
    assert.equal(parseThermal('ThermalStatus: 3').status, 3)
    assert.equal(parseThermal('ThermalStatus: 3').statusLabel, '严重节流')
    assert.equal(parseThermal('nothing here').status, -1)
  })

  await test('parseBattery converts tenths of a degree and detects charging', () => {
    const value = parseBattery(BATTERY_FIXTURE)
    assert.equal(value.level, 98)
    assert.equal(value.temperatureC, 36)
    assert.equal(value.voltageMv, 3)
    assert.equal(value.status, 3)
    assert.equal(value.charging, true)
    assert.equal(parseBattery('  level: 40\n  temperature: -50\n').temperatureC, -5)
  })

  await test('parseDisk reads the /data mount even when it resolves to /data/user/0', () => {
    const value = parseDisk(DF_FIXTURE)
    assert.deepEqual(value, { totalKb: 132023748, usedKb: 6510524, freeKb: 118786056 })
    assert.deepEqual(parseDisk(''), { totalKb: 0, usedKb: 0, freeKb: 0 })
    assert.deepEqual(parseDisk('Filesystem 1K-blocks Used Available Use% Mounted on\n'), { totalKb: 0, usedKb: 0, freeKb: 0 })
  })

  await test('every parser tolerates empty, Chinese, missing-column and N/A input', () => {
    const inputs = ['', 'No process found for: com.example.demo', '中文输出\n\n  N/A\n', 'Flags,\n0,', '\r\n', null, undefined, PROC_CPU_FIXTURE]
    const parsers = [
      parseCpuInfo, parseMemInfo, parseGfxInfo, parseFrameStats, parseProcStat,
      parseMemTotal, parseThermal, parseBattery, parseDisk,
    ]
    for (const parse of parsers) {
      for (const input of inputs) {
        const value = parse(input)
        assert.equal(typeof value, 'object')
        assert.notEqual(value, null)
      }
    }
    assert.equal(parseGfxInfo('中文').totalFrames, 0)
    assert.equal(parseMemInfo('N/A').pssKb, 0)
    assert.equal(parseMemInfo('No process found for: com.x').pid, 0)
    assert.equal(parseProcStat('N/A').pid, 0)
    assert.equal(parseBattery('N/A').level, 0)
    assert.equal(parseFrameStats('Flags,IntendedVsync,Vsync,FrameCompleted,\n').frameCount, 0)
  })

  await test('isSafePackage refuses shell metacharacters', () => {
    assert.equal(isSafePackage('com.android.settings'), true)
    assert.equal(isSafePackage('com.example.app_2'), true)
    assert.equal(isSafePackage('com.x; rm -rf /data'), false)
    assert.equal(isSafePackage('com.x && ls'), false)
    assert.equal(isSafePackage('com.x | sh'), false)
    assert.equal(isSafePackage(''), false)
    assert.equal(isSafePackage(null), false)
  })

  // ------------------------------------------------- 2. summaries and compare
  const SERIES = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((cpu, index) => ({
    ts: 1_700_000_000_000 + index * 1000,
    elapsedSec: index,
    cpuPercentApp: cpu,
    pssKbApp: cpu * 1000,
    recentFps: 30,
    jankPercent: 2,
    thermalStatus: 0,
  }))

  await test('summarizeSamples computes avg/p95/max from a known series', () => {
    const summary = summarizeSamples(SERIES)
    assert.equal(summary.count, 10)
    assert.equal(summary.durationSec, 9)
    assert.deepEqual(summary.cpu, { avg: 55, p95: 95.5, max: 100, min: 10 })
    assert.deepEqual(summary.pss, { avg: 55000, p95: 95500, max: 100000, min: 10000 })
    assert.equal(summary.fps.avg, 30)
    assert.equal(summary.fps.min, 30)
    assert.deepEqual(summary.jank, { avg: 2, p95: 2, max: 2, min: 2 })
    assert.deepEqual(summary.thermalChanges, [])
  })

  await test('summarizeSamples survives empty and single-sample sessions', () => {
    const empty = summarizeSamples([])
    assert.equal(empty.count, 0)
    assert.equal(empty.durationSec, 0)
    assert.deepEqual(empty.cpu, { avg: 0, p95: 0, max: 0, min: 0 })
    assert.deepEqual(empty.fps, { avg: 0, p95: 0, max: 0, min: 0 })
    assert.deepEqual(empty.thermalChanges, [])
    assert.equal(summarizeSamples(null).count, 0)

    const single = summarizeSamples([{ ts: 5, cpuPercentApp: 25, pssKbApp: 4096, recentFps: 60, jankPercent: 4, thermalStatus: 0 }])
    assert.equal(single.count, 1)
    assert.equal(single.durationSec, 0)
    assert.equal(single.cpu.avg, 25)
    assert.equal(single.cpu.p95, 25)
    assert.equal(single.pss.max, 4096)
    assert.equal(single.jank.max, 4)
  })

  await test('summarizeSamples records thermal status transitions', () => {
    const samples = [0, 0, 1, 1, 3].map((status, index) => ({
      ts: 1000 + index * 100,
      cpuPercentApp: 1,
      pssKbApp: 1,
      recentFps: 1,
      jankPercent: 0,
      thermalStatus: status,
    }))
    const summary = summarizeSamples(samples)
    assert.equal(summary.thermalChanges.length, 2)
    assert.deepEqual(summary.thermalChanges[0], { at: 1200, from: 0, to: 1, label: '正常（无节流） → 轻度节流' })
    assert.equal(summary.thermalChanges[1].from, 1)
    assert.equal(summary.thermalChanges[1].to, 3)
  })

  await test('compareSummaries calls a real improvement a win and noise a tie', () => {
    const better = compareSummaries(
      summaryOf({ cpu: 20, pss: 200_000, fps: 40, jank: 5 }),
      summaryOf({ cpu: 10, pss: 150_000, fps: 60, jank: 2 }),
    )
    assert.deepEqual(better.delta, { cpuAvg: -10, pssAvg: -50_000, fpsAvg: 20, jankAvg: -3, countDelta: 0 })
    assert.equal(better.verdictKind, 'better')
    assert.match(better.verdict, /^变好了：/)
    assert.equal(better.better.length, 4)
    assert.equal(better.worse.length, 0)

    const worse = compareSummaries(
      summaryOf({ cpu: 10, pss: 100_000, fps: 60, jank: 1 }),
      summaryOf({ cpu: 30, pss: 200_000, fps: 45, jank: 4 }),
    )
    assert.equal(worse.verdictKind, 'worse')
    assert.match(worse.verdict, /^变差了：/)
    assert.equal(worse.worse.length, 4)

    const noise = compareSummaries(
      summaryOf({ cpu: 10, pss: 100_000, fps: 60, jank: 2 }),
      summaryOf({ cpu: 10.3, pss: 101_000, fps: 60.5, jank: 2.2 }),
    )
    assert.equal(noise.verdictKind, 'same')
    assert.match(noise.verdict, /^基本持平：/)
    assert.equal(noise.better.length + noise.worse.length, 0)

    const mixed = compareSummaries(
      summaryOf({ cpu: 20, pss: 100_000, fps: 50, jank: 2 }),
      summaryOf({ cpu: 30, pss: 50_000, fps: 50, jank: 2 }),
    )
    assert.equal(mixed.verdictKind, 'mixed')
    assert.match(mixed.verdict, /^有好有坏：/)
    assert.equal(mixed.delta.cpuAvg, 10)
    assert.equal(mixed.delta.pssAvg, -50_000)
  })

  // ------------------------------------------------------------------ 3. CSV
  await test('toCsv writes a header and one row per sample', () => {
    const csv = toCsv([{ ts: 1, cpuPercentApp: 12.5 }, { ts: 2 }])
    const lines = csv.split('\n').filter(line => line !== '')
    assert.equal(lines.length, 3)
    assert.equal(lines[0], CSV_COLUMNS.join(','))
    assert.equal(lines[1].split(',').length, CSV_COLUMNS.length)
    assert.equal(lines[1].startsWith('1,,12.5,'), true)
    assert.equal(lines[2].startsWith('2,'), true)
    assert.equal(CSV_COLUMNS.includes('ts'), true)
    assert.equal(CSV_COLUMNS.includes('pssKbApp'), true)
    assert.equal(CSV_COLUMNS.includes('recentFps'), true)
    assert.equal(CSV_COLUMNS.includes('thermalStatus'), true)
    assert.equal(CSV_COLUMNS.includes('systemFreeKb'), true)
  })

  await test('toCsv escapes commas, quotes and newlines', () => {
    const csv = toCsv([{ ts: 1, label: 'a,"b"\nc' }], ['ts', 'label'])
    assert.equal(csv, 'ts,label\n1,"a,""b""\nc"\n')
    const plain = toCsv([{ note: '简单' }], ['note'])
    assert.equal(plain, 'note\n简单\n')
  })

  // ------------------------------------------ Always-run facade checks (no device)
  /** A fake adb whose every command fails, like an unplugged device. */
  const deadAdb = {
    available: () => true,
    devices: async () => ({ ok: true, rows: [] }),
    shell: async () => {
      throw new Error('设备断开了')
    },
    run: async () => ({ ok: false, stdout: '', stderr: 'pull failed' }),
  }
  const deadTasks = createTasks({ logger })
  const deadPerf = createPerf({
    adb: deadAdb,
    settings: { get: () => ({ defaults: { serial: 'fake-serial' }, screenshots: { dir: '' } }) },
    tasks: deadTasks,
    logger,
  })

  await test('a snapshot from a dead device reports the device error', async () => {
    const value = await deadPerf.snapshot({ package: 'com.example.demo' })
    assert.equal(value.ok, false)
    assert.match(value.message, /读不到设备数据/)
    assert.ok(value.notes.length >= 5, `expected notes, got ${JSON.stringify(value.notes)}`)
    assert.ok(value.notes.some(note => note.includes('温度状态')))
  })

  await test('one failed probe becomes a note, not a failed snapshot', async () => {
    const partialPerf = createPerf({
      adb: stubAdb({ fail: ['dumpsys thermalservice'] }),
      settings: stubSettings,
      tasks: createTasks({ logger }),
      logger,
    })
    const value = await partialPerf.snapshot({ package: 'com.example.demo' })
    assert.equal(value.ok, true, value.message)
    assert.equal(value.pid, 4242)
    assert.equal(value.app.pssKb, 50000)
    assert.equal(value.app.javaHeapKb, 12000)
    assert.equal(value.gfx.totalFrames, 301)
    assert.equal(value.gfx.jankPercent, 1.99)
    assert.equal(value.fps.frameCount, 3)
    assert.deepEqual(value.system.loadAvg, [1.22, 1.13, 1.1])
    assert.equal(value.system.totalMemKb, 5052968)
    assert.equal(value.system.dataFreeKb, 118786056)
    assert.equal(value.battery.charging, true)
    assert.equal(value.thermalAvailable, false)
    assert.ok(value.notes.some(note => note.includes('温度状态')), JSON.stringify(value.notes))
  })

  await test('the maxSamples cap stops a session and keeps its samples reportable', async () => {
    // A clock that jumps past the sampling interval makes the loop reach the cap
    // without waiting in real time; the samples themselves still come from the
    // real parsers over the stub device output.
    let fakeNow = 1_700_000_000_000
    const cappedTasks = createTasks({ logger })
    const cappedPerf = createPerf({
      adb: stubAdb(),
      settings: stubSettings,
      tasks: cappedTasks,
      logger,
      now: () => (fakeNow += 600),
      saveDir: path.join(scratch, 'capped'),
    })
    const started = await cappedPerf.startMonitor({ serial: 'stub-serial', package: 'com.example.demo', intervalMs: 500, maxSamples: 10 })
    assert.equal(started.ok, true, started.message)
    await cappedTasks.wait(started.taskId, { timeoutMs: 10_000 })
    const stopped = await cappedPerf.stopMonitor({ sessionId: started.sessionId })
    assert.equal(stopped.ok, true, stopped.message)
    assert.equal(stopped.sampleCount, 10)
    assert.equal(stopped.stopReason, 'max-samples')
    assert.equal(stopped.summary.count, 10)
    assert.equal(stopped.summary.pss.avg, 50000)
    const report = await cappedPerf.report({ sessionId: started.sessionId })
    assert.equal(report.ok, true, report.message)
    assert.equal(report.samples.length, 10)
    const rows = (await readFile(report.csvPath, 'utf8')).split('\n').filter(line => line !== '')
    assert.equal(rows.length, 11)
    cappedPerf.dispose()
  })

  await test('unknown session ids are reported, not thrown', async () => {
    for (const call of [
      deadPerf.status({ sessionId: 'nope' }),
      deadPerf.report({ sessionId: 'nope' }),
      deadPerf.stopMonitor({ sessionId: 'nope' }),
      deadPerf.compare({ baseId: 'nope', targetId: 'nope' }),
      deadPerf.compare({ baseId: 'nope' }),
    ]) {
      const value = await call
      assert.equal(value.ok, false)
      assert.ok(typeof value.message === 'string' && value.message.length > 0)
    }
  })

  await test('unsafe package names are refused before any shell call', async () => {
    const snapshot = await deadPerf.snapshot({ serial: 'fake-serial', package: 'com.x; rm -rf /data' })
    assert.equal(snapshot.ok, false)
    assert.match(snapshot.message, /不合法/)
    const monitor = await deadPerf.startMonitor({ serial: 'fake-serial', package: 'com.x && ls' })
    assert.equal(monitor.ok, false)
    assert.match(monitor.message, /不合法/)
    const trace = await deadPerf.trace({ serial: 'fake-serial', package: 'com.x | sh' })
    assert.equal(trace.ok, false)
    assert.match(trace.message, /不合法/)
  })

  await test('trace reports a device without perfetto', async () => {
    const value = await deadPerf.trace({ serial: 'fake-serial', seconds: 5 })
    assert.equal(value.ok, false)
    assert.match(value.message, /perfetto/)
  })

  await test('a session that reads nothing still reports a header-only CSV', async () => {
    const started = await deadPerf.startMonitor({ serial: 'fake-serial', package: 'com.example.demo', intervalMs: 400, durationMs: 1_500 })
    assert.equal(started.ok, true, started.message)
    await deadTasks.wait(started.taskId, { timeoutMs: 10_000 })
    const stopped = await deadPerf.stopMonitor({ sessionId: started.sessionId })
    assert.equal(stopped.ok, true, stopped.message)
    assert.equal(stopped.sampleCount, 0)
    assert.equal(stopped.status, 'failed')
    const report = await deadPerf.report({ sessionId: started.sessionId, saveDir: path.join(scratch, 'empty-report') })
    assert.equal(report.ok, true, report.message)
    assert.equal(report.summary.count, 0)
    assert.equal(report.summary.cpu.avg, 0)
    assert.equal(report.samples.length, 0)
    const csv = await readFile(report.csvPath, 'utf8')
    assert.equal(csv, `${CSV_COLUMNS.join(',')}\n`)
    deadPerf.dispose()
  })

  // -------------------------------------------------------- 4-8. real device
  if (serial === '') {
    skip('snapshot on a real device', 'adb devices 里没有 state=device 的设备')
    skip('monitoring session, report and CSV on a real device', '没有运行中的设备')
    skip('a one-sample session still produces a report', '没有运行中的设备')
    skip('compare between two real sessions', '没有运行中的设备')
    skip('trace', '没有运行中的设备')
    skip('monitoring session cap', '没有运行中的设备')
  } else {
    console.log(`     device: ${serial}`)

    await test('snapshot covers app, gfx, system and thermal on a real device', async () => {
      const started = Date.now()
      const value = await perf.snapshot({ serial, package: 'com.android.settings' })
      const elapsed = Date.now() - started
      assert.equal(value.ok, true, value.message)
      assert.equal(value.package, 'com.android.settings')
      assert.ok(value.pid > 0, `expected a pid, got ${value.pid}`)
      assert.ok(value.gfx.totalFrames > 0, `expected frames, got ${value.gfx.totalFrames}`)
      assert.ok(value.app.pssKb > 0, `expected PSS, got ${value.app.pssKb}`)
      assert.ok(value.app.rssKb >= value.app.pssKb)
      assert.ok(value.app.javaHeapKb > 0)
      assert.equal(value.system.loadAvg.length, 3)
      assert.ok(value.system.totalMemKb > 0)
      assert.ok(value.system.freeMemKb > 0)
      assert.ok(value.system.dataFreeKb > 0)
      assert.ok(value.system.cpu.length > 0)
      assert.ok(value.battery.level >= 0 && value.battery.level <= 100)
      assert.equal(typeof value.thermal.statusLabel, 'string')
      assert.ok(elapsed < 8_000, `snapshot took ${elapsed}ms`)
      for (const note of value.notes) assert.equal(typeof note, 'string')
      console.log(`     snapshot ${elapsed}ms: ${value.gfx.totalFrames} frames, ${value.gfx.jankPercent}% jank, p90 ${value.gfx.p90}ms, PSS ${value.app.pssKb}KB, FPS ${value.fps.recentFps} (${value.fps.frameCount} frames / ${Math.round(value.fps.spanMs)}ms), PID ${value.pid}`)
      console.log(`     system: load ${value.system.loadAvg.join(' / ')}, free ${value.system.freeMemKb}KB / ${value.system.totalMemKb}KB, /data free ${value.system.dataFreeKb}KB, thermal ${value.thermal.statusLabel}, battery ${value.battery.level}% ${value.battery.temperatureC}℃, ${value.notes.length} notes`)
    })

    await test('snapshot works without a package (system metrics only)', async () => {
      const value = await perf.snapshot({ serial, package: '' })
      assert.equal(value.ok, true, value.message)
      assert.equal(value.package, '')
      assert.equal(value.pid, 0)
      assert.equal(value.app.pssKb, 0)
      assert.equal(value.gfx.totalFrames, 0)
      assert.equal(value.system.loadAvg.length, 3)
      assert.ok(value.system.totalMemKb > 0)
      assert.ok(value.notes.some(note => note.includes('没有指定包名')))
    })

    await test('snapshot records a stopped package instead of failing', async () => {
      const value = await perf.snapshot({ serial, package: 'com.forge.definitely.not.installed' })
      assert.equal(value.ok, true, value.message)
      assert.equal(value.pid, 0)
      assert.equal(value.app.pssKb, 0)
      assert.ok(value.notes.some(note => note.includes('没有在运行')))
    })

    let monitored = ''
    await test('a 3 s monitoring session samples, stops and reports a CSV', async () => {
      const started = await perf.startMonitor({
        serial,
        package: 'com.android.settings',
        intervalMs: 800,
        durationMs: 3_000,
      })
      assert.equal(started.ok, true, started.message)
      assert.ok(started.sessionId !== '')
      assert.ok(started.taskId !== '')
      assert.equal(started.intervalMs, 800)
      const done = await tasks.wait(started.taskId, { timeoutMs: 25_000 })
      assert.equal(done?.status, 'succeeded', `task ended as ${done?.status}: ${done?.error ?? ''}`)
      const stopped = await perf.stopMonitor({ sessionId: started.sessionId })
      assert.equal(stopped.ok, true, stopped.message)
      assert.equal(stopped.status, 'stopped')
      assert.ok(stopped.sampleCount >= 2, `expected at least 2 samples, got ${stopped.sampleCount}`)
      monitored = started.sessionId

      const status = await perf.status({ sessionId: started.sessionId })
      assert.equal(status.ok, true)
      assert.equal(status.status, 'stopped')
      assert.equal(status.summary.count, stopped.sampleCount)
      assert.ok(status.lastSample !== undefined)

      const report = await perf.report({ sessionId: started.sessionId, saveDir: path.join(scratch, 'reports') })
      assert.equal(report.ok, true, report.message)
      assert.equal(report.summary.count, stopped.sampleCount)
      assert.ok(report.samples.length <= 300)
      assert.ok(report.csvPath.endsWith('.csv'))
      const info = await stat(report.csvPath)
      assert.equal(info.size, report.csvBytes)
      const csv = await readFile(report.csvPath, 'utf8')
      const rows = csv.split('\n').filter(line => line !== '')
      assert.equal(rows.length, stopped.sampleCount + 1, `CSV rows ${rows.length} != samples ${stopped.sampleCount} + 1`)
      assert.equal(rows[0], CSV_COLUMNS.join(','))

      const listed = await perf.sessions()
      const entry = listed.find(session => session.id === started.sessionId)
      assert.ok(entry !== undefined, 'sessions() must list the session')
      assert.equal(entry.sampleCount, stopped.sampleCount)
      assert.equal(entry.samples, undefined, 'sessions() must not return the samples')

      const internal = perf.__sessions().find(session => session.id === started.sessionId)
      assert.equal(internal.samples.length, stopped.sampleCount)
      for (const sample of internal.samples) {
        for (const [key, value] of Object.entries(sample)) {
          assert.equal(typeof value, 'number', `sample field ${key} must be a number`)
        }
        assert.ok(Buffer.byteLength(JSON.stringify(sample)) < 1024, 'a sample must stay small')
      }
      const summary = stopped.summary
      console.log(`     monitor 3s @800ms: ${stopped.sampleCount} samples / ${summary.durationSec}s, CPU avg ${summary.cpu.avg}% p95 ${summary.cpu.p95}% max ${summary.cpu.max}%, PSS avg ${summary.pss.avg}KB, FPS avg ${summary.fps.avg} min ${summary.fps.min}, jank avg ${summary.jank.avg}% max ${summary.jank.max}%, CSV ${report.csvBytes} bytes`)
    })

    await test('a one-sample session still produces a report', async () => {
      const started = await perf.startMonitor({ serial, package: 'com.android.settings', intervalMs: 10_000, maxSamples: 10 })
      assert.equal(started.ok, true, started.message)
      await new Promise(resolve => setTimeout(resolve, 1_500))
      const stopped = await perf.stopMonitor({ sessionId: started.sessionId })
      assert.equal(stopped.ok, true, stopped.message)
      assert.equal(stopped.sampleCount, 1, `expected exactly one sample, got ${stopped.sampleCount}`)
      assert.equal(stopped.stopReason, 'cancelled')
      const report = await perf.report({ sessionId: started.sessionId, saveDir: path.join(scratch, 'one-report') })
      assert.equal(report.ok, true, report.message)
      assert.equal(report.summary.count, 1)
      assert.equal(report.samples.length, 1)
      const rows = (await readFile(report.csvPath, 'utf8')).split('\n').filter(line => line !== '')
      assert.equal(rows.length, 2)
    })

    await test('compare reports the delta between two real sessions', async () => {
      const second = await perf.startMonitor({
        serial,
        package: 'com.android.settings',
        intervalMs: 500,
        durationMs: 1_200,
      })
      assert.equal(second.ok, true, second.message)
      await tasks.wait(second.taskId, { timeoutMs: 20_000 })
      await perf.stopMonitor({ sessionId: second.sessionId })
      const value = await perf.compare({ baseId: monitored, targetId: second.sessionId })
      assert.equal(value.ok, true, value.message)
      assert.equal(value.base.sessionId, monitored)
      assert.equal(value.target.sessionId, second.sessionId)
      assert.equal(typeof value.base.cpu.avg, 'number')
      assert.equal(value.delta.cpuAvg, Math.round((value.target.cpu.avg - value.base.cpu.avg) * 100) / 100)
      assert.equal(value.delta.pssAvg, Math.round(value.target.pss.avg - value.base.pss.avg))
      assert.ok(['better', 'worse', 'same', 'mixed'].includes(value.verdictKind))
      assert.ok(value.verdict.length > 0)
      console.log(`     compare: CPU ${value.base.cpu.avg}% → ${value.target.cpu.avg}% (Δ${value.delta.cpuAvg}), PSS ${value.base.pss.avg} → ${value.target.pss.avg}KB (Δ${value.delta.pssAvg}), verdict ${value.verdictKind}: ${value.verdict}`)
    })

    await test('at most three monitoring sessions run at once', async () => {
      const opened = []
      for (let index = 0; index < 4; index += 1) {
        opened.push(await perf.startMonitor({ serial, package: 'com.android.settings', intervalMs: 700 }))
      }
      assert.equal(opened[0].ok, true, opened[0].message)
      assert.equal(opened[1].ok, true, opened[1].message)
      assert.equal(opened[2].ok, true, opened[2].message)
      assert.equal(opened[3].ok, false)
      assert.match(opened[3].message, /最多 3 个/)

      const stopped = await perf.stopMonitor({ sessionId: opened[0].sessionId })
      assert.equal(stopped.ok, true, stopped.message)
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.stopReason, 'cancelled')

      const again = await perf.startMonitor({ serial, package: 'com.android.settings', intervalMs: 700 })
      assert.equal(again.ok, true, `a freed slot must be reusable: ${again.message}`)
      for (const session of [opened[1], opened[2], again]) {
        await perf.stopMonitor({ sessionId: session.sessionId })
      }
      const running = (await perf.sessions()).filter(session => session.status === 'running')
      assert.equal(running.length, 0)
    })

    if (process.env.FORGE_PERF_TRACE === '1') {
      await test('trace captures a real perfetto file', async () => {
        const started = Date.now()
        const value = await perf.trace({
          serial,
          package: 'com.android.settings',
          seconds: 3,
          outDir: path.join(scratch, 'traces'),
        })
        assert.equal(value.ok, true, value.message)
        assert.equal(value.seconds, 3)
        assert.ok(value.bytes > 10_000, `trace too small: ${value.bytes} bytes`)
        const info = await stat(value.path)
        assert.equal(info.size, value.bytes)
        assert.match(value.message, /ui\.perfetto\.dev/)
        console.log(`     trace: ${value.bytes} bytes in ${Date.now() - started}ms -> ${value.path}`)
      })
    } else {
      skip('trace captures a real perfetto file', '设置 FORGE_PERF_TRACE=1 才跑')
    }
  }
} finally {
  perf.dispose()
  try {
    tasks.dispose()
  } catch {
    /* ignore */
  }
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
if (failed > 0) {
  for (const failure of failures) {
    console.log(`\n--- ${failure.name} ---\n${failure.error?.stack ?? failure.error}`)
  }
  process.exitCode = 1
}


