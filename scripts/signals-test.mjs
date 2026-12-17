// 显式信号、判断门闩和反馈门槛。不调用真实模型。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { charCount, createChangeGate } from '../daemon/page-change.mjs'
import { detectSignals, decideJudge, selectSignals, signalHooks } from '../daemon/signals.mjs'
import { FEEDBACK, addCount, effect, feedbackNotes, resetFeedback, rowOf } from '../daemon/feedback.mjs'

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log('PASS', name) }
const types = text => detectSignals(text).map(s => s.type)
const quoteOf = (text, type) => detectSignals(typeof text === 'string' ? { text } : text).find(s => s.type === type)

await check('报错：中文和英文的正例', async () => {
  for (const text of [
    '构建失败，npm test 退出码 1。',
    '报错：无法继续同步，请检查网络。',
    '同步过程中抛出异常，日志在下面。',
    'TypeError: Cannot read properties of undefined (reading map)\n    at render (app.js:12:5)',
    'The build failed with exit code 1.',
    'HTTP/1.1 500 Internal Server Error',
    '接口返回 404',
  ]) {
    const hit = quoteOf(text, 'error')
    assert.ok(hit, text)
    assert.ok(hit.strength >= 0.72, text)
    assert.ok(hit.quote, text)
  }
  assert.ok(quoteOf('Traceback (most recent call last):\n  File "app.py", line 3', 'error').strength >= 0.9)
})

await check('报错：中文和英文的反例', async () => {
  for (const text of [
    '构建通过，所有测试都是绿的，可以发布。',
    '这次没有报错，也没有失败。',
    'The build succeeded and all tests passed.',
    'HTTP 200 OK',
    '房间 404 在三楼走廊尽头。',
    'The retry did not fail.',
  ]) assert.deepEqual(types({ text }), [], text)
})

await check('点名：聊天里的问题和 @，中英都算', async () => {
  const ask = quoteOf({ text: '你明天能看一下这个方案吗？', kind: 'chat' }, 'mention')
  assert.ok(ask && ask.strength >= 0.7)
  const at = quoteOf({ text: '@我 看下这个 diff', kind: 'other' }, 'mention')
  assert.ok(at && at.strength >= 0.9)
  const me = quoteOf({ text: '@me this build is red', kind: 'doc' }, 'mention')
  assert.ok(me)
  const named = quoteOf({ text: '林夏，这个方案你怎么看？', kind: 'other', names: ['林夏'] }, 'mention')
  assert.ok(named && /林夏/.test(named.quote))
  const you = quoteOf({ text: 'Can you review this diff?', kind: 'chat' }, 'mention')
  assert.ok(you)
})

await check('点名：没在叫用户时不算', async () => {
  for (const input of [
    { text: '他明天来吗？', kind: 'chat' },
    { text: 'Can you review this diff?', kind: 'doc' },
    { text: '林夏的笔记放在桌面上，结构不用动。', kind: 'other', names: ['林夏'] },
    { text: '今天的说明写完了。', kind: 'chat' },
    { text: 'ping', kind: 'chat', names: ['a'] },
  ]) assert.deepEqual(types(input), [], JSON.stringify(input))
})

await check('时间：截止、改期和相对期限，中英都算', async () => {
  for (const text of [
    '截止周五前要把定价补上。',
    '会议改到 15:30，请大家看一下日历。',
    '下周给王总发竞品对比，待补定价数据。',
    'The design doc is due Friday.',
    'The review meeting moved to 3pm.',
  ]) {
    const hit = quoteOf(text, 'deadline')
    assert.ok(hit, text)
    assert.ok(hit.strength >= 0.7, text)
  }
})

await check('时间：普通叙述里的「之前」和「的」不算', async () => {
  for (const text of [
    '吃饭之前先洗手，然后再出门。',
    '修改到一半就先停下来。',
    '今天的发布说明保持原样，数字都还在。',
    'the duel is tomorrow and the notes stayed put.',
  ]) assert.deepEqual(types({ text }), [], text)
})

await check('表单：填了一半的必填项，AX 和 OCR', async () => {
  const ax = quoteOf({
    fields: [
      { role: 'AXTextField', title: '姓名', value: '林夏', required: true },
      { role: 'AXTextField', title: '电话', value: '', required: true },
    ],
  }, 'form')
  assert.ok(ax && /电话/.test(ax.quote) && ax.strength >= 0.9)
  const ocr = quoteOf({ text: '姓名：林夏\n电话*：\n邮箱（必填）' }, 'form')
  assert.ok(ocr && /电话/.test(ocr.quote))
  const en = quoteOf({ text: 'Name: Ann\nEmail (required)' }, 'form')
  assert.ok(en)
})

await check('表单：空表、填完、只空着选填，都不算', async () => {
  assert.deepEqual(types({ fields: [
    { role: 'AXTextField', title: '姓名', value: '', required: true },
    { role: 'AXTextField', title: '电话', value: '', required: true },
  ] }), [])
  assert.deepEqual(types({ fields: [
    { role: 'AXTextField', title: '姓名', value: '林夏', required: true },
    { role: 'AXTextField', title: '备注', value: '', required: false },
  ] }), [])
  assert.deepEqual(types({ fields: [
    { role: 'AXSecureTextField', title: '密码', value: '', required: true },
    { role: 'AXTextField', title: '姓名', value: '林夏', required: true },
  ] }), [])
  assert.deepEqual(types({ text: '姓名*\n电话*' }), [])
  assert.deepEqual(types({ text: '姓名：林夏\n电话：13800001111' }), [])
  assert.deepEqual(types({ text: '这份说明里提到必填两个字，但不是一张表。今天只是再读一遍。' }), [])
})

function harness(extra = {}) {
  const calls = []
  const skips = []
  const timers = []
  let used = 0
  const gate = createChangeGate({
    minNewChars: () => 40,
    stableMs: () => 4000,
    mayCall: () => used < (extra.budget ?? 20),
    markCalled: () => { used++ },
    onCall: async payload => { calls.push(payload); await extra.onCall?.(payload) },
    onSkip: decision => { skips.push(decision) },
    urgent: extra.urgent,
    admit: extra.admit,
    schedule(fn, ms) {
      const timer = { fn, ms, cleared: false, done: false }
      timers.push(timer)
      return timer
    },
    clear(timer) { if (timer) timer.cleared = true },
  })
  const live = () => timers.filter(t => !t.cleared && !t.done)
  return {
    gate, calls, skips,
    async flush() {
      const timer = live().at(-1)
      if (!timer) throw new Error('没有等待中的判断')
      timer.done = true
      await timer.fn()
    },
  }
}
const line = (text, x = 0.4, y = 0.4) => ({ text, x, y, conf: 0.95 })
const frame = (bundle, lines, extra = {}) => ({
  bundle, app: extra.app ?? '备忘录', kind: extra.kind ?? 'other', title: '笔记',
  text: lines.map(l => l.text ?? l).join('\n'),
  lines: lines.map(l => typeof l === 'string' ? line(l) : l),
  fields: extra.fields,
})
const SAFE = '把这段说明按原样再读一遍，结构保持不变，数字都还在原来的位置。'
const base = ['项目周报已经写完，还差结论和负责人，定价一栏继续空着。']

await check('没有信号不会调用模型', async () => {
  const hooks = signalHooks({ feedback: () => ({}), names: () => [] })
  const h = harness(hooks)
  const bundle = 'notes-quiet'
  await h.gate.ingest(frame(bundle, base))
  const body = `${SAFE}\n${SAFE}`
  assert.ok(charCount(body) >= 40 && charCount(body) < FEEDBACK.fallbackMinChars)
  const waiting = h.gate.ingest(frame(bundle, [...base, body]))
  assert.equal(waiting.action, 'wait')
  await h.flush()
  assert.equal(h.calls.length, 0)
  assert.equal(h.skips.length, 1)
  assert.equal(h.skips[0].via, 'no-signal')
})

await check('有信号时只调用一次，并把信号带上', async () => {
  const hooks = signalHooks({ feedback: () => ({}), names: () => [] })
  const h = harness(hooks)
  const bundle = 'notes-error'
  const err = '构建失败：npm test 退出码 1。TypeError: Cannot read properties of undefined (reading map)，需要先看堆栈再决定怎么改。'
  await h.gate.ingest(frame(bundle, base))
  await h.gate.ingest(frame(bundle, [...base, err]))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].via, 'signal')
  assert.equal(h.calls[0].signals[0].type, 'error')
  assert.match(h.calls[0].signals[0].quote, /构建失败|TypeError/)
  assert.equal(h.calls[0].signals[0].opportunity, 'troubleshoot')
  await h.gate.ingest(frame(bundle, [...base, err, '14:32']))
  assert.equal(h.calls.length, 1)
})

await check('较短的明确信号也会进入一次判断', async () => {
  const hooks = signalHooks({ feedback: () => ({}), names: () => [] })
  const h = harness(hooks)
  const bundle = 'notes-short-signal'
  const text = '会议改到 15:30，请大家看一下日历'
  assert.ok(charCount(text) < 40)
  await h.gate.ingest(frame(bundle, base))
  const waiting = h.gate.ingest(frame(bundle, [...base, text]))
  assert.equal(waiting.action, 'wait')
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].signals[0].type, 'deadline')
})

await check('半填表单随观察字段进入一次判断', async () => {
  const hooks = signalHooks({ feedback: () => ({}), names: () => [] })
  const h = harness(hooks)
  const bundle = 'notes-form'
  const fields = [
    { role: 'AXTextField', title: '姓名', value: '林夏', required: true },
    { role: 'AXTextField', title: '电话', value: '', required: true },
  ]
  await h.gate.ingest(frame(bundle, base))
  await h.gate.ingest(frame(bundle, [...base, '姓名已经写上'], { fields }))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].signals[0].type, 'form')
  assert.match(h.calls[0].signals[0].quote, /电话/)
})

await check('很长的新内容才会限频回看', async () => {
  let last = 0
  const now = 10_000_000
  const hooks = signalHooks({
    feedback: () => ({}),
    names: () => [],
    now: () => now,
    lastFallback: () => last,
  })
  const h = harness({ ...hooks, onCall: async payload => { if (payload.via === 'fallback') last = now } })
  const bundle = 'notes-long'
  const long = SAFE.repeat(10)
  assert.ok(charCount(long) >= FEEDBACK.fallbackMinChars)
  await h.gate.ingest(frame(bundle, base))
  await h.gate.ingest(frame(bundle, [...base, long]))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].via, 'fallback')
  assert.equal(h.calls[0].signals.length, 0)
  const more = '这段还是在读，段落保持原样，不需要另做处理，阅读即可。'.repeat(11)
  await h.gate.ingest(frame(bundle, [...base, long, more]))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.skips.at(-1).via, 'no-signal')
})

await check('忽略之后门槛升高，够多次就暂停', async () => {
  const bundle = 'com.demo.term'
  const mild = '这次同步失败了，需要看一下日志再决定要不要重试。'
  const severe = 'TypeError: Cannot read properties of undefined\n    at render (app.js:12:5)'
  const table = {}
  for (let i = 0; i < 3; i++) addCount(table, bundle, 'troubleshoot', 'dismissed', '终端')
  const raised = effect(rowOf(table, bundle, 'troubleshoot'))
  assert.ok(raised.strength > effect({}).strength)
  assert.ok(raised.confidence > effect({}).confidence)
  assert.equal(raised.suppressed, false)
  assert.match(feedbackNotes(table)[0].text, /终端里的「排查」你忽略得比较多/)
  const weak = decideJudge({ bundle, text: mild, feedback: table })
  assert.equal(weak.call, false)
  assert.equal(weak.via, 'weak')
  const still = decideJudge({ bundle, text: severe, feedback: table })
  assert.equal(still.call, true)
  for (let i = 0; i < 2; i++) addCount(table, bundle, 'troubleshoot', 'ignored', '终端')
  const paused = decideJudge({ bundle, text: severe, feedback: table })
  assert.equal(paused.call, false)
  assert.equal(paused.via, 'suppressed')
  assert.equal(effect(rowOf(table, bundle, 'troubleshoot')).suppressed, true)
  const other = decideJudge({ bundle, text: '截止今晚要把纪要发出去。', feedback: table })
  assert.equal(other.call, true)
  assert.equal(other.signals[0].opportunity, 'reminder')
})

await check('接受会把门槛降下来', async () => {
  const baseFx = effect({})
  const liked = effect({ accepted: 1, shown: 1 })
  assert.ok(liked.strength < baseFx.strength)
  assert.ok(liked.confidence < baseFx.confidence)
  assert.ok(effect({ dismissed: 3, accepted: 2 }).strength < effect({ dismissed: 3 }).strength)
  const feedback = { app: { followup: { accepted: 10, dismissed: 0, ignored: 0, shown: 10 } } }
  const opened = selectSignals([{ type: 'mention', quote: '你在吗？', strength: 0.5 }], { bundle: 'app', feedback })
  assert.equal(opened.kept.length, 1)
  const closed = selectSignals([{ type: 'mention', quote: '你在吗？', strength: 0.5 }], { bundle: 'app', feedback: {} })
  assert.equal(closed.kept.length, 0)
  assert.equal(effect({ shown: 8 }).strength, baseFx.strength)
})

await check('重置之后恢复默认门槛', async () => {
  const bundle = 'com.alibaba.DingTalkMac'
  const severe = 'TypeError: Cannot read properties of undefined\n    at render (app.js:12:5)'
  const table = {}
  for (let i = 0; i < FEEDBACK.suppressNeg; i++) addCount(table, bundle, 'organize', 'dismissed', '钉钉')
  assert.equal(feedbackNotes(table)[0].text, '钉钉里的「整理」建议你常忽略，已暂停')
  assert.equal(decideJudge({ bundle, text: severe, feedback: table }).call, true)
  for (let i = 0; i < FEEDBACK.suppressNeg; i++) addCount(table, bundle, 'troubleshoot', 'dismissed', '钉钉')
  assert.equal(decideJudge({ bundle, text: severe, feedback: table }).call, false)
  resetFeedback(table, bundle, 'troubleshoot')
  assert.equal(decideJudge({ bundle, text: severe, feedback: table }).call, true)
  assert.equal(effect(rowOf(table, bundle, 'troubleshoot')).strength, effect({}).strength)
  assert.equal(effect(rowOf(table, bundle, 'troubleshoot')).suppressed, false)
  resetFeedback(table, bundle, 'organize')
  assert.deepEqual(feedbackNotes(table), [])
})

const dir = mkdtempSync(join(tmpdir(), 'shiyi-signals-'))
process.env.SHIYI_HOME = join(dir, 'home')
await check('演示模式仍能根据信号确认出建议', async () => {
  const { judgePrompt } = await import('../daemon/agent.mjs')
  const { demoRun } = await import('../bridge/demo-model.mjs')
  const fresh = '下周给王总发竞品对比，待补定价数据。功能差异和交付节奏可以先写清楚，价格等确认后再补进要发出去的稿子。'
  const decision = decideJudge({ bundle: 'com.demo.notes', text: fresh, kind: 'other' })
  assert.equal(decision.call, true)
  assert.equal(decision.via, 'signal')
  const prompt = judgePrompt({ app: '备忘录', kind: 'other', title: '周会纪要', text: fresh, focus: fresh, signals: decision.signals, via: decision.via })
  assert.match(prompt, /确认或否定/)
  assert.match(prompt, /下周给王总发/)
  const text = demoRun(dir, prompt)[0].data.message.content[0].text
  const parsed = JSON.parse(text)
  assert.match(`${parsed.opportunities[0].why} ${parsed.opportunities[0].quote}`, /竞品|王总/)
})
rmSync(dir, { recursive: true, force: true })

console.log(`${passed} checks passed`)
