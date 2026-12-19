// 按「应用 × 建议类型」记住你用过、忽略还是没看。
// 否定率用贝叶斯平滑，空记录等于默认门槛；否定多了就抬高门槛，接受则略降。
// 连续否定够多就暂停这一类。行为信号和个人上下文不进这里。

export const OPPORTUNITY_LABEL = {
  followup: '跟进',
  mismatch: '核对',
  reminder: '提醒',
  troubleshoot: '排查',
  assist: '协助',
  organize: '整理',
  workflow: '流程',
  behavior: '行为',
}

export const FEEDBACK = {
  priorNeg: 1,
  priorPos: 4,
  gain: 0.8,
  baseStrength: 0.6,
  baseConfidence: 0.8,
  minStrength: 0.4,
  maxStrength: 0.92,
  minConfidence: 0.62,
  maxConfidence: 0.93,
  suppressNeg: 5,
  suppressRate: 0.75,
  fallbackMinChars: 280,
  fallbackIntervalMs: 30 * 60 * 1000,
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const emptyRow = () => ({ shown: 0, accepted: 0, dismissed: 0, ignored: 0 })

export function rowOf(table, bundle, type) {
  return table?.[bundle]?.[type] ?? emptyRow()
}

export function addCount(table, bundle, type, event, app) {
  if (!bundle || !type || !(event in emptyRow())) return rowOf(table, bundle, type)
  const bag = table[bundle] ?? (table[bundle] = {})
  const row = bag[type] ?? (bag[type] = emptyRow())
  row[event] += 1
  if (app) row.app = app
  return row
}

/** 平滑否定率。(否定 + 1) / (否定 + 接受 + 5)，没有记录时是 0.2。 */
export function dismissalRate(row = {}) {
  const neg = (row.dismissed || 0) + (row.ignored || 0)
  const pos = row.accepted || 0
  return (neg + FEEDBACK.priorNeg) / (neg + pos + FEEDBACK.priorNeg + FEEDBACK.priorPos)
}

export function effect(row = {}) {
  const rate = dismissalRate(row)
  const prior = FEEDBACK.priorNeg / (FEEDBACK.priorNeg + FEEDBACK.priorPos)
  const delta = (rate - prior) * FEEDBACK.gain
  const neg = (row.dismissed || 0) + (row.ignored || 0)
  const pos = row.accepted || 0
  const light = (neg + 1) / (neg + pos + 2)
  return {
    rate, delta,
    suppressed: neg >= FEEDBACK.suppressNeg && pos === 0 && light >= FEEDBACK.suppressRate,
    strength: clamp(FEEDBACK.baseStrength + delta, FEEDBACK.minStrength, FEEDBACK.maxStrength),
    confidence: clamp(FEEDBACK.baseConfidence + delta, FEEDBACK.minConfidence, FEEDBACK.maxConfidence),
  }
}

export function resetFeedback(table, bundle, type) {
  if (!bundle) {
    for (const key of Object.keys(table)) delete table[key]
    return
  }
  if (!table[bundle]) return
  if (type) delete table[bundle][type]
  else delete table[bundle]
  if (table[bundle] && !Object.keys(table[bundle]).length) delete table[bundle]
}

export function feedbackNotes(table) {
  const notes = []
  for (const [bundle, types] of Object.entries(table || {})) {
    for (const [type, row] of Object.entries(types || {})) {
      const fx = effect(row)
      const app = row.app || bundle
      const label = OPPORTUNITY_LABEL[type] || type
      if (fx.suppressed) notes.push({ bundle, type, suppressed: true, text: `${app}里的「${label}」建议你常忽略，已暂停` })
      else if (fx.delta >= 0.15) notes.push({ bundle, type, suppressed: false, text: `${app}里的「${label}」你忽略得比较多，我会更少提起` })
      else if (fx.delta <= -0.05) notes.push({ bundle, type, suppressed: false, text: `${app}里的「${label}」你比较常用，我会更积极一点` })
    }
  }
  return notes
}
