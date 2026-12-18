// 重复排版：同一类动作在几页或几个对象上反复出现，并且有撤销/重做。
// 单次拖动、写正文，都不算。开口还要等停手，拖动过程中绝不说。

export const BEHAVIOR = {
  windowMs: 180_000,       // 只看最近 3 分钟
  pauseMs: 3_000,          // 停手这么久才开口
  slidePauseMs: 400,       // 翻页也算一个自然停顿，先等点击落地
  minRepeats: 3,           // 同一动作至少 3 次
  minTargets: 2,           // 至少跨 2 页，或 2 个对象
  minChurn: 1,             // 窗口里至少一次 ⌘Z 或 ⇧⌘Z
  readGapMs: 4_000,        // 两次读文稿结构的最短间隔
  undoPollMs: 450,         // 原生端轮询撤销菜单的间隔
  positionTolerance: 8,    // 磅。差在这个范围内算同一个位置
}

export const FORMAT_ACTIONS = new Set(['move', 'resize', 'align', 'font-size', 'font', 'format', 'style'])

const ACTION_LABEL = {
  move: '移动', resize: '缩放', align: '对齐', 'font-size': '字号', font: '字体', format: '格式', style: '样式',
}

/** 同一动作已经出现在至少两页或两个对象上，可以记第一版结构。还不到开口。 */
export function isForming(actions = []) {
  const by = new Map()
  for (const a of actions) {
    if (!FORMAT_ACTIONS.has(a?.action)) continue
    const list = by.get(a.action) || []
    list.push(a)
    by.set(a.action, list)
  }
  for (const list of by.values()) {
    if (list.length < 2) continue
    const slides = new Set(list.map(a => a.slide).filter(n => Number.isInteger(n) && n > 0))
    const elements = new Set(list.map(a => a.element).filter(Boolean))
    if (slides.size >= 2 || elements.size >= 2) return true
  }
  return false
}

/**
 * @param {{actions?:object[], undoKeys?:number, redoKeys?:number, now?:number, windowMs?:number}} input
 * @returns {{action:string, count:number, slides:number[], elements:string[], quote:string, strength:number}|null}
 */
export function detectFormatPattern(input = {}) {
  if (!input?.actions) return null
  const now = input.now ?? Date.now()
  const windowMs = input.windowMs ?? BEHAVIOR.windowMs
  const recent = input.actions.filter(a => !a?.at || now - a.at <= windowMs)
  const formatting = recent.filter(a => FORMAT_ACTIONS.has(a.action))
  if (!formatting.length) return null
  const byType = new Map()
  for (const a of formatting) {
    const list = byType.get(a.action) || []
    list.push(a)
    byType.set(a.action, list)
  }
  let action = ''
  let top = []
  for (const [name, list] of byType) {
    if (list.length > top.length) { action = name; top = list }
  }
  if (top.length < BEHAVIOR.minRepeats) return null
  const slides = [...new Set(top.map(a => a.slide).filter(n => Number.isInteger(n) && n > 0))]
  const elements = [...new Set(top.map(a => a.element).filter(Boolean))]
  if (slides.length < BEHAVIOR.minTargets && elements.length < BEHAVIOR.minTargets) return null
  const churn = (input.undoKeys || 0) + (input.redoKeys || 0)
  if (churn < BEHAVIOR.minChurn) return null
  const where = slides.length >= BEHAVIOR.minTargets ? `跨 ${slides.length} 页` : `跨 ${elements.length} 个对象`
  return {
    action, count: top.length, slides, elements,
    quote: `${ACTION_LABEL[action] || action} ×${top.length}，${where}`,
    strength: top.length >= 5 ? 0.9 : 0.84,
  }
}

/** 给信号模块用的检测器。没有行为数据就什么都不返回。 */
export function detectFormatSignal(input = {}) {
  const hit = detectFormatPattern(input.behavior)
  if (!hit?.quote) return []
  return [{ type: 'format', quote: hit.quote, strength: hit.strength }]
}

/** 只在停手、翻页落地、并且没在拖的时候开口。预算不够也不说。 */
export function pauseGate({ now = Date.now(), lastInputAt = 0, dragging = false, slideChangedAt = 0, pauseMs = BEHAVIOR.pauseMs, maySpeak = true } = {}) {
  if (dragging) return { speak: false, reason: 'dragging' }
  const idle = !!lastInputAt && now - lastInputAt >= pauseMs
  const slidePause = !!slideChangedAt
    && now - slideChangedAt >= BEHAVIOR.slidePauseMs
    && now - slideChangedAt < BEHAVIOR.windowMs
    && slideChangedAt >= (lastInputAt || 0) - 50
  if (!idle && !slidePause) return { speak: false, reason: 'active' }
  if (!maySpeak) return { speak: false, reason: 'budget' }
  return { speak: true, reason: idle ? 'idle' : 'slide' }
}

export function rollBuckets(buckets, now, windowMs = BEHAVIOR.windowMs) {
  return (buckets || []).filter(b => now - b.at <= windowMs).slice(-240)
}

export function sumBuckets(buckets) {
  const out = { down: 0, drag: 0, up: 0, undo: 0, redo: 0 }
  for (const b of buckets || []) {
    for (const k of Object.keys(out)) out[k] += Number(b[k]) || 0
  }
  return out
}
