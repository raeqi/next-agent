// 页面变化门闩：噪声、滚动、防抖、每小时上限、聊天新消息。不调用真实模型。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { charCount, normalizeLine, conversationLines, createChangeGate } from '../daemon/page-change.mjs'

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log('PASS', name) }
const line = (text, x = 0.4, y = 0.4) => ({ text, x, y, conf: 0.95 })
const LONG = '下周给王总发竞品对比，待补定价数据。功能差异和交付节奏可以先写清楚，价格等确认后再补进要发出去的稿子。'
const MORE = '请把联调记录整理进周会纪要，失败的用例单独列出来，不要和已经通过的混在一起写，补上之前先问清楚。'
const BASE = [
  '项目周报已经写完，还差结论和负责人，定价一栏继续空着。',
  '联调记录在桌面文件夹里，失败用例还没有单独摘出来。',
]

function harness(extra = {}) {
  const calls = []
  const caps = []
  const timers = []
  let used = 0
  const gate = createChangeGate({
    minNewChars: () => extra.minNewChars ?? 40,
    stableMs: () => extra.stableMs ?? 4000,
    mayCall: () => used < (extra.budget ?? 20),
    markCalled: () => { used++ },
    onCall: async payload => { calls.push(payload) },
    onCap: slot => { caps.push(slot.app) },
    schedule(fn, ms) {
      const timer = { fn, ms, cleared: false, done: false }
      timers.push(timer)
      return timer
    },
    clear(timer) { if (timer) timer.cleared = true },
  })
  const live = () => timers.filter(t => !t.cleared && !t.done)
  return {
    gate, calls, caps, timers, live,
    async flush() {
      const timer = live().at(-1)
      if (!timer) throw new Error('没有等待中的判断')
      timer.done = true
      await timer.fn()
    },
  }
}
const frame = (bundle, lines, extra = {}) => ({
  bundle, app: extra.app ?? '备忘录', kind: extra.kind ?? 'other', title: extra.title ?? '笔记',
  text: lines.map(l => l.text).join('\n'), lines,
})

await check('规范化去掉时间、日期、未读和纯数字', async () => {
  for (const s of ['14:32', '下午 3:05', '2026-12-17', '12月17日', '99+', '未读 3', '（12）', '3分钟前']) {
    assert.equal(normalizeLine(s), '', s)
  }
  const kept = normalizeLine('预算改成 120 万，下午 3:05 开会')
  assert.match(kept, /预算改成/)
  assert.match(kept, /开会/)
  assert.doesNotMatch(kept, /120|3:05|下午/)
  assert.equal(charCount('下周给王总'), 5)
  assert.ok(charCount(normalizeLine(LONG)) >= 40)
})

await check('会话区忽略左侧列表和顶栏时间', async () => {
  const got = conversationLines([
    line('张三', 0.08, 0.2), line('李四', 0.08, 0.3),
    line('会话里的一条比较长的消息', 0.5, 0.5), line('15:04', 0.7, 0.02),
  ])
  assert.deepEqual(got.map(l => l.text), ['会话里的一条比较长的消息'])
  const near = conversationLines([
    line('张三', 0.06, 0.2), line('李四 3', 0.07, 0.3), line('对方刚发来的一段比较长的话', 0.28, 0.5),
  ])
  assert.deepEqual(near.map(l => l.text), ['对方刚发来的一段比较长的话'])
})

await check('只有时间、未读和数字变化时不调用模型', async () => {
  const h = harness()
  const bundle = 'notes-noise'
  await h.gate.ingest(frame(bundle, BASE.map(line)))
  const noise = h.gate.ingest(frame(bundle, [...BASE.map(line), line('14:32', 0.8, 0.1), line('99+'), line('未读 3'), line('2026-12-17')]))
  assert.equal(noise.action, 'filter')
  assert.equal(noise.reason, 'noise')
  assert.equal(h.live().length, 0)
  assert.equal(h.calls.length, 0)
  const clock = h.gate.ingest(frame(bundle, [...BASE.map(line), line('会议改到 15:30')]))
  assert.equal(clock.reason, 'short')
  assert.equal(h.live().length, 0)
})

await check('滚动只露出已见行时不调用模型', async () => {
  const h = harness()
  const bundle = 'notes-scroll'
  const all = [
    '第一段已经看过的说明，讲的是本周联调进度和还没写完的结论。',
    '第二段已经看过的说明，讲的是桌面上的记录要按失败和通过分开。',
    '第三段已经看过的说明，讲的是定价先空着等确认后再写入对外稿。',
    '第四段已经看过的说明，讲的是负责人还没定所以先不要发出去。',
  ]
  await h.gate.ingest(frame(bundle, all.map(line)))
  const scrolled = h.gate.ingest(frame(bundle, all.slice(1, 3).map(line)))
  assert.equal(scrolled.action, 'filter')
  assert.equal(scrolled.reason, 'scroll')
  assert.equal(h.live().length, 0)
  const jitter = all[2].replace('稿', '搞')
  const shaky = h.gate.ingest(frame(bundle, [all[1], jitter, all[3]].map(line)))
  assert.equal(shaky.action, 'filter')
  assert.equal(h.calls.length, 0)
  assert.equal(h.live().length, 0)
})

await check('真正的新内容在页面稳定后只调用一次', async () => {
  const h = harness()
  const bundle = 'notes-new'
  await h.gate.ingest(frame(bundle, BASE.map(line)))
  const waiting = h.gate.ingest(frame(bundle, [...BASE, LONG].map(line)))
  assert.equal(waiting.action, 'wait')
  assert.equal(h.calls.length, 0)
  assert.equal(h.live().length, 1)
  assert.equal(h.live()[0].ms, 4000)
  const clock = h.gate.ingest(frame(bundle, [...BASE, LONG, '14:41'].map(line)))
  assert.equal(clock.action, 'filter')
  assert.equal(h.live().length, 1, '时间跳动不应把稳定计时清掉')
  const again = h.gate.ingest(frame(bundle, [...BASE, LONG, MORE].map(line)))
  assert.equal(again.action, 'wait')
  assert.equal(h.timers.filter(t => t.cleared).length, 1)
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].focus, /竞品对比/)
  assert.match(h.calls[0].focus, /联调记录/)
  assert.match(h.calls[0].text, /项目周报/)
  assert.equal(h.live().length, 0)
  await h.gate.ingest(frame(bundle, [...BASE, LONG, MORE, '99+'].map(line)))
  assert.equal(h.calls.length, 1)
})

await check('新内容接在旧句子后面时只把多出来的部分交给模型', async () => {
  const h = harness()
  const bundle = 'notes-merge'
  const old = '项目周报已经写完，还差结论和负责人。'
  const added = '另外请把竞品对比里的定价空着，等确认后再写入对外稿件，不要先估一个数，缺的项单独标出来问清楚。'
  await h.gate.ingest(frame(bundle, [line(old)]))
  await h.gate.ingest(frame(bundle, [line(old + added)]))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].focus, /竞品对比/)
  assert.doesNotMatch(h.calls[0].focus, /项目周报已经写完/)
})

await check('凑不满最小字数时不调用，凑够后一次带上', async () => {
  const h = harness()
  const bundle = 'notes-short'
  const a = '请把失败用例单独列成一张表，不要和已通过的混在一起'
  const b = '定价先空着等确认后再写进对外稿件里，缺的数字不要编'
  assert.ok(charCount(normalizeLine(a)) < 40)
  assert.ok(charCount(normalizeLine(a)) + charCount(normalizeLine(b)) >= 40)
  await h.gate.ingest(frame(bundle, BASE.map(line)))
  const short = h.gate.ingest(frame(bundle, [...BASE, a].map(line)))
  assert.equal(short.reason, 'short')
  assert.equal(h.live().length, 0)
  await h.gate.ingest(frame(bundle, [...BASE, a, b].map(line)))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].focus, /失败用例/)
  assert.match(h.calls[0].focus, /定价先空着/)
})

await check('每小时判断次数用完后不再调用模型', async () => {
  const h = harness({ budget: 1 })
  const bundle = 'notes-cap'
  await h.gate.ingest(frame(bundle, BASE.map(line)))
  await h.gate.ingest(frame(bundle, [...BASE, LONG].map(line)))
  await h.flush()
  assert.equal(h.calls.length, 1)
  await h.gate.ingest(frame(bundle, [...BASE, LONG, MORE].map(line)))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.caps.length, 1)
})

await check('聊天只在会话区出现新消息时判断，并带上先前上下文', async () => {
  const h = harness()
  const bundle = 'com.alibaba.DingTalkMac'
  const old = '接口文档昨天对过一遍，目前没有阻塞，可以按原计划继续联调。'
  const side = (text, y) => line(text, 0.08, y)
  const msg = (text, y) => line(text, 0.48, y)
  const base = [side('张三', 0.2), side('李四', 0.28), msg(old, 0.45)]
  await h.gate.ingest(frame(bundle, base, { kind: 'chat', app: '钉钉', title: '张三' }))
  const list = h.gate.ingest(frame(bundle, [
    side('张三 99+', 0.2), side(LONG, 0.36), line('15:04', 0.7, 0.02), msg(old, 0.45),
  ], { kind: 'chat', app: '钉钉', title: '张三' }))
  assert.equal(list.action, 'filter')
  assert.equal(h.live().length, 0, '列表预览、未读和时间不应触发判断')
  await h.gate.ingest(frame(bundle, [
    side('张三', 0.2), side('李四', 0.28), msg(old, 0.4), msg(LONG, 0.62),
  ], { kind: 'chat', app: '钉钉', title: '张三' }))
  assert.equal(h.calls.length, 0)
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].focus, /竞品对比/)
  assert.doesNotMatch(h.calls[0].focus, /张三|99\+/)
  assert.match(h.calls[0].text, /张三/)
  assert.match(h.calls[0].recent, /接口文档/)
  assert.equal(h.calls[0].kind, 'chat')
})

await check('没有侧栏的聊天窗口仍能认出新消息', async () => {
  const h = harness()
  const bundle = 'com.apple.MobileSMS'
  const old = '这是一条已经看过的短信，内容是明天下午前把记录补上并分开失败项。'
  const fresh = '另外请把竞品对比里的定价空着，等确认后再写入对外稿件，不要先估一个数，缺的项单独标出来问清楚。'
  await h.gate.ingest(frame(bundle, [line(old, 0.12, 0.3), line('收到，我先看看', 0.2, 0.42)], { kind: 'chat', app: '信息' }))
  await h.gate.ingest(frame(bundle, [line(old, 0.12, 0.3), line(fresh, 0.18, 0.55)], { kind: 'chat', app: '信息' }))
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].focus, /定价空着/)
})

const dir = mkdtempSync(join(tmpdir(), 'shiyi-page-change-'))
process.env.SHIYI_HOME = join(dir, 'home')
await check('判断次数按小时回收，钉钉算聊天', async () => {
  const { config, state, mayJudge, judged } = await import('../daemon/store.mjs')
  const { appInfo } = await import('../daemon/perceive.mjs')
  assert.equal(appInfo('com.alibaba.DingTalkMac', '钉钉').kind, 'chat')
  assert.equal(appInfo('com.demo.notes', '备忘录').kind, 'other')
  config.judgeBudgetPerHour = 1
  assert.equal(mayJudge(), true)
  judged()
  assert.equal(state.judgeCalls, 1)
  assert.equal(mayJudge(), false)
  state.judgeCallsAt = [Date.now() - 3_600_001]
  assert.equal(mayJudge(), true)
})
rmSync(dir, { recursive: true, force: true })
console.log(`${passed} checks passed`)
