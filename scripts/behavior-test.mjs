// 通用行为信号：跨窗口搬运、重复微调、剪贴板脱敏、忽略退避、三类执行和演示模式。
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { actionSequence, normalizeUndoTitle } from '../daemon/behavior-actions.mjs'
import { BEHAVIOR, detectBehaviorPattern, detectClipboardBatch, detectFriction, detectPingPong, pauseGate } from '../daemon/behavior-pattern.mjs'
import { assembleEvidence, demoInduction, evidencePrompt, looksSensitive, parseInduction, redactClipboard } from '../daemon/behavior-evidence.mjs'
import { createBehavior, isDismissed } from '../daemon/behavior.mjs'
import { applyClipboardBatch, applyFileCopy, commitReplacement, createClipboard, revertReplacement, undoClipboard } from '../daemon/behavior-exec.mjs'
import { addCount, effect, rowOf } from '../daemon/feedback.mjs'
import { detectSignals, selectSignals } from '../daemon/signals.mjs'
import { demoRun } from '../bridge/demo-model.mjs'

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log('PASS', name) }

await check('撤销标题：中英文都收成同一套动作', async () => {
  assert.deepEqual(normalizeUndoTitle('Undo Move'), { kind: 'undo', action: 'move' })
  assert.deepEqual(normalizeUndoTitle('撤销 粘贴'), { kind: 'undo', action: 'paste' })
  assert.equal(normalizeUndoTitle('无法撤销'), null)
  assert.deepEqual(actionSequence(['Undo Move', '随便写的一句', 'Redo Align']).map(a => a.action), ['move', 'align'])
})

await check('跨窗口来回切换，或连续复制粘贴，才算搬运', async () => {
  const switches = [
    { at: 1000, bundle: 'a', title: '表' },
    { at: 2000, bundle: 'b', title: '稿' },
    { at: 3000, bundle: 'a', title: '表' },
    { at: 4000, bundle: 'b', title: '稿' },
    { at: 5000, bundle: 'a', title: '表' },
  ]
  const ping = detectPingPong({ switches, now: 6000 })
  assert.equal(ping?.type, 'pingpong')
  assert.match(ping.quote, /来回/)
  assert.equal(detectPingPong({ switches: switches.slice(0, 2), now: 3000 }), null)
  const loop = detectPingPong({ switches: [], copies: 3, pastes: 3, now: 1000 })
  assert.equal(loop?.type, 'pingpong')
  assert.match(loop.quote, /复制粘贴/)
  const both = detectBehaviorPattern({ switches, copies: 3, pastes: 3, now: 6000 })
  assert.equal(both.type, 'pingpong')
})

await check('同一窗口高频拖动，或同类撤销摩擦，才算微调', async () => {
  const drag = detectFriction({ counts: { drag: 20, up: 6, down: 6 }, now: 10 })
  assert.equal(drag?.type, 'friction')
  const actions = [1, 2, 3].map(n => ({ at: n, action: 'move', kind: 'undo' }))
  const undo = detectFriction({ counts: { undo: 2, redo: 1 }, actions, now: 10 })
  assert.equal(undo?.type, 'friction')
  assert.equal(detectFriction({ counts: { drag: 4, up: 1, down: 1, undo: 0 }, actions: actions.slice(0, 1), now: 10 }), null)
  const typing = [1, 2, 3, 4].map(n => ({ at: n, action: 'typing', kind: 'undo' }))
  assert.equal(detectFriction({ counts: { undo: 4 }, actions: typing, now: 10 }), null)
})

await check('剪贴板连续变化且结构相近才算批处理', async () => {
  const clips = [1, 2, 3, 4].map(n => ({ at: n * 1000, text: `项目 ${n}, 金额 ${n}00, 状态 待办` }))
  const hit = detectClipboardBatch({ clips, now: 5000 })
  assert.equal(hit?.type, 'clipboard')
  assert.equal(detectClipboardBatch({ clips: clips.slice(0, 2), now: 5000 }), null)
})

await check('开口：拖动中不说，停手或切窗口才说', async () => {
  assert.equal(pauseGate({ now: 10_000, lastInputAt: 9_000, dragging: true, pauseMs: 3_000 }).reason, 'dragging')
  assert.equal(pauseGate({ now: 4_000, lastInputAt: 3_000, dragging: false, pauseMs: BEHAVIOR.pauseMs }).reason, 'active')
  assert.equal(pauseGate({ now: 6_000, lastInputAt: 3_000, dragging: false, pauseMs: 3_000 }).reason, 'idle')
  const boundary = pauseGate({ now: 5_500, lastInputAt: 5_000, boundaryAt: 5_000, dragging: false, pauseMs: 3_000 })
  assert.equal(boundary.speak, true)
  assert.equal(boundary.reason, 'boundary')
  assert.equal(pauseGate({ now: 9_000, lastInputAt: 1_000, dragging: false, pauseMs: 3_000, maySpeak: false }).reason, 'budget')
})

await check('剪贴板取证会跳过密钥、密码和卡号', async () => {
  assert.equal(looksSensitive('api_key=sk-abcdefghijklmnopqrstuvwxyz'), true)
  assert.equal(redactClipboard('password: hunter2-secret').skipped, true)
  assert.equal(redactClipboard('卡号 4111 1111 1111 1111').skipped, true)
  assert.equal(redactClipboard('本周把三段纪要合成一条').text.includes('纪要'), true)
  const evidence = assembleEvidence({
    pattern: { type: 'clipboard', quote: '剪贴板连续变化' },
    clips: [
      { text: 'token=ghp_abcdefghijklmnopqrstuvwxyz1234' },
      { text: '第一段待整理文本，结构相同' },
      { text: '第二段待整理文本，结构相同' },
    ],
    path: '/tmp/notes.txt',
  })
  assert.equal(evidence.clipboardSkipped, 1)
  assert.equal(evidence.clipboard.length, 2)
  assert.doesNotMatch(JSON.stringify(evidence), /ghp_|token=/)
})

await check('演示模式按证据给出三类方案之一，不调用真实模型', async () => {
  const clip = demoInduction({ trigger: 'clipboard', clipboard: ['a,1', 'b,2'] })
  assert.equal(clip.mode, 'clipboard_batch')
  const file = demoInduction({ trigger: 'friction', path: '' })
  assert.equal(file.mode, 'guided_plan')
  const prompt = evidencePrompt({ trigger: 'pingpong', quote: '来回切换', clipboard: ['hello'] })
  const text = demoRun('.', prompt)[0].data.message.content[0].text
  const parsed = JSON.parse(text)
  assert.equal(parsed.decision, 'offer')
  assert.ok(['clipboard_batch', 'guided_plan', 'file_copy_transform'].includes(parsed.mode))
  assert.equal(parseInduction('{"decision":"ignore"}').decision, 'ignore')
})

const state = { feedback: {}, behaviorDismissed: {} }
let clock = 1_000_000
function harness(extra = {}) {
  const cards = []
  let called = 0
  const loop = createBehavior({
    now: () => clock,
    today: () => '2026-12-17',
    state: () => state,
    enabled: () => true,
    maySpeak: () => true,
    isDemo: () => extra.demo !== false,
    schedule: () => {},
    induce: async evidence => { called += 1; return extra.induce ? extra.induce(evidence) : demoInduction(evidence) },
    resolvePath: async () => extra.path || '',
    ocrSummaries: () => extra.ocr || [],
    onOffer: card => cards.push(card),
    uid: () => `bhv-${cards.length + 1}`,
  })
  return { loop, cards, called: () => called }
}

async function pingpong(loop) {
  const seq = [
    ['com.apple.Notes', '备忘录', '纪要'],
    ['com.apple.Safari', 'Safari', '表格'],
    ['com.apple.Notes', '备忘录', '纪要'],
    ['com.apple.Safari', 'Safari', '表格'],
    ['com.apple.Notes', '备忘录', '纪要'],
  ]
  for (const [bundle, name, title] of seq) {
    clock += 800
    loop.ingest({ kind: 'switch', bundle, name, title, at: clock })
    loop.ingest({ kind: 'counts', bundle, name, title, copy: 1, paste: 1, down: 1, up: 1, lastInputAt: clock, at: clock })
    loop.ingest({ kind: 'clipboard', text: `${title} 一行, 金额 12, 状态 待办`, at: clock })
  }
}

await check('停手之后才提议，演示模式走剪贴板批处理', async () => {
  state.behaviorDismissed = {}
  const box = harness()
  await pingpong(box.loop)
  assert.equal(box.cards.length, 0)
  clock += BEHAVIOR.pauseMs
  await box.loop.settle()
  assert.equal(box.cards.length, 1)
  assert.equal(box.cards[0].actionMode, 'behavior')
  assert.equal(box.cards[0].execMode, 'clipboard_batch')
  assert.equal(box.called(), 0)
})

await check('重复拖拽加撤销会提议，拖动过程中不开口', async () => {
  state.behaviorDismissed = {}
  const box = harness({ path: '' })
  for (let i = 0; i < 4; i++) {
    clock += 600
    box.loop.ingest({
      kind: 'counts', bundle: 'com.apple.TextEdit', name: '文本编辑', title: '草稿.txt',
      down: 3, drag: 8, up: 3, undo: 1, lastInputAt: clock, at: clock,
    })
    box.loop.ingest({ kind: 'gesture', bundle: 'com.apple.TextEdit', title: 'Undo Move', at: clock })
  }
  clock += 500
  box.loop.ingest({
    kind: 'counts', bundle: 'com.apple.TextEdit', name: '文本编辑', title: '草稿.txt',
    drag: 6, dragging: true, lastInputAt: clock, at: clock,
  })
  clock += BEHAVIOR.pauseMs
  await box.loop.settle()
  assert.equal(box.cards.length, 0)
  box.loop.ingest({
    kind: 'counts', bundle: 'com.apple.TextEdit', name: '文本编辑', title: '草稿.txt',
    up: 1, dragging: false, lastInputAt: clock, at: clock,
  })
  clock += BEHAVIOR.pauseMs
  await box.loop.settle()
  assert.equal(box.cards.length, 1)
  assert.equal(box.cards[0].execMode, 'guided_plan')
})

await check('今天忽略过的窗口不再提，并记进反馈', async () => {
  state.behaviorDismissed = {}
  const first = harness()
  await pingpong(first.loop)
  clock += BEHAVIOR.pauseMs
  await first.loop.settle()
  assert.equal(first.cards.length, 1)
  first.loop.rememberDismiss(first.cards[0])
  addCount(state.feedback, first.cards[0].bundle, 'behavior', 'dismissed', first.cards[0].app)
  assert.equal(isDismissed(state.behaviorDismissed, first.cards[0].docKeys, '2026-12-17'), true)
  assert.equal(isDismissed(state.behaviorDismissed, first.cards[0].docKeys, '2026-12-18'), false)
  const second = harness()
  await pingpong(second.loop)
  clock += BEHAVIOR.pauseMs
  await second.loop.settle()
  assert.equal(second.cards.length, 0)
  const fresh = {}
  addCount(fresh, 'com.apple.Notes', 'behavior', 'dismissed', '备忘录')
  assert.equal(selectSignals([{ type: 'behavior', quote: '来回切换', strength: 0.86 }], { bundle: 'com.apple.Notes', feedback: fresh }).kept.length, 1)
  for (let i = 0; i < 4; i++) addCount(fresh, 'com.apple.Notes', 'behavior', 'dismissed', '备忘录')
  const blocked = selectSignals([{ type: 'behavior', quote: '来回切换', strength: 0.86 }], { bundle: 'com.apple.Notes', feedback: fresh })
  assert.equal(blocked.kept.length, 0)
  assert.equal(blocked.blocked[0].reason, 'suppressed')
  assert.equal(effect(rowOf(fresh, 'com.apple.Notes', 'behavior')).suppressed, true)
  const signals = detectSignals({
    behavior: {
      switches: [
        { at: 1, bundle: 'a', title: 'A' }, { at: 2, bundle: 'b', title: 'B' },
        { at: 3, bundle: 'a', title: 'A' }, { at: 4, bundle: 'b', title: 'B' }, { at: 5, bundle: 'a', title: 'A' },
      ],
      now: 10,
    },
  })
  assert.equal(signals[0]?.type, 'behavior')
})

await check('模型说看不清就不出声；三类执行都能落地', async () => {
  state.behaviorDismissed = {}
  const quiet = harness({ demo: false, induce: async () => ({ decision: 'ignore' }) })
  await pingpong(quiet.loop)
  clock += BEHAVIOR.pauseMs
  await quiet.loop.settle()
  assert.equal(quiet.cards.length, 0)
  assert.equal(quiet.called(), 1)

  const clip = createClipboard()
  clip.write('原来的剪贴板')
  const copied = applyClipboardBatch({ result: '整理后的一行\n整理后的二行', clipboard: clip })
  assert.match(copied.summary, /剪贴板/)
  assert.equal(clip.read(), '整理后的一行\n整理后的二行')
  undoClipboard({ previousClipboard: copied.previousClipboard, clipboard: clip })
  assert.equal(clip.read(), '原来的剪贴板')

  const dir = mkdtempSync(join(tmpdir(), 'shiyi-file-'))
  try {
    const src = join(dir, '草稿.txt')
    writeFileSync(src, '标题  \n\n\n正文\n')
    const original = readFileSync(src)
    const hash = buf => createHash('sha256').update(buf).digest('hex')
    const applied = applyFileCopy({ path: src, replacementText: '标题\n\n正文\n' })
    assert.equal(hash(readFileSync(src)), hash(original))
    assert.match(applied.summary, /副本/)
    assert.equal(readFileSync(applied.copyPath, 'utf8'), '标题\n\n正文\n')
    const committed = commitReplacement(src, applied.copyPath)
    assert.match(committed.summary, /一步换回去/)
    assert.equal(readFileSync(src, 'utf8'), '标题\n\n正文\n')
    const undone = revertReplacement(src, committed.backupPath)
    assert.match(undone.summary, /换回原来的文件/)
    assert.equal(hash(readFileSync(src)), hash(original))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const guided = harness({
    demo: false,
    induce: async () => ({
      decision: 'offer', title: '要我列一份步骤吗？', why: '界面是封闭的。',
      mode: 'guided_plan', preview: '按清单做', steps: ['先汇总', '再粘贴'],
    }),
  })
  await pingpong(guided.loop)
  clock += BEHAVIOR.pauseMs
  await guided.loop.settle()
  assert.equal(guided.cards[0].execMode, 'guided_plan')
})

await check('有本地文本路径时，演示模式可以走文件副本', async () => {
  state.behaviorDismissed = {}
  const dir = mkdtempSync(join(tmpdir(), 'shiyi-demo-file-'))
  try {
    const src = join(dir, '草稿.txt')
    writeFileSync(src, '一行  \n\n\n二行\n')
    const box = harness({ path: src })
    for (let i = 0; i < 4; i++) {
      clock += 600
      box.loop.ingest({
        kind: 'counts', bundle: 'com.apple.TextEdit', name: '文本编辑', title: '草稿.txt',
        down: 3, drag: 8, up: 3, undo: 1, lastInputAt: clock, at: clock,
      })
      box.loop.ingest({ kind: 'gesture', bundle: 'com.apple.TextEdit', title: '撤销 移动', at: clock })
      box.loop.ingest({ kind: 'ax', bundle: 'com.apple.TextEdit', name: '文本编辑', title: '草稿.txt', path: src, at: clock })
    }
    clock += BEHAVIOR.pauseMs
    await box.loop.settle()
    assert.equal(box.cards.length, 1)
    assert.equal(box.cards[0].execMode, 'file_copy_transform')
    assert.equal(box.cards[0].docPath, src)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`behavior ${passed} passed`)
