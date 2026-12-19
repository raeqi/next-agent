// 跨软件的行为信号：只看滚动时间窗里的安全事件，不绑定应用名或文件格式。
// 单次拖动、正常打字、偶尔复制，都不算。开口还要等停手，拖动过程中绝不说。

export const BEHAVIOR = {
  windowMs: 180_000,          // 只看最近 3 分钟
  pauseMs: 3_000,             // 停手这么久才开口
  boundaryPauseMs: 400,       // 切窗口 / 切页面也算一个自然停顿
  pingPongMs: 45_000,         // 来回切换要落在这么短的时间里
  pingPongSwitches: 4,        // A↔B↔A↔B 至少 4 次切换
  copyPasteMin: 3,            // 连续复制粘贴至少 3 轮
  frictionDrags: 18,          // 同一窗口拖动事件次数
  frictionClicks: 10,         // 同一窗口点击次数
  frictionUndo: 3,            // 同类撤销动作至少 3 次
  clipboardChanges: 4,        // 剪贴板文本至少变这么多次
  clipboardClip: 240,         // 单条剪贴板片段最长
  readGapMs: 4_000,           // 两次按需取证的最短间隔
  undoPollMs: 450,            // 原生端轮询撤销菜单的间隔
}

const TRIGGER_LABEL = {
  pingpong: '跨窗口搬运',
  friction: '重复微调',
  clipboard: '剪贴板批处理',
}

export function contextId({ bundle = '', title = '', path = '' } = {}) {
  if (path) return `path:${path}`
  const win = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (bundle && win) return `win:${bundle}:${win}`
  if (bundle) return `app:${bundle}`
  return ''
}

function recent(list, now, windowMs) {
  return (list || []).filter(item => !item?.at || now - item.at <= windowMs)
}

function identity(item) {
  return contextId(item) || String(item?.bundle || '')
}

/** A↔B↔A↔B，或短时间里连续 ⌘C / ⌘V。 */
export function detectPingPong({ switches = [], copies = 0, pastes = 0, now = Date.now(), windowMs = BEHAVIOR.pingPongMs } = {}) {
  const seq = recent(switches, now, windowMs).map(identity).filter(Boolean)
  let flips = 0
  const pair = new Set()
  for (let i = 1; i < seq.length; i++) {
    if (seq[i] === seq[i - 1]) continue
    flips += 1
    pair.add(seq[i - 1])
    pair.add(seq[i])
  }
  const ping = flips >= BEHAVIOR.pingPongSwitches && pair.size === 2
  const loop = copies >= BEHAVIOR.copyPasteMin && pastes >= BEHAVIOR.copyPasteMin
  if (!ping && !loop) return null
  const quote = ping && loop
    ? `两个窗口间来回 ${flips} 次，并连续复制粘贴 ${Math.min(copies, pastes)} 轮`
    : ping
      ? `两个窗口间来回切换 ${flips} 次`
      : `连续复制粘贴 ${Math.min(copies, pastes)} 轮`
  return {
    type: 'pingpong',
    quote,
    strength: ping && loop ? 0.92 : ping ? 0.86 : 0.84,
    flips, copies, pastes, contexts: [...pair],
  }
}

/** 同一窗口高频拖拽/点击，或撤销菜单里反复出现同类动作。 */
export function detectFriction({
  counts = {}, actions = [], now = Date.now(), windowMs = BEHAVIOR.windowMs, context = '',
} = {}) {
  const recentActions = recent(actions, now, windowMs)
  const by = new Map()
  for (const a of recentActions) {
    if (!a?.action || a.action === 'typing') continue
    const list = by.get(a.action) || []
    list.push(a)
    by.set(a.action, list)
  }
  let topAction = ''
  let top = []
  for (const [name, list] of by) {
    if (list.length > top.length) { topAction = name; top = list }
  }
  const churn = (counts.undo || 0) + (counts.redo || 0)
  const undoHit = top.length >= BEHAVIOR.frictionUndo && churn >= 2
  const dragHit = (counts.drag || 0) >= BEHAVIOR.frictionDrags && (counts.up || 0) >= 4
  const clickHit = (counts.down || 0) >= BEHAVIOR.frictionClicks && (counts.up || 0) >= BEHAVIOR.frictionClicks && (counts.drag || 0) < BEHAVIOR.frictionDrags
  if (!undoHit && !dragHit && !clickHit) return null
  const bits = []
  if (undoHit) bits.push(`撤销「${topAction}」×${top.length}`)
  if (dragHit) bits.push(`同一窗口拖动 ${counts.drag} 次`)
  if (clickHit) bits.push(`同一窗口点击 ${counts.down} 次`)
  return {
    type: 'friction',
    quote: bits.join('，'),
    strength: undoHit && (dragHit || clickHit) ? 0.9 : 0.84,
    action: topAction, undoCount: top.length, context,
  }
}

function fingerprint(text) {
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  const lines = String(text || '').split(/\n/).filter(Boolean).length
  const digits = (line.match(/\d/g) || []).length
  const seps = (line.match(/[,，\t|;；]/g) || []).length
  return `${Math.min(8, lines)}:${Math.min(6, Math.floor(line.length / 24))}:${Math.min(6, seps)}:${digits > 8 ? 1 : 0}`
}

/** 短时间里剪贴板多次变化，并且片段呈现重复结构。 */
export function detectClipboardBatch({ clips = [], now = Date.now(), windowMs = BEHAVIOR.windowMs } = {}) {
  const recentClips = recent(clips, now, windowMs).filter(c => c?.text)
  if (recentClips.length < BEHAVIOR.clipboardChanges) return null
  const prints = recentClips.map(c => fingerprint(c.text))
  const groups = new Map()
  for (const p of prints) groups.set(p, (groups.get(p) || 0) + 1)
  let best = 0
  for (const n of groups.values()) if (n > best) best = n
  const unique = new Set(recentClips.map(c => c.text)).size
  if (best < 3 && unique < BEHAVIOR.clipboardChanges) return null
  if (best < 3) return null
  return {
    type: 'clipboard',
    quote: `剪贴板连续变化 ${recentClips.length} 次，其中 ${best} 条结构相近`,
    strength: best >= 5 ? 0.9 : 0.85,
    changes: recentClips.length, similar: best,
  }
}

export function detectBehaviorPattern(input = {}) {
  const now = input.now ?? Date.now()
  const hits = [
    detectPingPong({ ...input, now }),
    detectFriction({ ...input, now }),
    detectClipboardBatch({ ...input, now }),
  ].filter(Boolean)
  hits.sort((a, b) => b.strength - a.strength)
  return hits[0] || null
}

/** 给信号模块用的检测器。没有行为数据就什么都不返回。 */
export function detectBehaviorSignal(input = {}) {
  const hit = detectBehaviorPattern(input.behavior)
  if (!hit?.quote) return []
  return [{ type: 'behavior', quote: hit.quote, strength: hit.strength, trigger: hit.type }]
}

export function triggerLabel(type) {
  return TRIGGER_LABEL[type] || '重复操作'
}

/** 只在停手、切窗口落地、并且没在拖的时候开口。预算不够也不说。 */
export function pauseGate({
  now = Date.now(), lastInputAt = 0, dragging = false, boundaryAt = 0,
  pauseMs = BEHAVIOR.pauseMs, maySpeak = true,
} = {}) {
  if (dragging) return { speak: false, reason: 'dragging' }
  const idle = !!lastInputAt && now - lastInputAt >= pauseMs
  const boundary = !!boundaryAt
    && now - boundaryAt >= BEHAVIOR.boundaryPauseMs
    && now - boundaryAt < BEHAVIOR.windowMs
    && boundaryAt >= (lastInputAt || 0) - 50
  if (!idle && !boundary) return { speak: false, reason: 'active' }
  if (!maySpeak) return { speak: false, reason: 'budget' }
  return { speak: true, reason: idle ? 'idle' : 'boundary' }
}

export function rollBuckets(buckets, now, windowMs = BEHAVIOR.windowMs) {
  return (buckets || []).filter(b => now - b.at <= windowMs).slice(-240)
}

export function sumBuckets(buckets) {
  const out = { down: 0, drag: 0, up: 0, undo: 0, redo: 0, copy: 0, paste: 0 }
  for (const b of buckets || []) {
    for (const k of Object.keys(out)) out[k] += Number(b[k]) || 0
  }
  return out
}

export function rollEvents(list, now, windowMs = BEHAVIOR.windowMs, cap = 80) {
  return (list || []).filter(item => now - (item.at || 0) <= windowMs).slice(-cap)
}
