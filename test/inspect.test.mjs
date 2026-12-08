/**
 * Tests for lib/inspect.js.
 *
 * Plain `assert`, no framework: one PASS/FAIL line per case, `ALL PASS` at the
 * end, exit code 1 on any failure. Run with
 *   node test/inspect.test.mjs
 *
 * The pure cases are exhaustive (they are the only way to exercise the XML
 * fallback on this machine: `uiautomator dump` is SIGKILLed here, see below).
 * The device cases run against whatever adb reports as online and skip with a
 * printed SKIP when nothing is connected.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import {
  MAX_RESOLVE_LABELS,
  MAX_TEXT_LINES,
  annotatedNameOf,
  boundsSize,
  buildInputArgs,
  buildSelector,
  collectUiRows,
  createInspector,
  decodeCliText,
  describeUiNode,
  describeUiWindow,
  flattenUiNodes,
  isUsablePng,
  normalizeFilename,
  normalizeLabels,
  normalizeLayoutJson,
  parseAnnotationPayload,
  parseBoundsText,
  parsePointText,
  parseResolveOutput,
  parseUiXml,
  parseWrittenPath,
  pngEndOffset,
  renderUiText,
  sanitizeSerialName,
  shortClassName,
  shortResourceId,
  splitAnnotatedPng,
  substituteLabels,
  timestampName,
} from '../packages/core/lib/inspect.js'
import { isCompletePng, pngSize, sleep } from '../packages/core/lib/util.js'
import { createSettings } from '../packages/core/lib/settings.js'
import { createEnvironment } from '../packages/core/lib/env.js'
import { createAdb } from '../packages/core/lib/adb.js'

/* ------------------------------------------------------------------ harness */

let passed = 0
let skipped = 0
const failures = []

/** Thrown by a case that cannot run here; reported as SKIP, not as a failure. */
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

/* ----------------------------------------------------------------- fixtures */

const SMALL_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="登录 &amp; 注册" resource-id="com.example.app:id/login" class="android.widget.Button" package="com.example.app" content-desc="登录按钮" clickable="true" enabled="true" focusable="true" long-clickable="true" scrollable="false" checked="false" selected="false" bounds="[100,1000][500,1100]" />
    <node index="1" text="" resource-id="com.example.app:id/spacer" class="android.view.View" package="com.example.app" bounds="[0,0][0,0]" />
    <node index="2" text="" resource-id="com.example.app:id/panel" class="android.widget.LinearLayout" package="com.example.app" bounds="[0,200][1080,900]">
      <node index="0" text="中文 &lt;测试&gt; &#x4e2d;&#25991;" resource-id="" class="android.widget.TextView" content-desc="" bounds="[10,210][500,300]" scrollable="true" checked="true" />
    </node>
  </node>
</hierarchy>`

/** A CLI-shaped layout: windows array, `content`/`children`, interactions, hidden nodes. */
function cliLayoutFixture() {
  return [
    {
      'window-title': '',
      type: 'SYSTEM',
      layer: 1,
      bounds: '[0,0][1079,62]',
      content: [
        {
          class: 'android.widget.TextView',
          'resource-id': 'com.android.systemui:id/clock',
          text: '14:12',
          'content-desc': '14:12',
          bounds: '[11,10][116,53]',
          center: '[63,31]',
        },
        {
          class: 'android.widget.FrameLayout',
          'resource-id': 'com.android.systemui:id/notification_icon_area',
          'off-screen': true,
          hidden: true,
        },
      ],
    },
    {
      'window-title': '测试应用',
      type: 'APPLICATION',
      active: true,
      focused: true,
      layer: 0,
      bounds: '[0,0][1079,2399]',
      content: [
        {
          class: 'android.widget.FrameLayout',
          bounds: '[0,0][1080,2400]',
          center: '[540,1200]',
          children: [
            {
              class: 'android.widget.Button',
              'resource-id': 'com.example.quickbuild:id/go',
              text: '开始',
              'content-desc': '开始按钮',
              interactions: ['CLICKABLE', 'FOCUSABLE'],
              bounds: '[100,900][500,1000]',
              center: '[300,950]',
            },
            {
              class: 'android.view.View',
              interactions: ['SCROLLABLE'],
              bounds: '[0,200][1080,880]',
              center: '[540,540]',
              children: [
                {
                  class: 'android.widget.TextView',
                  text: '滚动内容',
                  bounds: '[20,210][400,260]',
                  center: '[210,235]',
                },
              ],
            },
            {
              class: 'android.widget.CheckBox',
              text: '',
              interactions: ['CLICKABLE', 'CHECKED'],
              bounds: '[600,900][640,940]',
              center: '[620,920]',
            },
          ],
        },
      ],
    },
  ]
}

/** `count` flat nodes, each worth one outline line. */
function manyNodes(count) {
  const content = []
  for (let index = 0; index < count; index += 1) {
    content.push({
      class: 'android.widget.Button',
      text: `按钮 ${index + 1}`,
      'resource-id': `com.example.app:id/btn_${index + 1}`,
      interactions: ['CLICKABLE'],
      bounds: '[0,0][100,50]',
      center: '[50,25]',
    })
  }
  return [{ 'window-title': '大量节点', type: 'APPLICATION', bounds: '[0,0][1079,2399]', content }]
}

/**
 * A structurally valid PNG (signature + IHDR + IDAT + IEND), optionally with
 * bytes appended after IEND exactly like `android screen capture --annotate`
 * does. CRCs are zero because nothing here validates them.
 * @param {number} width
 * @param {number} height
 * @param {string} [appended]
 */
function fakePng(width = 1080, height = 2400, appended = '') {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, data, Buffer.alloc(4)])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', Buffer.from('not-really-deflate')),
    chunk('IEND', Buffer.alloc(0)),
    Buffer.from(appended, 'utf8'),
  ])
}

/** The real payload `android screen capture --annotate` appends (verified live). */
const ANNOTATION_PAYLOAD = '[{"label":0,"bounds":{"minX":2210,"minY":11,"maxX":2326,"maxY":47,"ll":{"x":2210,"y":11},"ur":{"x":2326,"y":47},"width":116,"height":36,"center":{"x":2268,"y":29}}},'
  + '{"label":1,"bounds":{"minX":24,"minY":16,"maxX":116,"maxY":44,"ll":{"x":24,"y":16},"ur":{"x":116,"y":44},"width":92,"height":28,"center":{"x":70,"y":30}}}]'

/* -------------------------------------------------------------- pure cases */

await check('parseBoundsText reads [x1,y1][x2,y2], spaced and flat forms', () => {
  assert.deepEqual(parseBoundsText('[1,2][30,40]'), { x1: 1, y1: 2, x2: 30, y2: 40 })
  assert.deepEqual(parseBoundsText(' [ 1 , 2 ] [ 30 , 40 ] '), { x1: 1, y1: 2, x2: 30, y2: 40 })
  assert.deepEqual(parseBoundsText('1,2,30,40'), { x1: 1, y1: 2, x2: 30, y2: 40 })
})

await check('parseBoundsText degrades to a zero rectangle on garbage', () => {
  assert.deepEqual(parseBoundsText('nonsense'), { x1: 0, y1: 0, x2: 0, y2: 0 })
  assert.deepEqual(parseBoundsText(''), { x1: 0, y1: 0, x2: 0, y2: 0 })
  assert.deepEqual(parseBoundsText(undefined), { x1: 0, y1: 0, x2: 0, y2: 0 })
  assert.deepEqual(parseBoundsText('[1,2][3]'), { x1: 0, y1: 0, x2: 0, y2: 0 })
})

await check('parsePointText reads [x,y] and rejects the rest', () => {
  assert.deepEqual(parsePointText('[63,31]'), { x: 63, y: 31 })
  assert.deepEqual(parsePointText('63,31'), { x: 63, y: 31 })
  assert.equal(parsePointText('nope'), undefined)
  assert.equal(parsePointText(''), undefined)
})

await check('boundsSize treats an edge-on rectangle as zero area', () => {
  assert.deepEqual(boundsSize({ x1: 0, y1: 0, x2: 10, y2: 10 }), { width: 10, height: 10 })
  assert.deepEqual(boundsSize({ x1: 5, y1: 5, x2: 5, y2: 5 }), { width: 0, height: 0 })
  assert.deepEqual(boundsSize(undefined), { width: 0, height: 0 })
})

await check('shortClassName and shortResourceId trim their inputs', () => {
  assert.equal(shortClassName('android.widget.TextView'), 'TextView')
  assert.equal(shortClassName(''), 'Node')
  assert.equal(shortClassName(undefined), 'Node')
  assert.equal(shortResourceId('com.android.systemui:id/clock'), 'clock')
  assert.equal(shortResourceId('plain'), 'plain')
  assert.equal(shortResourceId(''), '')
})

await check('sanitizeSerialName keeps a usable file name', () => {
  assert.equal(sanitizeSerialName('emulator-5554'), 'emulator-5554')
  assert.equal(sanitizeSerialName('127.0.0.1:16384'), '127.0.0.1-16384')
  assert.equal(sanitizeSerialName('a b\\c/d'), 'a-b-c-d')
  assert.equal(sanitizeSerialName(''), 'device')
  assert.equal(sanitizeSerialName('...'), '...')
  assert.ok(sanitizeSerialName('x'.repeat(200)).length <= 60)
})

await check('timestampName is sortable and unique per millisecond', () => {
  const early = timestampName(new Date(2026, 11, 7, 14, 15, 0, 7))
  const late = timestampName(new Date(2026, 11, 7, 14, 15, 0, 8))
  assert.equal(early, '20261207-141500-007')
  assert.ok(early < late)
})

await check('normalizeFilename keeps the name inside the save directory', () => {
  assert.equal(normalizeFilename('shot', 'emulator-5554'), 'shot.png')
  assert.equal(normalizeFilename('shot.PNG', 'x'), 'shot.PNG')
  // A directory component is dropped, never joined: the name stays in saveDir.
  assert.equal(normalizeFilename('..\\..\\etc\\passwd', 'x'), 'passwd.png')
  // Characters Windows forbids become '-'; a drive prefix is just a directory.
  assert.equal(normalizeFilename('a|b*c', 'x'), 'a-b-c.png')
  assert.equal(normalizeFilename('C:\\tmp\\shot.png', 'x'), 'shot.png')
  assert.ok(normalizeFilename('y'.repeat(400), 'x').endsWith('.png'))
  assert.ok(normalizeFilename('y'.repeat(400), 'x').length <= 120)
  assert.ok(normalizeFilename('', 'emulator-5554').endsWith('-emulator-5554.png'))
})

await check('decodeCliText reads GBK bytes and leaves UTF-8 alone', () => {
  // GBK for 信号满格, produced by `android layout` on this machine's console.
  const gbk = Buffer.from('d0c5bac5c2fab8f1', 'hex')
  assert.equal(decodeCliText(gbk), '信号满格')
  assert.equal(decodeCliText(Buffer.from('plain ascii', 'utf8')), 'plain ascii')
  assert.equal(decodeCliText(Buffer.from('中文 UTF-8', 'utf8')), '中文 UTF-8')
  assert.equal(decodeCliText(Buffer.alloc(0)), '')
})

await check('parseWrittenPath reads the CLI announcement lines', () => {
  assert.equal(
    parseWrittenPath('Screenshot written to D:\\tmp\\a.png\r\n'),
    'D:\\tmp\\a.png',
  )
  assert.equal(parseWrittenPath('Layout written to C:\\x y\\l.json'), 'C:\\x y\\l.json')
  assert.equal(parseWrittenPath('nothing here'), '')
})

await check('parseUiXml maps the hierarchy into the shared node shape', () => {
  const parsed = parseUiXml(SMALL_XML)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.malformed, false)
  assert.equal(parsed.nodeCount, 5)
  assert.equal(parsed.truncated, false)
  const window = parsed.windows[0]
  assert.equal(window.type, 'APPLICATION')
  // uiautomator bounds are exclusive, so the screen is exactly [0,0][1080,2400].
  assert.deepEqual(parsed.screen, { width: 1080, height: 2400 })
  const frame = window.children[0]
  assert.equal(frame.class, 'android.widget.FrameLayout')
  assert.equal(frame.children.length, 3)
  const button = frame.children[0]
  assert.equal(button.text, '登录 & 注册')
  assert.equal(button.desc, '登录按钮')
  assert.equal(button.id, 'com.example.app:id/login')
  assert.equal(button.clickable, true)
  assert.equal(button.longClickable, true)
  assert.equal(button.focusable, true)
  assert.equal(button.enabled, true)
  assert.equal(button.checked, false)
  assert.equal(button.package, 'com.example.app')
  assert.deepEqual(button.bounds, { x1: 100, y1: 1000, x2: 500, y2: 1100 })
  assert.deepEqual(button.center, { x: 300, y: 1050 })
  const inner = frame.children[2].children[0]
  assert.equal(inner.text, '中文 <测试> 中文')
  assert.equal(inner.scrollable, true)
  assert.equal(inner.checked, true)
  assert.deepEqual(inner.bounds, { x1: 10, y1: 210, x2: 500, y2: 300 })
})

await check('parseUiXml survives truncated and malformed dumps', () => {
  const truncated = parseUiXml(`<hierarchy rotation="0"><node index="0" text="a" class="android.widget.TextView" bounds="[0,0][10,10]"><node index="1" text="b" bounds="[0,0][10,10]">`)
  assert.equal(truncated.ok, true)
  assert.equal(truncated.nodeCount, 2)
  assert.equal(truncated.windows[0].children[0].children.length, 1)

  const noClose = parseUiXml('<hierarchy><node class="a" bounds="[0,0][10,10]"')
  assert.equal(noClose.ok, false)
  assert.equal(noClose.malformed, true)
  assert.equal(noClose.nodeCount, 0)

  const garbage = parseUiXml('Killed')
  assert.equal(garbage.ok, false)
  assert.equal(garbage.windows.length, 0)

  const empty = parseUiXml('')
  assert.equal(empty.ok, false)
})

await check('parseUiXml decodes numeric entities and drops unusable code points', () => {
  const xml = '<hierarchy><node text="&#x4e2d;&#25991; &#x110000;" class="android.widget.TextView" bounds="[0,0][10,10]" /></hierarchy>'
  const parsed = parseUiXml(xml)
  assert.equal(parsed.windows[0].children[0].text, '中文 ')
})

await check('normalizeLayoutJson merges content and children, and reads interactions', () => {
  const parsed = normalizeLayoutJson(cliLayoutFixture())
  assert.equal(parsed.ok, true)
  // 2 system nodes + app FrameLayout + 3 of its children + 1 grandchild.
  assert.equal(parsed.nodeCount, 7)
  assert.equal(parsed.windows.length, 2)
  assert.deepEqual(parsed.screen, { width: 1080, height: 2400 })
  assert.equal(parsed.windows[0].type, 'SYSTEM')
  assert.equal(parsed.windows[1].title, '测试应用')
  assert.equal(parsed.windows[1].focused, true)
  const frame = parsed.windows[1].children[0]
  assert.equal(frame.children.length, 3)
  const button = frame.children[0]
  assert.equal(button.text, '开始')
  assert.equal(button.desc, '开始按钮')
  assert.equal(button.id, 'com.example.quickbuild:id/go')
  assert.equal(button.clickable, true)
  assert.equal(button.focusable, true)
  assert.equal(button.scrollable, false)
  assert.equal(button.package, 'com.example.quickbuild')
  assert.deepEqual(button.center, { x: 300, y: 950 })
  const scroller = frame.children[1]
  assert.equal(scroller.scrollable, true)
  assert.equal(scroller.children[0].text, '滚动内容')
  const checkbox = frame.children[2]
  assert.equal(checkbox.clickable, true)
  assert.equal(checkbox.checked, true)
})

await check('normalizeLayoutJson keeps hidden/off-screen nodes distinguishable', () => {
  const parsed = normalizeLayoutJson(cliLayoutFixture())
  const hidden = parsed.windows[0].children[1]
  assert.equal(hidden.hidden, true)
  assert.equal(hidden.offScreen, true)
  // No bounds at all: the node exists but has zero area.
  assert.deepEqual(hidden.bounds, { x1: 0, y1: 0, x2: 0, y2: 0 })
})

await check('normalizeLayoutJson accepts a bare window object and rejects junk', () => {
  const single = normalizeLayoutJson({ 'window-title': 'only', type: 'APPLICATION', bounds: '[0,0][100,200]', content: [{ class: 'android.widget.TextView', text: 'hi', bounds: '[0,0][10,10]' }] })
  assert.equal(single.ok, true)
  assert.equal(single.windows.length, 1)
  assert.equal(single.windows[0].title, 'only')
  assert.deepEqual(single.screen, { width: 101, height: 201 })
  assert.equal(normalizeLayoutJson(null).ok, false)
  assert.equal(normalizeLayoutJson('nope').ok, false)
  assert.equal(normalizeLayoutJson(42).ok, false)
  assert.equal(normalizeLayoutJson([]).ok, false)
})

await check('normalizeLayoutJson caps a 500-node tree at maxNodes', () => {
  const parsed = normalizeLayoutJson(manyNodes(500), { maxNodes: 50 })
  assert.equal(parsed.nodeCount, 50)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.windows[0].children.length, 50)
  const full = normalizeLayoutJson(manyNodes(500))
  assert.equal(full.nodeCount, 500)
  assert.equal(full.truncated, false)
})

await check('collectUiRows skips wrappers without indenting their children', () => {
  const parsed = parseUiXml(SMALL_XML)
  const rows = collectUiRows(parsed.windows[0].children)
  // FrameLayout (no label, no id) and the zero-area spacer are skipped.
  assert.deepEqual(rows.map(row => row.node.class), [
    'android.widget.Button',
    'android.widget.LinearLayout',
    'android.widget.TextView',
  ])
  assert.deepEqual(rows.map(row => row.depth), [0, 0, 1])
})

await check('collectUiRows honours clickableOnly and includeOffscreen', () => {
  const parsed = parseUiXml(SMALL_XML)
  const clickable = collectUiRows(parsed.windows[0].children, { clickableOnly: true })
  assert.deepEqual(clickable.map(row => row.node.class), ['android.widget.Button', 'android.widget.TextView'])
  const withOffscreen = collectUiRows(parsed.windows[0].children, { includeOffscreen: true })
  assert.deepEqual(withOffscreen.map(row => row.node.id), [
    'com.example.app:id/login',
    'com.example.app:id/spacer',
    'com.example.app:id/panel',
    '', // the TextView inside the panel carries a label but no id
  ])
})

await check('describeUiNode renders class, labels, id, centre and flags', () => {
  const parsed = parseUiXml(SMALL_XML)
  const button = parsed.windows[0].children[0].children[0]
  assert.equal(
    describeUiNode(button, 0),
    'Button "登录 & 注册" desc="登录按钮" #login [300,1050] (clickable,long-clickable)',
  )
  const inner = parsed.windows[0].children[0].children[2].children[0]
  assert.equal(describeUiNode(inner, 1), '  TextView "中文 <测试> 中文" [255,255] (scrollable,checked)')
})

await check('describeUiNode clips a very long label and forbids huge indents', () => {
  const node = {
    class: 'android.widget.TextView',
    text: 'x'.repeat(400),
    desc: '',
    id: '',
    bounds: { x1: 0, y1: 0, x2: 10, y2: 10 },
    center: { x: 5, y: 5 },
    clickable: false,
    longClickable: false,
    scrollable: false,
    editable: false,
    checked: false,
    selected: false,
    enabled: true,
    hidden: false,
    offScreen: false,
  }
  const line = describeUiNode(node, 99)
  assert.match(line, /…"/)
  assert.ok(line.length < 200, `line length ${line.length}`)
  // Indentation is capped, so a 99-deep node cannot own the output.
  assert.ok(!/^ {81}/.test(line))
  assert.ok(!line.startsWith('  '.repeat(41)))
})

await check('describeUiWindow names the app and its size', () => {
  const parsed = normalizeLayoutJson(cliLayoutFixture())
  assert.equal(describeUiWindow(parsed.windows[1]), '[APPLICATION] "测试应用" 1080x2400 focused')
  assert.equal(describeUiWindow(parsed.windows[0]), '[SYSTEM] 1080x63')
})

await check('renderUiText produces the indented outline with a window header', () => {
  const parsed = normalizeLayoutJson(cliLayoutFixture())
  const rendered = renderUiText(parsed.windows)
  const lines = rendered.text.split('\n')
  assert.equal(lines[0], '[SYSTEM] 1080x63')
  assert.equal(lines[1], 'TextView "14:12" #clock [63,31]')
  assert.ok(lines.includes('[APPLICATION] "测试应用" 1080x2400 focused'))
  assert.ok(lines.includes('Button "开始" desc="开始按钮" #go [300,950] (clickable)'))
  assert.ok(lines.includes('CheckBox [620,920] (clickable,checked)'))
  assert.ok(lines.includes('  TextView "滚动内容" [210,235]'))
  assert.equal(rendered.truncated, false)
  assert.equal(rendered.hidden, 0)
})

await check('renderUiText caps a 500-node tree at 400 lines plus a trailer', () => {
  const parsed = normalizeLayoutJson(manyNodes(500))
  const rendered = renderUiText(parsed.windows)
  const lines = rendered.text.split('\n')
  assert.equal(rendered.lineCount, MAX_TEXT_LINES)
  // The banner line is part of the budget, so 399 nodes print + 101 are hidden.
  assert.equal(lines.length, MAX_TEXT_LINES + 1)
  assert.equal(lines[lines.length - 1], '…（还有 101 个节点未显示）')
  assert.equal(rendered.kept, 500)
  assert.equal(rendered.truncated, true)
  assert.equal(lines[0], '[APPLICATION] "大量节点" 1080x2400')
  assert.ok(lines[1].startsWith('Button "按钮 1" #btn_1 [50,25] (clickable)'))
})

await check('renderUiText returns an empty outline for an empty window', () => {
  const rendered = renderUiText([{ title: '', type: 'APPLICATION', bounds: { x1: 0, y1: 0, x2: 0, y2: 0 }, children: [] }])
  assert.equal(rendered.text, '')
  assert.equal(rendered.kept, 0)
  assert.equal(rendered.truncated, false)
})

await check('flattenUiNodes emits a flat list without duplicated subtrees', () => {
  const parsed = normalizeLayoutJson(cliLayoutFixture())
  const nodes = flattenUiNodes(parsed.windows)
  assert.equal(nodes.length, 7)
  assert.equal(nodes.some(node => Object.hasOwn(node, 'children')), false)
  assert.deepEqual(nodes.map(node => node.depth), [0, 0, 0, 1, 1, 2, 1])
  assert.equal(nodes[0].windowType, 'SYSTEM')
  assert.equal(nodes[0].window, '')
  assert.equal(nodes[2].windowType, 'APPLICATION')
  assert.equal(nodes[2].window, '测试应用')
  assert.equal(nodes[5].text, '滚动内容')
  // Round-tripping through JSON stays bounded (a subtree per node would blow up).
  assert.ok(JSON.stringify(nodes).length < 20_000)
})

await check('parseResolveOutput maps labels in order and stops at gaps', () => {
  // Real reply for labels 0..3 where #3 is not in the capture.
  const live = parseResolveOutput('2268 29 70 30 20 146 #3', [0, 1, 2, 3])
  assert.deepEqual(live, [
    { index: 0, label: '#0', center: { x: 2268, y: 29 } },
    { index: 1, label: '#1', center: { x: 70, y: 30 } },
    { index: 2, label: '#2', center: { x: 20, y: 146 } },
  ])
  // A bare count means "labels 0..count-1".
  assert.deepEqual(parseResolveOutput('5 6 7 8', 2), [
    { index: 0, label: '#0', center: { x: 5, y: 6 } },
    { index: 1, label: '#1', center: { x: 7, y: 8 } },
  ])
  assert.deepEqual(parseResolveOutput('#0 #1', [0, 1]), [])
  assert.deepEqual(parseResolveOutput('', [0, 1]), [])
  assert.deepEqual(parseResolveOutput('5 6', []), [])
  // A truncated reply must not invent coordinates.
  assert.deepEqual(parseResolveOutput('5', [0]), [])
})

await check('parseAnnotationPayload reads the map the CLI appends after IEND', () => {
  const annotations = parseAnnotationPayload(ANNOTATION_PAYLOAD)
  assert.equal(annotations.length, 2)
  assert.deepEqual(annotations[0], {
    index: 0,
    label: '#0',
    center: { x: 2268, y: 29 },
    bounds: { x1: 2210, y1: 11, x2: 2326, y2: 47 },
  })
  assert.deepEqual(annotations[1].bounds, { x1: 24, y1: 16, x2: 116, y2: 44 })
  // Garbage, truncated JSON and non-arrays are ignored rather than fatal.
  assert.deepEqual(parseAnnotationPayload('No feature data found in x.png'), [])
  assert.deepEqual(parseAnnotationPayload('[{"label":0,'), [])
  assert.deepEqual(parseAnnotationPayload('{"label":0}'), [])
  assert.deepEqual(parseAnnotationPayload(''), [])
  // Missing bounds still yield a usable centre-only entry.
  assert.deepEqual(parseAnnotationPayload('[{"label":3,"bounds":{"center":{"x":7,"y":9}}}]'), [
    { index: 3, label: '#3', center: { x: 7, y: 9 }, bounds: { x1: 7, y1: 9, x2: 7, y2: 9 } },
  ])
})

await check('splitAnnotatedPng separates the image from the appended map', () => {
  const annotated = fakePng(1080, 2400, ANNOTATION_PAYLOAD)
  const split = splitAnnotatedPng(annotated)
  assert.equal(split.png.length, annotated.length - ANNOTATION_PAYLOAD.length)
  assert.equal(pngEndOffset(split.png), split.png.length)
  assert.equal(isUsablePng(split.png), true)
  // The buffer holds a complete PNG plus a trailing payload, so completeness is
  // judged by locating the IEND chunk rather than by the buffer's tail.
  assert.equal(isCompletePng(annotated), true)
  assert.equal(split.extra, ANNOTATION_PAYLOAD)
  assert.equal(split.annotations.length, 2)
  // A plain capture has nothing appended and passes through untouched.
  const plain = fakePng(1080, 2400)
  const untouched = splitAnnotatedPng(plain)
  assert.equal(untouched.png.length, plain.length)
  assert.deepEqual(untouched.annotations, [])
  assert.equal(untouched.extra, '')
  assert.equal(isUsablePng(plain), true)
  assert.deepEqual(splitAnnotatedPng(Buffer.from('not a png')), { png: Buffer.alloc(0), extra: '', annotations: [] })
})

await check('isUsablePng rejects a PNG cut in the middle of a chunk', () => {
  const whole = fakePng(1080, 2400)
  assert.equal(isUsablePng(whole.subarray(0, whole.length - 20)), false)
  assert.equal(isUsablePng(whole.subarray(0, 20)), false)
  assert.equal(pngEndOffset(Buffer.alloc(0)), -1)
  assert.equal(pngEndOffset(Buffer.from('hello')), -1)
})

await check('substituteLabels turns #N into the box centre', () => {
  const annotations = parseAnnotationPayload(ANNOTATION_PAYLOAD)
  assert.deepEqual(substituteLabels('tap #0', annotations), { text: 'tap 2268 29', missing: [] })
  assert.deepEqual(substituteLabels('#0 then #1', annotations), { text: '2268 29 then 70 30', missing: [] })
  assert.deepEqual(substituteLabels('#0 #7', annotations), { text: '2268 29 #7', missing: ['#7'] })
  assert.deepEqual(substituteLabels('nothing here', annotations), { text: 'nothing here', missing: [] })
})

await check('annotatedNameOf keeps the CLI file beside the clean one', () => {
  assert.equal(annotatedNameOf(path.join('a', 'shot.png')), path.join('a', 'shot.annotated.png'))
  assert.equal(annotatedNameOf(path.join('a', 'shot.PNG')), path.join('a', 'shot.annotated.png'))
})

await check('normalizeLabels accepts #N forms, dedupes and caps', () => {
  assert.deepEqual(normalizeLabels('#3'), { ok: true, labels: [3], invalid: '', truncated: false })
  assert.deepEqual(normalizeLabels(3), { ok: true, labels: [3], invalid: '', truncated: false })
  assert.deepEqual(normalizeLabels('3 7'), { ok: true, labels: [3, 7], invalid: '', truncated: false })
  assert.deepEqual(normalizeLabels(['#1', '#1', '#2']), { ok: true, labels: [1, 2], invalid: '', truncated: false })
  const capped = normalizeLabels([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(capped.ok, true)
  assert.equal(capped.labels.length, 8)
  assert.equal(capped.truncated, true)
  // Anything that is not a small integer is rejected, never sent to the CLI.
  assert.equal(normalizeLabels('abc').ok, false)
  assert.equal(normalizeLabels('abc').invalid, 'abc')
  assert.equal(normalizeLabels('').ok, false)
  assert.equal(normalizeLabels('#1000').ok, false)
  assert.equal(normalizeLabels('1.5').ok, false)
  assert.equal(normalizeLabels([]).ok, false)
})

await check('buildSelector composes the CLI key=value grammar', () => {
  assert.deepEqual(buildSelector({ text: '搜索', clz: 'EditText' }), { ok: true, selector: 'text=搜索,class=EditText', invalid: '' })
  assert.deepEqual(buildSelector({ txt: 'a', res: 'id/btn', content: '按钮' }), { ok: true, selector: 'text=a,id=id/btn,desc=按钮', invalid: '' })
  assert.deepEqual(buildSelector({ clz: 'EditText', clickable: true, scrollable: false }), {
    ok: true,
    selector: 'class=EditText,clickable=true,scrollable=false',
    invalid: '',
  })
  // Already-composed selectors pass through untouched.
  assert.deepEqual(buildSelector(' text=搜索 '), { ok: true, selector: 'text=搜索', invalid: '' })
  // An empty selector is refused: it would match the first thing on screen.
  assert.deepEqual(buildSelector(''), { ok: false, selector: '', invalid: '' })
  assert.deepEqual(buildSelector({}), { ok: false, selector: '', invalid: '' })
  assert.deepEqual(buildSelector(undefined), { ok: false, selector: '', invalid: '' })
  // A comma in a plain value would split the grammar; a /regex/ may contain one.
  const comma = buildSelector({ text: 'a,b' })
  assert.equal(comma.ok, false)
  assert.match(comma.invalid, /text/)
  assert.equal(buildSelector({ text: '/^a,b$/' }).ok, true)
  // Unknown keys are reported instead of silently dropped.
  assert.deepEqual(buildSelector({ sel: 'x' }), { ok: false, selector: '', invalid: 'sel' })
  assert.equal(buildSelector({ text: '   ' }).ok, false)
})

await check('buildInputArgs matches the documented CLI shape', () => {
  assert.deepEqual(
    buildInputArgs({ serial: 'emulator-5554', text: '测试中文', selector: 'text=搜索', sdkDir: 'E:\\AndroidSDK' }),
    ['--sdk', 'E:\\AndroidSDK', 'input', 'text', '--device=emulator-5554', '--match=first', '测试中文', 'text=搜索'],
  )
  assert.deepEqual(
    buildInputArgs({ serial: 'x', text: 'hi', selector: 'id=a', submit: true, match: 'single', waitMs: 12_000 }),
    ['input', 'text', '--device=x', '--match=single', '--wait=5000', '--submit', 'hi', 'id=a'],
  )
  // No wait requested: the CLI keeps its own default.
  assert.deepEqual(
    buildInputArgs({ serial: 'x', text: 'hi', selector: 'id=a', waitMs: 0 }),
    ['input', 'text', '--device=x', '--match=first', 'hi', 'id=a'],
  )
  // The text is positional and may start with a dash.
  assert.deepEqual(
    buildInputArgs({ serial: 'x', text: '--weird', selector: 'id=a' }).slice(-2),
    ['--weird', 'id=a'],
  )
})

/* ------------------------------------------------------------ device cases */

const sandbox = mkdtempSync(path.join(tmpdir(), 'forge-inspect-test-'))
const logger = { debug: () => {}, warn: () => {} }

await check('createInspector wires settings, env and adb together', async () => {
  const settings = createSettings({ filePath: path.join(sandbox, 'settings.json'), logger })
  await settings.ready()
  const env = createEnvironment({ settings, logger })
  const report = await env.probe()
  const adb = createAdb({ adbPath: () => report.tools.adb, logger })
  const inspector = createInspector({ env, adb, settings, logger })
  assert.equal(typeof inspector.screenshot, 'function')
  assert.equal(typeof inspector.ui, 'function')
  assert.equal(typeof inspector.describeNode, 'function')
  assert.equal(typeof inspector.resolveTaps, 'function')
  // Save directory resolution: explicit wins, then settings, then DSH_HOME
  // (the HTTP routes have no session cwd, and recordings use the same folder).
  assert.equal(inspector.saveDir(sandbox), path.resolve(sandbox))
  const dshHome = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  assert.equal(inspector.saveDir(''), path.join(dshHome, 'android-forge', 'shots'))
  await settings.updateSection('screenshots', { dir: path.join(sandbox, 'shots') })
  assert.equal(inspector.saveDir(''), path.join(sandbox, 'shots'))
})

await check('ui() and screenshot() reject a missing serial with a Chinese hint', async () => {
  const settings = createSettings({ filePath: path.join(sandbox, 'settings2.json'), logger })
  await settings.ready()
  const inspector = createInspector({ env: { probe: async () => ({}) }, adb: {}, settings, logger })
  const noSerial = await inspector.ui({})
  assert.equal(noSerial.ok, false)
  assert.match(noSerial.message, /没有指定设备/)
  const noSerialShot = await inspector.screenshot({})
  assert.equal(noSerialShot.ok, false)
  assert.match(noSerialShot.message, /没有指定设备/)
})

await check('screenshot() leaves no file behind when the device is unknown', async () => {
  const settings = createSettings({ filePath: path.join(sandbox, 'settings3.json'), logger })
  await settings.ready()
  await settings.update({ toolchain: 'classic' })
  const env = createEnvironment({ settings, logger })
  const report = await env.probe()
  if (report.tools.adb === '') {
    raiseSkip('adb 不在本机')
  }
  const adb = createAdb({ adbPath: () => report.tools.adb, logger })
  const inspector = createInspector({ env, adb, settings, logger })
  const dir = path.join(sandbox, 'shots-bad')
  const result = await inspector.screenshot({ serial: 'forge-no-such-device', saveDir: dir, filename: 'bad.png' })
  assert.equal(result.ok, false)
  assert.match(result.message, /截图失败/)
  assert.equal(existsSync(path.join(dir, 'bad.png')), false)
})

await check('ui() reports both sources failing, with a next step', async () => {
  const settings = createSettings({ filePath: path.join(sandbox, 'settings4.json'), logger })
  await settings.ready()
  const env = createEnvironment({ settings, logger })
  const report = await env.probe()
  if (report.tools.adb === '') {
    raiseSkip('adb 不在本机')
  }
  const adb = createAdb({ adbPath: () => report.tools.adb, logger })
  const inspector = createInspector({ env, adb, settings, logger })
  const result = await inspector.ui({ serial: 'forge-no-such-device' })
  assert.equal(result.ok, false)
  assert.match(result.message, /cmdline-tools|android_screenshot|不用|没有/)
})

/* --- everything below needs a real online device -------------------------- */

const settings = createSettings({ filePath: path.join(sandbox, 'device-settings.json'), logger })
await settings.ready()
const env = createEnvironment({ settings, logger })
const report = await env.probe()
const adb = createAdb({ adbPath: () => report.tools.adb, logger })
const inspector = createInspector({ env, adb, settings, logger })

/** Whatever adb says is usable right now; other agents share this device. */
async function pickDevice() {
  if (report.tools.adb === '') return { serial: '', reason: '本机没有 adb' }
  const listed = await adb.devices()
  if (listed.ok !== true) return { serial: '', reason: `adb devices 失败：${listed.error}` }
  // Prefer a Google AVD (sdk_gphone/emu64) over a third-party emulator that
  // borrows an emulator-* serial; tests must exercise our own instances.
  const google = row => /sdk_gphone|emu64|ranchu/i.test(`${row.model ?? ''} ${row.device ?? ''} ${row.product ?? ''}`)
  const preferred = listed.rows.find(row => row.state === 'device' && google(row))
    ?? listed.rows.find(row => row.state === 'device' && row.serial.startsWith('emulator-') && !/V2203A|PD2203/i.test(`${row.model ?? ''}${row.device ?? ''}`))
  const fallback = listed.rows.find(row => row.state === 'device')
  const chosen = preferred ?? fallback
  if (chosen === undefined) return { serial: '', reason: 'adb devices 里没有在线设备' }
  return { serial: chosen.serial }
}

const device = await pickDevice()

if (device.serial === '') {
  skipLine('screenshot() on a real device', device.reason)
  skipLine('screenshot({ annotate: true }) on a real device', device.reason)
  skipLine('ui() text/tree/flat on a real device', device.reason)
  skipLine('resolveTaps() on a labelled capture', device.reason)
  skipLine('ui() cancellation', device.reason)
} else {
  process.stdout.write(`      设备：${device.serial}\n`)

  await check('screenshot() returns a complete PNG and writes it once', async () => {
    const dir = path.join(sandbox, 'shots')
    const result = await inspector.screenshot({ serial: device.serial, saveDir: dir, prefer: 'adb' })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.source, 'adb')
    assert.ok(result.bytes > 1_000, `bytes=${result.bytes}`)
    assert.ok(result.width >= 320 && result.height >= 320, `${result.width}x${result.height}`)
    assert.equal(isCompletePng(result.png), true)
    assert.deepEqual(pngSize(result.png), { width: result.width, height: result.height })
    assert.equal(path.dirname(result.path), path.resolve(dir))
    assert.equal(statSync(result.path).size, result.bytes)
    assert.deepEqual(readFileSync(result.path), result.png)
    assert.match(path.basename(result.path), new RegExp(`${sanitizeSerialName(device.serial)}\\.png$`))
  })

  await check('screenshot() keeps a caller-supplied file name and directory', async () => {
    const dir = path.join(sandbox, 'shots-named')
    const result = await inspector.screenshot({ serial: device.serial, saveDir: dir, filename: 'window', prefer: 'adb' })
    assert.equal(result.ok, true, result.message)
    assert.equal(path.basename(result.path), 'window.png')
  })

  await check('screenshot({ annotate: true }) returns boxes from the CLI feature map', async () => {
    if (report.androidCli.available !== true) raiseSkip('本机没有 Android CLI')
    const dir = path.join(sandbox, 'shots-annotated')
    const result = await inspector.screenshot({ serial: device.serial, saveDir: dir, annotate: true })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.source, 'android-cli')
    // `path` is always a plain PNG; the CLI's own file (with the appended map)
    // is kept beside it because that is the only input `screen resolve` reads.
    assert.equal(isCompletePng(result.png), true)
    assert.equal(statSync(result.path).size, result.bytes)
    assert.equal(result.annotatedPath, annotatedNameOf(result.path))
    assert.equal(existsSync(result.annotatedPath), true)
    const onDisk = splitAnnotatedPng(readFileSync(result.annotatedPath))
    assert.equal(pngEndOffset(onDisk.png), onDisk.png.length)
    assert.ok(onDisk.extra.length > 0, 'the annotated file keeps its feature map')
    if (result.annotations.length === 0) {
      assert.match(result.note, /没有识别到可标注的元素/)
      return
    }
    assert.equal(result.annotate, true)
    assert.equal(onDisk.annotations.length, result.annotations.length)
    // Labels are 0-based and sequential; a gap means the parse drifted.
    for (let index = 0; index < result.annotations.length; index += 1) {
      const entry = result.annotations[index]
      assert.equal(entry.index, index)
      assert.equal(entry.label, `#${index}`)
      assert.ok(entry.center.x >= 0 && entry.center.x <= result.width, JSON.stringify(entry))
      assert.ok(entry.center.y >= 0 && entry.center.y <= result.height, JSON.stringify(entry))
      const bounds = entry.bounds
      assert.ok(bounds.x1 <= entry.center.x && entry.center.x <= bounds.x2, JSON.stringify(entry))
      assert.ok(bounds.y1 <= entry.center.y && entry.center.y <= bounds.y2, JSON.stringify(entry))
      assert.ok(bounds.x2 > bounds.x1 && bounds.y2 > bounds.y1, JSON.stringify(entry))
    }
    assert.deepEqual(onDisk.annotations[0], result.annotations[0])
  })

  await check('ui() text mode renders a non-empty, bounded outline', async () => {
    const result = await inspector.ui({ serial: device.serial, mode: 'text' })
    assert.equal(result.ok, true, result.message)
    assert.ok(result.nodeCount > 0, 'nodeCount')
    assert.ok(result.text.length > 0, 'text')
    const lines = result.text.split('\n')
    assert.ok(lines.length <= MAX_TEXT_LINES + 4, `lines=${lines.length}`)
    assert.ok(result.elapsedMs >= 0)
    assert.ok(['android-cli', 'uiautomator'].includes(result.source))
    // The outline is what the model reads: every line stays readable.
    for (const line of lines) assert.ok(line.length <= 200, `line too long: ${line.slice(0, 80)}`)
    assert.equal(lines.some(line => line.includes('\\n')), false)
  })

  await check('ui() tree/flat modes return the normalised node shape', async () => {
    const tree = await inspector.ui({ serial: device.serial, mode: 'tree', maxNodes: 200 })
    assert.equal(tree.ok, true, tree.message)
    assert.ok(Array.isArray(tree.tree.windows))
    assert.ok(tree.tree.windows.length > 0)
    const flat = await inspector.ui({ serial: device.serial, mode: 'flat', maxNodes: 200 })
    assert.equal(flat.ok, true, flat.message)
    assert.ok(Array.isArray(flat.nodes))
    const node = flat.nodes.find(entry => entry.class !== '')
    assert.ok(node !== undefined)
    for (const key of ['index', 'class', 'text', 'desc', 'id', 'bounds', 'center', 'clickable', 'focusable', 'scrollable', 'enabled', 'checked', 'selected', 'package']) {
      assert.ok(Object.hasOwn(node, key), `missing ${key}`)
    }
    assert.equal(Object.hasOwn(node, 'children'), false)
    assert.equal(typeof node.bounds.x1, 'number')
    assert.equal(typeof node.center.x, 'number')
    assert.ok(flat.nodeCount >= flat.nodes.length - 1)
  })

  await check('ui() respects maxNodes and reports truncation', async () => {
    const capped = await inspector.ui({ serial: device.serial, mode: 'text', maxNodes: 2 })
    assert.equal(capped.ok, true, capped.message)
    assert.equal(capped.nodeCount <= 2, true, `nodeCount=${capped.nodeCount}`)
    // Any real screen has more than two nodes; a locked/blank one might not.
    if (capped.nodeCount === 2) assert.equal(capped.truncated, true)
  })

  await check('ui() with toolchain classic reports the uiautomator failure honestly', async () => {
    // On MuMu images this must fail with the exit-137 explanation; on a device
    // where uiautomator works it must instead succeed through the XML source.
    const classicSettings = createSettings({ filePath: path.join(sandbox, 'classic.json'), logger })
    await classicSettings.ready()
    await classicSettings.update({ toolchain: 'classic' })
    const classicInspector = createInspector({ env, adb, settings: classicSettings, logger })
    const result = await classicInspector.ui({ serial: device.serial, mode: 'text' })
    if (result.ok === true) {
      // Classic prefers uiautomator; when that is impossible (exit 137) the
      // inspector may rescue the answer through the Android CLI, and says so.
      assert.ok(result.source === 'uiautomator' || result.source === 'android-cli', result.source)
      assert.ok(result.text.length > 0)
      return
    }
    assert.match(result.message, /uiautomator/)
    assert.match(result.message, /cmdline-tools/)
  })

  await check('ui() honours an aborted signal without throwing', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await inspector.ui({ serial: device.serial, mode: 'text', signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(typeof result.message, 'string')
    assert.ok(result.message.length > 0)
  })

  await check('screenshot() honours an aborted signal without leaving a file', async () => {
    const dir = path.join(sandbox, 'shots-aborted')
    const controller = new AbortController()
    controller.abort()
    const result = await inspector.screenshot({ serial: device.serial, saveDir: dir, filename: 'aborted.png', prefer: 'adb', signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(existsSync(path.join(dir, 'aborted.png')), false)
  })

  await check('resolveTaps() turns #N into coordinates without a process', async () => {
    if (report.androidCli.available !== true) raiseSkip('本机没有 Android CLI')
    const dir = path.join(sandbox, 'shots-resolve')
    const shot = await inspector.screenshot({ serial: device.serial, saveDir: dir, annotate: true })
    assert.equal(shot.ok, true, shot.message)
    if (shot.annotations.length === 0) raiseSkip('这一屏没有可标注元素')
    // Resolved from the file's own feature map: no CLI call, no re-detection.
    const resolved = await inspector.resolveTaps({ screenshot: shot.annotatedPath, text: 'tap #0' })
    assert.equal(resolved.ok, true, resolved.message)
    assert.equal(resolved.source, 'feature-map')
    assert.doesNotMatch(resolved.text, /#/)
    assert.match(resolved.text, /^tap -?\d+ -?\d+$/)
    // Asking for a label that is not there says so instead of guessing.
    const missing = await inspector.resolveTaps({ screenshot: shot.annotatedPath, text: '#999' })
    assert.equal(missing.ok, false)
    assert.deepEqual(missing.unresolved, ['#999'])
  })

  await check('resolveLabels() turns #N into x/y from one capture', async () => {
    if (report.androidCli.available !== true) raiseSkip('本机没有 Android CLI')
    const dir = path.join(sandbox, 'shots-label')
    const result = await inspector.resolveLabels({ serial: device.serial, labels: '#0', saveDir: dir })
    assert.equal(result.ok, true, result.message)
    assert.equal(result.labels.length, 1)
    assert.equal(result.labels[0].label, '#0')
    assert.equal(existsSync(result.path), true)
    if (result.labels[0].found === false) {
      assert.equal(result.labels[0].x, null)
      assert.equal(result.labels[0].y, null)
      raiseSkip('这一屏没有可标注元素')
    }
    assert.equal(typeof result.labels[0].x, 'number')
    assert.equal(typeof result.labels[0].y, 'number')
    assert.match(result.message, /已解析/)
    // A label outside the capture is reported as not found, not invented.
    const both = await inspector.resolveLabels({ serial: device.serial, labels: ['#0', '#999'], saveDir: dir })
    assert.equal(both.labels.length, 2)
    assert.equal(both.labels[1].found, false)
    assert.equal(both.labels[1].x, null)
    assert.ok(both.labels.length <= MAX_RESOLVE_LABELS)
  })

  await check('resolveLabels() rejects a malformed label before touching the device', async () => {
    const result = await inspector.resolveLabels({ serial: device.serial, labels: 'nope' })
    assert.equal(result.ok, false)
    assert.deepEqual(result.labels, [])
    assert.match(result.message, /标注编号/)
  })

  await check('cliInput() refuses an impossible selector with the CLI text', async () => {
    if (report.androidCli.available !== true) raiseSkip('本机没有 Android CLI')
    const dir = path.join(sandbox, 'shots-input')
    const result = await inspector.cliInput({
      serial: device.serial,
      text: '测试中文',
      selector: { text: '绝对不可能存在的输入框' },
      waitMs: 500,
      saveDir: dir,
    })
    assert.equal(result.ok, false)
    assert.match(result.message, /没找到匹配/)
    assert.equal(result.selector, 'text=绝对不可能存在的输入框')
  })

  await check('cliInput() types CJK into a real editable field', async () => {
    if (report.androidCli.available !== true) raiseSkip('本机没有 Android CLI')
    /** An editable node the CLI can target. */
    const findField = nodes => nodes.find(node => node.enabled !== false
      && (node.editable === true || /EditText|AutoComplete/i.test(node.class))
      && (node.id !== '' || node.text !== ''))

    let before = await inspector.ui({ serial: device.serial, mode: 'flat' })
    if (before.ok !== true) {
      // Another suite may be mid-tap on the shared device; one retry is enough
      // to tell "busy" from "uiautomator cannot run here at all".
      await sleep(1_500)
      before = await inspector.ui({ serial: device.serial, mode: 'flat' })
    }
    if (before.ok !== true) raiseSkip(`设备界面结构读不出来：${before.message}`)
    assert.equal(before.ok, true, before.message)
    let field = findField(before.nodes)
    let openedSettings = false
    if (field === undefined) {
      openedSettings = true
      // No app with an input field is on screen, so borrow the platform search
      // box: `SettingsIntelligence` search is an EditText-backed
      // AutoCompleteTextView on AOSP and on the MuMu images.
      await adb.shell(device.serial, [
        'am', 'start', '-n',
        'com.android.settings.intelligence/com.android.settings.intelligence.search.SearchActivity',
      ]).catch(() => undefined)
      await sleep(1_800)
      const retry = await inspector.ui({ serial: device.serial, mode: 'flat' })
      if (retry.ok === true) field = findField(retry.nodes)
    }
    if (field === undefined && openedSettings) {
      await adb.shell(device.serial, ['am', 'start', '-a', 'android.settings.SETTINGS']).catch(() => undefined)
      await sleep(1_800)
      const retry = await inspector.ui({ serial: device.serial, mode: 'flat' })
      if (retry.ok === true) field = findField(retry.nodes)
    }
    const restore = async () => {
      if (!openedSettings) return
      await adb.keyEvent(device.serial, 'back').catch(() => undefined)
      await sleep(400)
      await adb.keyEvent(device.serial, 'back').catch(() => undefined)
    }
    if (field === undefined) {
      await restore()
      raiseSkip('这一屏没有可编辑的输入框')
    }
    try {
      const selector = field.id !== '' ? { id: field.id } : { clz: field.class.split('.').pop() }
      const result = await inspector.cliInput({ serial: device.serial, text: '中文输入测试', selector })
      assert.equal(result.ok, true, result.message)
      assert.match(result.message, /已通过 Android CLI/)
      // The text must show up in the hierarchy afterwards, which is the whole
      // point of typing through the CLI instead of adb.
      const after = await inspector.ui({ serial: device.serial, mode: 'flat' })
      assert.equal(after.ok, true, after.message)
      assert.equal(after.nodes.some(node => node.text === '中文输入测试'), true, 'typed text not found on screen')
    } finally {
      await restore()
    }
  })
}

/* ------------------------------------------------------------------ report */

try {
  rmSync(sandbox, { recursive: true, force: true })
} catch {
  /* leaving a temp directory behind is not a test failure */
}

if (failures.length === 0) {
  process.stdout.write(`\nALL PASS (${passed} cases${skipped > 0 ? `, ${skipped} skipped` : ''})\n`)
  process.exit(0)
}
process.stdout.write(`\n${failures.length} FAILED, ${passed} passed, ${skipped} skipped\n`)
for (const failure of failures) process.stdout.write(`  - ${failure.name}\n`)
process.exit(1)


