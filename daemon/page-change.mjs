// 页面变化的本地门闩：先去掉噪声、算出真正的新文字，再决定要不要叫模型。
// 滚动带回的旧行、时间、未读角标和过短碎片不叫模型。够长的新内容要等页面稳定。
// urgent 让明确信号不必凑满字数。admit 可以在调用前否决（没有信号就不叫模型）。

const NOISE_LINE = /^(未读|已读|新消息|条新消息|回复|转发|置顶)$/

export function charCount(s) {
  return [...String(s ?? '').replace(/\s+/g, '')].length
}

/** 去掉时间、日期、纯数字、未读角标，便于比较「有没有新意思」。 */
export function normalizeLine(raw) {
  let s = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  s = s.replace(/\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?/g, ' ')
  s = s.replace(/\d{1,2}\s*月\s*\d{1,2}\s*日/g, ' ')
  s = s.replace(/(上午|下午|晚上|凌晨|中午|am|pm)?\s*\d{1,2}\s*[:：]\s*\d{2}(\s*[:：]\s*\d{2})?/gi, ' ')
  s = s.replace(/\d+\s*(秒钟|秒|分钟|分|小时|天|周|个月)前/g, ' ')
  s = s.replace(/刚刚|刚才|昨天|今天|明天|前天|星期[一二三四五六日天]/g, '')
  s = s.replace(/未读\s*\d+\s*[+＋]?/g, ' ')
  s = s.replace(/\d+\s*[+＋]?\s*条\s*(未读|新消息|消息)/g, ' ')
  s = s.replace(/[（(\[]\s*\d+\s*[+＋]?\s*[)）\]]/g, ' ')
  s = s.replace(/\d+\s*[+＋]/g, ' ')
  s = s.replace(/(?<![\p{L}\p{N}])\d{1,6}(?![\p{L}\p{N}])/gu, ' ')
  return s.replace(/\s+/g, ' ').trim()
}

export function isMeaningfulLine(s) {
  if (!s || NOISE_LINE.test(s)) return false
  const chars = [...s]
  if (chars.length < 2) return false
  const cjk = chars.filter(ch => /\p{Script=Han}/u.test(ch)).length
  return cjk > 0 || chars.length >= 4
}

/** 聊天窗口：左右栏之间有明显空隙时只看右侧会话，忽略列表、角标和顶底边条。 */
export function conversationLines(lines) {
  const body = lines.filter(l => {
    const y = Number.isFinite(l.y) ? l.y : 0.5
    return y > 0.06 && y < 0.93
  })
  const pool = body.length ? body : lines
  const xOf = l => (Number.isFinite(l.x) ? l.x : 0.5)
  const xs = [...new Set(pool.map(xOf))].sort((a, b) => a - b)
  let split = null
  let gap = 0.12
  for (let i = 0; i < xs.length - 1; i++) {
    const d = xs[i + 1] - xs[i]
    const mid = (xs[i] + xs[i + 1]) / 2
    if (d > gap && mid < 0.55 && xs[i] < 0.4) { gap = d; split = mid }
  }
  if (split == null) return pool
  const right = pool.filter(l => xOf(l) >= split)
  const left = pool.filter(l => xOf(l) < split)
  return left.length >= 2 && right.length >= 1 ? right : pool
}

function segments(line) {
  return line.split(/[，。！？；、,.!?;：:]/).map(s => s.trim()).filter(s => s.length >= 6)
}

function withinEdits(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] : 1 + Math.min(prev[j - 1], prev[j], cur[j - 1])
      if (cur[j] < best) best = cur[j]
    }
    if (best > max) return false
    prev = cur
  }
  return prev[b.length] <= max
}

function remember(slot, line) {
  if (!line || slot.seen.has(line)) return
  slot.seen.add(line)
  slot.order.push(line)
  const bucket = slot.byLen.get(line.length) ?? []
  bucket.push(line)
  slot.byLen.set(line.length, bucket)
  for (const seg of segments(line)) slot.segs.add(seg)
  if (slot.order.length <= 500) return
  const old = slot.order.shift()
  slot.seen.delete(old)
  const b = slot.byLen.get(old.length)
  const i = b?.indexOf(old) ?? -1
  if (i >= 0) b.splice(i, 1)
}

function jitterOf(line, slot) {
  if (line.length < 12) return false
  for (let len = line.length - 2; len <= line.length + 2; len++) {
    for (const old of slot.byLen.get(len) ?? []) {
      if (slot.seen.has(old) && withinEdits(line, old, 2)) return true
    }
  }
  return false
}

/** 相对已见内容，这一行真正多出来的部分。滚动、拆行和一两字识别抖动都算没有。 */
function novelPart(norm, slot) {
  if (!norm || slot.seen.has(norm) || jitterOf(norm, slot)) return ''
  for (const old of slot.seen) {
    if (old.length >= 12 && norm.length >= 12 && old.includes(norm) && norm.length / old.length >= 0.6) return ''
  }
  let rest = norm
  const known = [...slot.seen].filter(old => old.length >= 8).sort((a, b) => b.length - a.length)
  for (const old of known) if (rest.includes(old)) rest = rest.split(old).join(' ')
  rest = normalizeLine(rest)
  if (!isMeaningfulLine(rest) || slot.seen.has(rest) || jitterOf(rest, slot)) return ''
  const parts = segments(rest)
  if (parts.length && parts.every(s => slot.segs.has(s) || slot.seen.has(s))) return ''
  return rest
}

function rawLines(frame) {
  const src = frame.lines?.length
    ? frame.lines
    : String(frame.text ?? '').split('\n').map((text, i) => ({ text, x: 0.5, y: 0.15 + i * 0.03, conf: 1 }))
  return src
    .filter(l => l && (l.conf ?? 0) >= 0.3 && String(l.text ?? '').trim().length > 1)
    .sort((a, b) => (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0))
}

function candidates(frame) {
  const scoped = frame.kind === 'chat' ? conversationLines(rawLines(frame)) : rawLines(frame)
  const out = []
  const seen = new Set()
  for (const line of scoped) {
    const original = String(line.text).trim()
    const norm = normalizeLine(original)
    if (!isMeaningfulLine(norm) || seen.has(norm)) continue
    seen.add(norm)
    out.push({ original, norm })
  }
  return out
}

function blankSlot() {
  return { seen: new Set(), segs: new Set(), byLen: new Map(), order: [], recent: [], pending: [], timer: null, viewportKey: '', ready: false }
}

/**
 * 每个应用一份记忆。ingest 立刻返回；真正调用在页面稳定之后。
 * onCall 收到的 focus 是新文字，text 是整页，recent 是先前几行。
 * urgent(text, slot) 为真时，不够最小字数也会等稳定后交给 admit。
 * admit(payload) 返回 {call:false} 时记一次跳过，不占判断次数。
 */
export function createChangeGate(opts = {}) {
  const slots = new Map()
  const minNewChars = () => opts.minNewChars?.() ?? 40
  const stableMs = () => opts.stableMs?.() ?? 4000
  const canObserve = opts.canObserve ?? (() => true)
  const mayCall = opts.mayCall ?? (() => true)
  const markCalled = opts.markCalled ?? (() => {})
  const schedule = opts.schedule ?? setTimeout
  const clear = opts.clear ?? clearTimeout

  function arm(slot) {
    if (slot.timer) clear(slot.timer)
    const handle = schedule(() => {
      if (slot.timer !== handle) return
      slot.timer = null
      return fire(slot)
    }, stableMs())
    slot.timer = handle
  }

  function absorb(slot, batch) {
    slot.pending = slot.pending.filter(p => !batch.includes(p))
    for (const p of batch) {
      remember(slot, p.full)
      if (p.piece !== p.full) remember(slot, p.piece)
    }
    slot.recent = [...slot.recent, ...batch.map(p => p.text)].slice(-40)
  }

  async function fire(slot) {
    const batch = slot.pending.slice()
    const body = batch.map(p => p.text).join('\n')
    if (charCount(batch.map(p => p.piece).join('')) < minNewChars() && !opts.urgent?.(body, slot)) return
    if (!canObserve(slot)) return
    const payload = {
      bundle: slot.bundle, app: slot.app, kind: slot.kind, title: slot.title,
      text: slot.text, focus: body, fields: slot.fields || [],
      recent: slot.recent.slice(-8).join('\n').slice(-2000),
    }
    const decision = opts.admit?.(payload) ?? { call: true }
    if (!decision.call) { absorb(slot, batch); opts.onSkip?.(decision, slot); return }
    if (!mayCall()) { opts.onCap?.(slot); absorb(slot, batch); return }
    absorb(slot, batch)
    markCalled()
    try { await opts.onCall?.({ ...payload, ...decision }) }
    catch (err) { opts.onError?.(err) }
  }

  function ingest(frame) {
    const slot = slots.get(frame.bundle) ?? blankSlot()
    slots.set(frame.bundle, slot)
    Object.assign(slot, { bundle: frame.bundle, app: frame.app, kind: frame.kind, title: frame.title, text: frame.text, fields: frame.fields || [] })
    const current = candidates(frame)
    const key = current.map(l => l.norm).join('\n')
    if (!slot.ready) {
      if (!current.length) return { action: 'filter', reason: 'noise' }
      for (const line of current) remember(slot, line.norm)
      slot.recent = current.map(l => l.original)
      slot.viewportKey = key
      slot.ready = true
      return { action: 'baseline' }
    }
    const fresh = []
    for (const line of current) {
      const piece = novelPart(line.norm, slot)
      if (!piece) continue
      if (slot.pending.some(p => p.full === line.norm || p.piece === piece)) continue
      fresh.push({ text: piece === line.norm ? line.original : piece, full: line.norm, piece })
    }
    const scrolled = key !== slot.viewportKey && !fresh.length && current.length > 0
    slot.viewportKey = key
    if (!fresh.length) return { action: 'filter', reason: scrolled ? 'scroll' : 'noise' }
    slot.pending.push(...fresh)
    const body = slot.pending.map(p => p.text).join('\n')
    if (charCount(slot.pending.map(p => p.piece).join('')) < minNewChars() && !opts.urgent?.(body, slot)) return { action: 'filter', reason: 'short' }
    arm(slot)
    return { action: 'wait' }
  }

  return { ingest }
}
