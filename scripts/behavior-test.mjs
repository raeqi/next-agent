// 重复排版：动作归一化、模式、停手、规则、副本、忽略和演示模式。不调用真实模型。
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { actionSequence, normalizeUndoTitle } from '../daemon/behavior-actions.mjs'
import { BEHAVIOR, detectFormatPattern, pauseGate } from '../daemon/behavior-pattern.mjs'
import { docNameFromTitle, formatPhrasePrompt, inferRule, isDismissed, noteDismiss, parseSlideHint, scriptedSuggestion } from '../daemon/behavior-rule.mjs'
import { createBehavior } from '../daemon/behavior.mjs'
import { applyToCopy, commitReplacement, revertReplacement } from '../daemon/deck.mjs'
import { buildPptx, readPptx, readZip, zipText } from '../daemon/pptx.mjs'
import { addCount, effect, rowOf } from '../daemon/feedback.mjs'
import { detectSignals, selectSignals } from '../daemon/signals.mjs'
import { demoRun } from '../bridge/demo-model.mjs'

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log('PASS', name) }
const BUNDLE = 'com.microsoft.Powerpoint'
const SENTENCE = '你在把每页标题挪到左上、改成 28 号，还剩 9 页，要我一起改吗？'

function title(x, y, fontSize) {
  return { placeholder: 'title', x, y, w: 640, h: 48, font: 'Calibri', fontSize }
}
function deck(edit) {
  const slides = []
  for (let i = 1; i <= 11; i++) {
    const done = edit && i <= 2
    slides.push({ index: i, w: 960, h: 540, elements: [title(done ? 40 : 120, done ? 32 : 90, done ? 28 : 24)] })
  }
  return { w: 960, h: 540, slides }
}

await check('撤销标题：中英文都收成同一套动作', async () => {
  const cases = [
    ['撤销 移动', 'undo', 'move'],
    ['撤销移动', 'undo', 'move'],
    ['Undo Move', 'undo', 'move'],
    ['Undo Move Object', 'undo', 'move'],
    ['撤销 字体大小', 'undo', 'font-size'],
    ['撤销字体大小', 'undo', 'font-size'],
    ['Undo Font Size', 'undo', 'font-size'],
    ['重做 对齐', 'redo', 'align'],
    ['Redo Align', 'redo', 'align'],
    ['Undo Typing', 'undo', 'typing'],
    ['撤销键入', 'undo', 'typing'],
    ['撤销输入文字', 'undo', 'typing'],
  ]
  for (const [titleText, kind, action] of cases) {
    assert.deepEqual(normalizeUndoTitle(titleText), { kind, action }, titleText)
  }
  assert.equal(normalizeUndoTitle('无法撤销'), null)
  assert.equal(normalizeUndoTitle("Can't Undo"), null)
  assert.equal(normalizeUndoTitle('Undo'), null)
  assert.equal(normalizeUndoTitle('今天把每页标题改到左上，正文先不动。'), null)
  assert.deepEqual(actionSequence(['Undo Font Size', '撤销 移动', '随便写的一句', 'Redo Align']).map(a => a.action), ['font-size', 'move', 'align'])
})

await check('幻灯片提示只接受结构，不收正文', async () => {
  assert.deepEqual(parseSlideHint('幻灯片 3'), { slide: 3, slideCount: null })
  assert.deepEqual(parseSlideHint('Slide 4 of 12'), { slide: 4, slideCount: 12 })
  assert.equal(parseSlideHint('幻灯片 3：今年的收入是 120 万，请勿外传'), null)
  assert.equal(parseSlideHint(''), null)
  assert.equal(docNameFromTitle('季度汇报.pptx — PowerPoint'), '季度汇报.pptx')
})

await check('模式：同一动作跨页，并且有撤销，才算', async () => {
  const moves = [1, 2, 3].map(slide => ({ at: 1_000 + slide, action: 'move', kind: 'undo', slide, element: `t@${slide}` }))
  const hit = detectFormatPattern({ actions: moves, undoKeys: 1, now: 2_000 })
  assert.equal(hit?.action, 'move')
  assert.deepEqual(hit.slides, [1, 2, 3])
  assert.ok(hit.strength >= 0.8)
})

await check('模式：单次拖动、写正文、没有撤销，都不算', async () => {
  const one = [{ at: 1, action: 'move', kind: 'undo', slide: 1, element: 'a' }]
  assert.equal(detectFormatPattern({ actions: one, undoKeys: 1, now: 5, drag: 40 }), null)
  assert.equal(detectFormatPattern({ actions: one, undoKeys: 0, now: 5 }), null)
  const typing = [1, 2, 3, 4].map(slide => ({ at: slide, action: 'typing', kind: 'undo', slide, element: `p@${slide}` }))
  assert.equal(detectFormatPattern({ actions: typing, undoKeys: 2, now: 10 }), null)
  const same = [1, 2, 3].map(n => ({ at: n, action: 'move', kind: 'undo', slide: 1, element: 'box@1:1' }))
  assert.equal(detectFormatPattern({ actions: same, undoKeys: 2, now: 10 }), null)
  const moves = [1, 2, 3].map(slide => ({ at: slide, action: 'move', kind: 'undo', slide }))
  assert.equal(detectFormatPattern({ actions: moves, undoKeys: 0, redoKeys: 0, now: 10 }), null)
})

await check('开口：拖动中不说，停手或翻页才说', async () => {
  assert.equal(pauseGate({ now: 10_000, lastInputAt: 9_000, dragging: true, pauseMs: 3_000 }).reason, 'dragging')
  assert.equal(pauseGate({ now: 4_000, lastInputAt: 3_000, dragging: false, pauseMs: BEHAVIOR.pauseMs }).reason, 'active')
  assert.equal(pauseGate({ now: 6_000, lastInputAt: 3_000, dragging: false, pauseMs: 3_000 }).reason, 'idle')
  const slide = pauseGate({ now: 5_500, lastInputAt: 5_000, slideChangedAt: 5_000, dragging: false, pauseMs: 3_000 })
  assert.equal(slide.speak, true)
  assert.equal(slide.reason, 'slide')
  assert.equal(pauseGate({ now: 9_000, lastInputAt: 1_000, dragging: false, pauseMs: 3_000, maySpeak: false }).reason, 'budget')
})

await check('两份结构推断出规则，并点出还没改的页', async () => {
  const rule = inferRule(deck(false), deck(true))
  assert.ok(rule)
  assert.equal(rule.placeholder, 'title')
  assert.equal(rule.set.fontSize, 28)
  assert.ok(rule.set.x <= 80 && rule.set.y <= 80)
  assert.deepEqual(rule.matchedSlides, [1, 2])
  assert.equal(rule.remainingSlides.length, 9)
  assert.deepEqual(rule.remainingSlides.slice(0, 2), [3, 4])
  assert.equal(scriptedSuggestion(rule), SENTENCE)
  assert.equal(rule.sentence, SENTENCE)
  const one = inferRule(deck(false), { ...deck(false), slides: deck(false).slides.map((s, i) => i ? s : { ...s, elements: [title(40, 32, 28)] }) })
  assert.equal(one, null)
  const scatter = deck(false)
  const moved = deck(false)
  moved.slides[0].elements = [title(40, 32, 28)]
  moved.slides[1].elements = [title(700, 400, 14)]
  assert.equal(inferRule(scatter, moved), null)
})

await check('演示模式用剧本问句，不调用模型', async () => {
  const rule = inferRule(deck(false), deck(true))
  const text = demoRun('.', formatPhrasePrompt(rule))[0].data.message.content[0].text
  assert.equal(text, SENTENCE)
  assert.match(formatPhrasePrompt(rule), /"placeholder":"title"/)
  assert.doesNotMatch(formatPhrasePrompt(rule), /今年的收入|请勿外传/)
})

const state = { feedback: {}, formatDismissed: {} }
let clock = 1_000_000
function harness(readDeck) {
  const cards = []
  let called = false
  let reads = 0
  const loop = createBehavior({
    now: () => clock,
    today: () => '2026-12-17',
    state: () => state,
    enabled: () => true,
    maySpeak: () => true,
    isDemo: () => true,
    schedule: () => {},
    resolvePath: async () => '/tmp/deck.pptx',
    watchFile: () => {},
    readDeck: async () => { reads += 1; return readDeck(reads) },
    sentence: async () => { called = true; throw new Error('演示模式不应调用模型') },
    onOffer: card => cards.push(card),
    uid: () => `fmt-${cards.length + 1}`,
  })
  return { loop, cards, called: () => called, reads: () => reads }
}
async function gesture(loop, slide, titleText, undo = 0) {
  clock += 5_000
  loop.ingest({ kind: 'counts', bundle: BUNDLE, name: 'PowerPoint', down: 1, drag: 8, up: 1, undo, redo: 0, dragging: false, lastInputAt: clock, at: clock })
  loop.ingest({ kind: 'gesture', bundle: BUNDLE, title: titleText, slide, element: `title@${slide}:1`, at: clock })
  await loop.settle()
}

await check('停手之后才提议，演示模式不找模型', async () => {
  const { loop, cards, called, reads } = harness(n => n === 1 ? deck(false) : deck(true))
  await gesture(loop, 1, 'Undo Move', 0)
  assert.equal(reads(), 0)
  assert.equal(cards.length, 0)
  await gesture(loop, 2, '撤销 移动', 1)
  assert.equal(reads(), 1)
  await gesture(loop, 3, 'Undo Move', 0)
  assert.equal(cards.length, 0)
  clock += BEHAVIOR.pauseMs
  await loop.settle()
  assert.equal(cards.length, 1)
  assert.equal(cards[0].title, SENTENCE)
  assert.equal(cards[0].actionMode, 'format')
  assert.equal(called(), false)
  assert.equal(reads(), 2)
})

await check('单次拖动和写正文不会读文稿，也不会开口', async () => {
  const quiet = harness(() => { throw new Error('不该读文稿') })
  clock += 5_000
  quiet.loop.ingest({ kind: 'counts', bundle: BUNDLE, name: 'PowerPoint', down: 1, drag: 40, up: 1, undo: 0, redo: 0, dragging: false, lastInputAt: clock, at: clock })
  quiet.loop.ingest({ kind: 'gesture', bundle: BUNDLE, title: 'Undo Drag', slide: 1, element: 'box@1:1', at: clock })
  await quiet.loop.settle()
  for (const slide of [1, 2, 3, 4]) await gesture(quiet.loop, slide, '撤销键入', 1)
  clock += BEHAVIOR.pauseMs
  await quiet.loop.settle()
  assert.equal(quiet.cards.length, 0)
  assert.equal(quiet.reads(), 0)
  const same = harness(() => { throw new Error('不该读文稿') })
  for (let n = 0; n < 3; n++) {
    clock += 5_000
    same.loop.ingest({ kind: 'counts', bundle: BUNDLE, name: 'PowerPoint', down: 1, drag: 5, up: 1, undo: 1, redo: 0, dragging: false, lastInputAt: clock, at: clock })
    same.loop.ingest({ kind: 'gesture', bundle: BUNDLE, title: 'Undo Move', slide: 1, element: 'box@1:1', at: clock })
    await same.loop.settle()
  }
  assert.equal(same.cards.length, 0)
  assert.equal(same.reads(), 0)
})

await check('今天忽略过的文稿不再提，并记进反馈', async () => {
  const first = harness(n => n === 1 ? deck(false) : deck(true))
  await gesture(first.loop, 1, 'Undo Move')
  await gesture(first.loop, 2, 'Undo Move', 1)
  await gesture(first.loop, 3, 'Undo Move')
  clock += BEHAVIOR.pauseMs
  await first.loop.settle()
  assert.equal(first.cards.length, 1)
  first.loop.rememberDismiss(first.cards[0])
  addCount(state.feedback, BUNDLE, 'format', 'dismissed', 'PowerPoint')
  assert.equal(isDismissed(state.formatDismissed, first.cards[0].docKeys, '2026-12-17'), true)
  assert.equal(isDismissed(state.formatDismissed, first.cards[0].docKeys, '2026-12-18'), false)
  const second = harness(n => n === 1 ? deck(false) : deck(true))
  await gesture(second.loop, 1, 'Undo Move')
  await gesture(second.loop, 2, '撤销 移动', 1)
  await gesture(second.loop, 3, 'Undo Move')
  clock += BEHAVIOR.pauseMs
  await second.loop.settle()
  assert.equal(second.cards.length, 0)
  const fresh = {}
  addCount(fresh, BUNDLE, 'format', 'dismissed', 'PowerPoint')
  assert.equal(selectSignals([{ type: 'format', quote: '移动 ×3', strength: 0.84 }], { bundle: BUNDLE, feedback: fresh }).kept.length, 1)
  for (let i = 0; i < 4; i++) addCount(fresh, BUNDLE, 'format', 'dismissed', 'PowerPoint')
  const blocked = selectSignals([{ type: 'format', quote: '移动 ×3', strength: 0.84 }], { bundle: BUNDLE, feedback: fresh })
  assert.equal(blocked.kept.length, 0)
  assert.equal(blocked.blocked[0].reason, 'suppressed')
  assert.equal(effect(rowOf(fresh, BUNDLE, 'format')).suppressed, true)
  const signals = detectSignals({ behavior: { actions: [1, 2, 3].map(slide => ({ action: 'move', slide })), undoKeys: 1, now: 10 } })
  assert.equal(signals[0]?.type, 'format')
  assert.deepEqual(detectSignals({ text: '普通的一段话' }).map(s => s.type).filter(t => t === 'format'), [])
})

await check('保存时的 pptx 也能补上两份结构', async () => {
  state.formatDismissed = {}
  const box = harness(() => null)
  await gesture(box.loop, 1, 'Undo Move')
  await gesture(box.loop, 2, '撤销 移动', 1)
  await gesture(box.loop, 3, 'Undo Move')
  box.loop.noteFile(BUNDLE, '/tmp/deck.pptx', deck(false))
  box.loop.noteFile(BUNDLE, '/tmp/deck.pptx', deck(true))
  clock += BEHAVIOR.pauseMs
  await box.loop.settle()
  assert.equal(box.cards.length, 1)
  assert.equal(box.cards[0].title, SENTENCE)
  assert.equal(box.reads(), 2)
})

await check('规则只改副本，原件字节不变；确认后能一步换回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shiyi-pptx-'))
  try {
    const src = join(dir, '季度汇报.pptx')
    const slides = [1, 2, 3].map(i => ({ elements: [title(i < 3 ? 40 : 120, i < 3 ? 32 : 90, i < 3 ? 28 : 24), { placeholder: 'body', x: 80, y: 160, w: 600, h: 200, font: 'Calibri', fontSize: 18, text: '正文' }] }))
    slides.forEach(s => { s.elements[0].text = '标题' })
    writeFileSync(src, buildPptx({ slides }))
    const original = readFileSync(src)
    const hash = buf => createHash('sha256').update(buf).digest('hex')
    const rule = inferRule(
      { w: 960, h: 540, slides: [1, 2, 3].map(i => ({ index: i, elements: [title(120, 90, 24)] })) },
      readPptx(original),
    )
    assert.deepEqual(rule.remainingSlides, [3])
    const applied = await applyToCopy({ path: src, rule, run: async () => { throw new Error('pptx 不该跑 AppleScript') } })
    assert.equal(hash(readFileSync(src)), hash(original))
    assert.match(applied.summary, /副本/)
    const copy = readPptx(readFileSync(applied.copyPath))
    assert.equal(copy.slides[2].elements[0].fontSize, 28)
    assert.equal(Math.round(copy.slides[2].elements[0].x), 40)
    assert.equal(Math.round(copy.slides[2].elements[0].y), 32)
    assert.equal(copy.slides[0].elements[0].fontSize, 28)
    assert.equal(copy.slides[2].elements[1].fontSize, 18)
    const xml = zipText(readZip(readFileSync(applied.copyPath)), 'ppt/slides/slide3.xml')
    assert.match(xml, /<a:t>标题<\/a:t>/)
    const committed = commitReplacement(src, applied.copyPath)
    assert.match(committed.summary, /一步换回去/)
    assert.equal(readPptx(readFileSync(src)).slides[2].elements[0].fontSize, 28)
    assert.equal(readPptx(readFileSync(committed.backupPath)).slides[2].elements[0].fontSize, 24)
    const undone = revertReplacement(src, committed.backupPath)
    assert.match(undone.summary, /换回原来的文件/)
    assert.equal(readPptx(readFileSync(src)).slides[2].elements[0].fontSize, 24)
    assert.equal(hash(readFileSync(src)), hash(original))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('拖动过程中即使规则已经齐了也不开口', async () => {
  state.formatDismissed = {}
  const box = harness(n => n === 1 ? deck(false) : deck(true))
  await gesture(box.loop, 1, 'Undo Move')
  await gesture(box.loop, 2, 'Undo Move', 1)
  await gesture(box.loop, 3, 'Undo Move')
  clock += 1_000
  box.loop.ingest({ kind: 'counts', bundle: BUNDLE, name: 'PowerPoint', down: 0, drag: 12, up: 0, undo: 0, redo: 0, dragging: true, lastInputAt: clock, at: clock })
  clock += BEHAVIOR.pauseMs
  await box.loop.settle()
  assert.equal(box.cards.length, 0)
})

console.log(`behavior ${passed} passed`)
