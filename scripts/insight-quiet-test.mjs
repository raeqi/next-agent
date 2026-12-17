// 没开口的观察收成一条汇总，逐条记录有上限。不启动后台。
import assert from 'node:assert/strict'
import { HOUR, QUIET_LOG_CAP, blankQuiet, noteQuiet, summarizeQuiet, summaryText } from '../daemon/insight-quiet.mjs'

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log('PASS', name) }
const at = (quiet, now, app, kind) => noteQuiet(quiet, { now, at: '12:00', app, kind, text: kind, layer: '本地过滤' })

check('一小时汇总用用户能读的句子，并且按应用展开', () => {
  const quiet = blankQuiet()
  const now = 1_700_000_000_000
  for (let i = 0; i < 70; i++) at(quiet, now, 'ChatGPT', 'filtered')
  for (let i = 0; i < 10; i++) at(quiet, now, 'ChatGPT', 'judged')
  for (let i = 0; i < 40; i++) at(quiet, now, '钉钉', 'filtered')
  const summary = summarizeQuiet(quiet, now)
  assert.equal(summary.text, '过去一小时在 ChatGPT、钉钉看到 120 次变化，本地过滤 110 次，问了模型 10 次，都没发现值得说的')
  assert.equal(summary.changes, 120)
  assert.deepEqual(summary.byApp.map(row => row.line), [
    'ChatGPT：看到 80 次，本地过滤 70 次，问了模型 10 次',
    '钉钉：看到 40 次，本地过滤 40 次',
  ])
  assert.equal(summarizeQuiet(quiet, now).text, summary.text)
})

check('只有本地过滤时说明没有调用模型', () => {
  const quiet = blankQuiet()
  const now = 1_700_000_000_000
  at(quiet, now, '备忘录', 'filtered')
  at(quiet, now, '备忘录', 'filtered')
  at(quiet, now, '备忘录', 'unsignaled')
  const summary = summarizeQuiet(quiet, now)
  assert.equal(summary.text, '过去一小时在 备忘录看到 3 次变化，本地过滤 2 次，没有明确信号 1 次，没有调用模型')
  assert.equal(summary.byApp.length, 1)
})

check('判断到上限时写进同一条汇总', () => {
  const quiet = blankQuiet()
  const now = 1_700_000_000_000
  at(quiet, now, '备忘录', 'filtered')
  at(quiet, now, '备忘录', 'capped')
  assert.match(summarizeQuiet(quiet, now).text, /本地过滤 1 次，这一小时的判断已达上限/)
  assert.equal(summaryText({ filtered: 0, unsignaled: 0, judged: 0, capped: 0 }, []), '')
})

check('超过一小时的观察退出汇总', () => {
  const quiet = blankQuiet()
  const now = 1_700_000_000_000
  at(quiet, now - HOUR - 60_000, '钉钉', 'filtered')
  at(quiet, now, '备忘录', 'judged')
  const summary = summarizeQuiet(quiet, now)
  assert.equal(summary.changes, 1)
  assert.equal(summary.judged, 1)
  assert.match(summary.text, /备忘录/)
  assert.doesNotMatch(summary.text, /钉钉/)
  assert.equal(quiet.log.length, 1)
})

check('逐条忽略记录有上限，计数仍按分钟累计', () => {
  const quiet = blankQuiet()
  const now = 1_700_000_000_000
  for (let i = 0; i < QUIET_LOG_CAP + 10; i++) at(quiet, now, '钉钉', 'filtered')
  assert.equal(quiet.log.length, QUIET_LOG_CAP)
  assert.equal(summarizeQuiet(quiet, now).filtered, QUIET_LOG_CAP + 10)
  assert.equal(quiet.log[0].text, 'filtered')
  assert.equal(quiet.log.at(-1).app, '钉钉')
})

console.log(`${passed} checks passed`)
