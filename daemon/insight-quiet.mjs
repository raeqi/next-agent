// 没开口的观察收成「过去一小时」一条汇总。逐条记录只留给技术细节，并且有上限。
export const HOUR = 3600_000
export const QUIET_LOG_CAP = 40

const KINDS = ['filtered', 'unsignaled', 'judged', 'capped']

export function blankQuiet() {
  return { buckets: {}, log: [] }
}

function prune(quiet, now) {
  const oldest = Math.floor((now - HOUR) / 60000)
  for (const key of Object.keys(quiet.buckets)) if (Number(key) < oldest) delete quiet.buckets[key]
  quiet.log = quiet.log.filter(entry => now - entry.t <= HOUR)
  if (quiet.log.length > QUIET_LOG_CAP) quiet.log.splice(0, quiet.log.length - QUIET_LOG_CAP)
}

/** 同一分钟、同一个应用累加。汇总始终按这些计数，不按被截断的逐条日志。 */
export function noteQuiet(quiet, event) {
  const now = event.now ?? Date.now()
  const app = event.app || '未知'
  quiet.buckets ??= {}
  quiet.log ??= []
  const key = String(Math.floor(now / 60000))
  const bucket = quiet.buckets[key] ??= { apps: {} }
  const row = bucket.apps[app] ??= { filtered: 0, unsignaled: 0, judged: 0, capped: 0 }
  if (KINDS.includes(event.kind)) row[event.kind] += 1
  quiet.log.push({
    t: now, at: event.at || '', app, kind: event.kind,
    text: event.text || '', layer: event.layer || '', signals: event.signals || '',
  })
  prune(quiet, now)
  return quiet
}

function addRow(total, row) {
  for (const kind of KINDS) total[kind] += row[kind] || 0
}

function bits(row) {
  const parts = []
  if (row.filtered) parts.push(`本地过滤 ${row.filtered} 次`)
  if (row.unsignaled) parts.push(`没有明确信号 ${row.unsignaled} 次`)
  if (row.judged) parts.push(`问了模型 ${row.judged} 次`)
  if (row.capped) parts.push(`已达上限 ${row.capped} 次`)
  return parts
}

export function summaryText(total, names) {
  const changes = KINDS.reduce((n, kind) => n + (total[kind] || 0), 0)
  if (!changes || !names.length) return ''
  let text = `过去一小时在 ${names.join('、')}看到 ${changes} 次变化`
  if (total.filtered) text += `，本地过滤 ${total.filtered} 次`
  if (total.unsignaled) text += `，没有明确信号 ${total.unsignaled} 次`
  if (total.judged) text += `，问了模型 ${total.judged} 次，都没发现值得说的`
  else if (!total.capped) text += '，没有调用模型'
  if (total.capped) text += '，这一小时的判断已达上限'
  return text
}

export function appLine(app, row) {
  const changes = KINDS.reduce((n, kind) => n + (row[kind] || 0), 0)
  const rest = bits(row)
  return `看到 ${changes} 次${rest.length ? '，' + rest.join('，') : ''}`
}

/** 过去一小时的一条汇总。没有安静观察时返回 null。 */
export function summarizeQuiet(quiet, now = Date.now()) {
  if (!quiet?.buckets) return null
  prune(quiet, now)
  const byApp = new Map()
  const oldest = Math.floor((now - HOUR) / 60000)
  for (const [key, bucket] of Object.entries(quiet.buckets)) {
    if (Number(key) < oldest) continue
    for (const [app, row] of Object.entries(bucket.apps || {})) {
      const total = byApp.get(app) ?? { filtered: 0, unsignaled: 0, judged: 0, capped: 0 }
      addRow(total, row)
      byApp.set(app, total)
    }
  }
  const rows = [...byApp.entries()]
    .map(([app, row]) => ({ app, ...row, changes: KINDS.reduce((n, kind) => n + (row[kind] || 0), 0) }))
    .filter(row => row.changes > 0)
    .sort((a, b) => b.changes - a.changes || a.app.localeCompare(b.app, 'zh'))
  if (!rows.length) return null
  const total = { filtered: 0, unsignaled: 0, judged: 0, capped: 0 }
  for (const row of rows) addRow(total, row)
  const changes = KINDS.reduce((n, kind) => n + total[kind], 0)
  return {
    ...total,
    changes,
    text: summaryText(total, rows.map(row => row.app)),
    byApp: rows.map(row => ({ app: row.app, ...row, line: `${row.app}：${appLine(row.app, row)}` })),
  }
}
