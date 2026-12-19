// 显式信号：先在新文字里找值得确认的线索，再决定要不要叫模型。
// 检测器都是纯函数，返回 {type, quote, strength}。
// 行为信号从行为模块接进来：跨软件的重复操作走 behavior。
// 门闩不用改，个人任务和材料上下文以后同样推进 DETECTORS。
import { charCount } from './page-change.mjs'
import { FEEDBACK, effect, rowOf } from './feedback.mjs'
import { detectBehaviorSignal } from './behavior-pattern.mjs'

export const SIGNAL_LABEL = {
  error: '报错',
  mention: '点名',
  deadline: '时间',
  form: '表单',
  behavior: '行为',
}

export const SIGNAL_OPPORTUNITY = {
  error: 'troubleshoot',
  mention: 'followup',
  deadline: 'reminder',
  form: 'assist',
  behavior: 'behavior',
}

const DETECTORS = [detectErrors, detectMentions, detectDeadlines, detectForms, detectBehaviorSignal]

export function detectSignals(input = {}) {
  const out = []
  for (const detect of DETECTORS) {
    for (const signal of detect(input) || []) {
      if (signal?.type && signal.quote && signal.strength > 0) out.push(signal)
    }
  }
  return out.sort((a, b) => b.strength - a.strength)
}

function linesOf(text) {
  return String(text ?? '').split(/\n/).map(s => s.trim()).filter(Boolean)
}

function clip(line) {
  const s = String(line ?? '').replace(/\s+/g, ' ').trim()
  return s.length > 80 ? `${s.slice(0, 79)}…` : s
}

function lineOf(text, index) {
  const start = text.lastIndexOf('\n', Math.max(0, index - 1)) + 1
  const end = text.indexOf('\n', index)
  return clip(text.slice(start, end < 0 ? text.length : end))
}

function strongest(text, rules) {
  let best = null
  for (const rule of rules) {
    const found = new RegExp(rule.re.source, rule.re.flags).exec(text)
    if (!found) continue
    if (!best || rule.strength > best.strength) best = { strength: rule.strength, index: found.index }
  }
  if (!best) return []
  const quote = lineOf(text, best.index)
  return quote ? [{ quote, strength: best.strength }] : []
}

function scrubNegation(text) {
  return String(text)
    .replace(/(?:没有|并未|未发现|未出现|未|不|避免)(?:报错|异常|错误|崩溃|失败)/g, '')
    .replace(/(?:没有|并未|未|不|避免)失败/g, '')
    .replace(/\b(?:not|never|didn't|did not|hasn't|has not|without|no)\s+(?:errors?|exceptions?|fail(?:ed|ure|ures)?)\b/gi, '')
}

function detectErrors({ text = '' }) {
  const hit = strongest(scrubNegation(text), [
    { re: /Traceback \(most recent call last\)/, strength: 0.94 },
    { re: /^\s*at\s+\S.+\([^()\n]+:\d+:\d+\)/m, strength: 0.92 },
    { re: /\b(?:[A-Z][\w.]*)?(?:Error|Exception)\b/, strength: 0.92 },
    { re: /\b(?:error|exception)s?\b/i, strength: 0.8 },
    { re: /报错|崩溃|无法继续/, strength: 0.86 },
    { re: /(?:构建|编译|测试|安装|部署|打包|发布).{0,8}失败/, strength: 0.86 },
    { re: /\b(?:build|compile|tests?|deploy|install)\b[\s\S]{0,24}\b(?:failed|failure)\b/i, strength: 0.86 },
    { re: /\bHTTP\/\d(?:\.\d)?\s+[45]\d\d\b/i, strength: 0.86 },
    { re: /\bHTTP\s+[45]\d\d\b/i, strength: 0.86 },
    { re: /(?:返回|状态码|错误码|status(?:\s*code)?)\s*[:：]?\s*[45]\d\d\b/i, strength: 0.84 },
    { re: /\b[45]\d\d\s+(?:Not Found|Bad Request|Unauthorized|Forbidden|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i, strength: 0.86 },
    { re: /\b(?:FATAL|PANIC|segfault)\b/i, strength: 0.9 },
    { re: /失败/, strength: 0.74 },
    { re: /\bfail(?:ed|ure|ures)\b/i, strength: 0.74 },
    { re: /异常/, strength: 0.72 },
  ])
  return hit.map(s => ({ type: 'error', ...s }))
}

function usableNames(names) {
  return [...new Set((names || []).map(s => String(s).trim()).filter(Boolean))].filter(name => {
    const latin = /^[\w.-]+$/.test(name)
    return latin ? name.length >= 3 : [...name].length >= 2
  })
}

function mentionsName(line, name) {
  let from = 0
  while (from < line.length) {
    const at = line.indexOf(name, from)
    if (at < 0) return false
    const before = at === 0 ? '' : line[at - 1]
    const after = line[at + name.length] || ''
    const edged = !before || /[\s@＠,，:：(（\[【]/.test(before)
    const named = !after || /[\s,，:：?？!！。、)）\]】]/.test(after)
    if (edged && named && after !== '的') return true
    from = at + name.length
  }
  return false
}

function detectMentions({ text = '', kind = 'other', names = [] }) {
  const aliases = usableNames(names)
  let best = null
  const keep = (strength, quote) => {
    if (!quote) return
    if (!best || strength > best.strength) best = { type: 'mention', strength, quote: clip(quote) }
  }
  for (const line of linesOf(text)) {
    if (/(?:^|[\s(（])[@＠](?:me|我)(?![\w])/i.test(line)) keep(0.9, line)
    for (const name of aliases) {
      if (line.includes(`@${name}`) || line.includes(`＠${name}`)) keep(0.9, line)
      else if (mentionsName(line, name)) keep(/[?？]/.test(line) ? 0.84 : 0.8, line)
    }
    if (kind === 'chat' && /[?？]/.test(line) && (/(你|您)/.test(line) || /\byou\b/i.test(line))) keep(0.74, line)
  }
  return best ? [best] : []
}

function detectDeadlines({ text = '' }) {
  const hit = strongest(String(text), [
    { re: /截止|到期|限期|(?<!修)改到|改期|延期|推迟|提前到|提前至/, strength: 0.88 },
    { re: /\b(?:due|overdue|deadline)\b/i, strength: 0.88 },
    { re: /\b(?:reschedul\w*|postpon\w*|moved to|pushed to)\b/i, strength: 0.88 },
    { re: /(?:会议|例会|站会|开会|评审).{0,16}(?:\d{1,2}\s*[:：]\s*\d{2}|上午|下午|今晚|明早|明天|今天)/, strength: 0.84 },
    { re: /\d{1,2}\s*[:：]\s*\d{2}.{0,10}(?:开会|会议|例会|meeting)/i, strength: 0.84 },
    { re: /\bmeeting\b[\s\S]{0,40}(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?|tomorrow|today|monday|tuesday|wednesday|thursday|friday)/i, strength: 0.84 },
    { re: /\b(?:by|before)\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/i, strength: 0.84 },
    { re: /\b(?:by|before)\s+(?:tomorrow|tonight|today|eod|eow)\b/i, strength: 0.8 },
    { re: /(?:周|星期)[一二三四五六日天](?:之前|以前|前|内)/, strength: 0.8 },
    { re: /\d{1,2}\s*月\s*\d{1,2}\s*日\s*(?:之前|以前|前|截止)/, strength: 0.8 },
    { re: /(?:今天|明天|后天|大后天|下周|下个月)(?:之内|之前|以前|前|内)?[^的。\n]{0,8}?(?:交给|发给|提交|开会|截止|完成|(?<!修)改到|发|给)/, strength: 0.72 },
  ])
  return hit.map(s => ({ type: 'deadline', ...s }))
}

const INPUT_ROLE = /textfield|textarea|combobox|searchfield/i
const SKIP_ROLE = /secure|password|button|check|radio|static|image|list|menu/i

function isInput(field) {
  const role = String(field?.role || '')
  if (SKIP_ROLE.test(role)) return false
  if (INPUT_ROLE.test(role)) return true
  return !role && !!(field?.title || field?.label)
}

function isRequired(field) {
  if (field?.required === true) return true
  return /[*＊]|必填|required/i.test(`${field?.title || ''}${field?.label || ''}`)
}

function hasValue(field) {
  const value = String(field?.value ?? '').trim()
  return !!value && !/^(?:请输入|请填写|未填写|placeholder)$/i.test(value)
}

function detectForms({ text = '', fields = [] }) {
  if (fields?.length) {
    const inputs = fields.filter(isInput)
    const filled = inputs.filter(hasValue)
    const empty = inputs.filter(field => isRequired(field) && !hasValue(field))
    if (!filled.length || !empty.length) return []
    const names = empty.map(field => clip(field.title || field.label || '必填项')).slice(0, 3)
    return [{ type: 'form', quote: `${names.join('、')}还空着`, strength: 0.9 }]
  }
  const empty = []
  const filled = []
  for (const line of linesOf(text)) {
    if (line.length > 24) continue
    if (/[*＊]\s*[:：]?\s*(?:请输入|请填写|未填写|_{2,})?$/.test(line) || /^.{1,16}[（(](?:必填|required)[)）]\s*[:：]?\s*(?:请输入|请填写|未填写|_{2,})?$/i.test(line)) empty.push(line)
    else if (/^.{1,12}[:：]\s*\S/.test(line) && !/请输入|请填写|未填|必填|_{2,}/.test(line)) filled.push(line)
  }
  if (!empty.length || !filled.length) return []
  return [{ type: 'form', quote: clip(empty[0]), strength: 0.74 }]
}

export function selectSignals(signals, { bundle, feedback } = {}) {
  const kept = []
  const blocked = []
  for (const signal of signals || []) {
    const opportunity = SIGNAL_OPPORTUNITY[signal.type]
    if (!opportunity) continue
    const fx = effect(rowOf(feedback, bundle, opportunity))
    if (fx.suppressed) blocked.push({ ...signal, opportunity, reason: 'suppressed' })
    else if (signal.strength < fx.strength) blocked.push({ ...signal, opportunity, reason: 'weak', need: fx.strength })
    else kept.push({ ...signal, opportunity, confidence: fx.confidence })
  }
  kept.sort((a, b) => b.strength - a.strength)
  return { kept, blocked }
}

/** 有信号才调用。没有信号时，很长的新内容按应用限频回看一次。 */
export function decideJudge({ bundle, text = '', kind, fields, names, feedback, now = Date.now(), lastFallbackAt = 0, chars } = {}) {
  const signals = detectSignals({ text, kind, fields, names })
  const { kept, blocked } = selectSignals(signals, { bundle, feedback })
  if (kept.length) return { call: true, via: 'signal', signals: kept }
  if (signals.length) {
    const via = blocked.length && blocked.every(item => item.reason === 'suppressed') ? 'suppressed' : 'weak'
    return { call: false, via, signals: [] }
  }
  const count = chars ?? charCount(text)
  const organize = effect(rowOf(feedback, bundle, 'organize'))
  const cooled = now - (lastFallbackAt || 0) >= FEEDBACK.fallbackIntervalMs
  if (count >= FEEDBACK.fallbackMinChars && cooled && !organize.suppressed) return { call: true, via: 'fallback', signals: [] }
  return { call: false, via: 'no-signal', signals: [] }
}

export function signalHooks(src = {}) {
  const admit = payload => decideJudge({
    bundle: payload.bundle,
    text: payload.focus ?? '',
    kind: payload.kind,
    fields: payload.fields,
    names: src.names?.() ?? [],
    feedback: src.feedback?.() ?? {},
    now: src.now?.() ?? Date.now(),
    lastFallbackAt: src.lastFallback?.(payload.bundle) ?? 0,
  })
  const urgent = (text, slot) => {
    const decision = admit({ bundle: slot?.bundle, focus: text, kind: slot?.kind, fields: slot?.fields })
    return !!(decision.call && decision.via === 'signal')
  }
  return { admit, urgent }
}

export function confirmLines(signals, via) {
  if (signals?.length) {
    return [
      '本地已经标出下面的信号。请只确认或否定这些信号，不要另外寻找无关机会。',
      ...signals.map(s => `- ${SIGNAL_LABEL[s.type] || s.type}（强度 ${Number(s.strength).toFixed(2)}，类型 ${s.opportunity}）：${s.quote}`),
      '信号不成立，或给不出具体能做的下一步，就返回 {"opportunities":[]}。成立的话，type 用上面的类型，quote 用信号里的原话，why 说明你能帮什么。',
    ]
  }
  if (via === 'fallback') {
    return ['这次没有报错、点名、截止或改期，也没有没填完的必填项。只有新内容明显适合整理或解释时才给建议，type 用 organize 或 assist；拿不准就返回 {"opportunities":[]}。']
  }
  return []
}
