// 行为信号的编排：计数和撤销序列一直记在本地，结构只在重复排版成形后读。
// 开口要等停手，并且过说话预算和反馈门槛。点头之前不改任何文件。
import { normalizeUndoTitle } from './behavior-actions.mjs'
import { BEHAVIOR, detectFormatPattern, isForming, pauseGate, rollBuckets, sumBuckets } from './behavior-pattern.mjs'
import { docKeysOf, docNameFromTitle, inferRule, isDismissed, noteDismiss, parseSlideHint } from './behavior-rule.mjs'
import { effect, rowOf } from './feedback.mjs'
import { selectSignals } from './signals.mjs'
import { isDeckBundle, safeDeckPath } from './deck.mjs'

const cap = (n, max) => Math.max(0, Math.min(max, Math.round(Number(n) || 0)))

export function createBehavior(opts = {}) {
  const sessions = new Map()
  const global = { lastInputAt: 0, dragging: false }
  let timer = null
  let chain = Promise.resolve()

  const now = () => opts.now?.() ?? Date.now()
  const today = () => opts.today?.() ?? ''
  const state = () => opts.state?.() ?? {}
  const feedback = () => {
    const bag = state()
    bag.feedback ??= {}
    return bag.feedback
  }
  const dismissed = () => {
    const bag = state()
    bag.formatDismissed ??= {}
    return bag.formatDismissed
  }
  const enabled = () => opts.enabled?.() !== false

  function session(bundle) {
    let s = sessions.get(bundle)
    if (!s) {
      s = {
        bundle, app: '', buckets: [], actions: [],
        slide: null, element: '', docName: '', path: '',
        slideChangedAt: 0, baseline: null, after: null, rule: null,
        reading: false, lastReadAt: 0, offered: false, cardId: '',
      }
      sessions.set(bundle, s)
    }
    return s
  }

  function arm(ms) {
    if (opts.schedule) { opts.schedule(() => settle(), ms); return }
    clearTimeout(timer)
    timer = setTimeout(() => { timer = null; settle().catch(err => opts.onError?.(err)) }, ms)
    timer.unref?.()
  }

  function keysOf(s) {
    return docKeysOf({ path: s.path, docName: s.docName, bundle: s.bundle })
  }

  function ingest(event = {}) {
    if (!enabled()) return
    const at = Number(event.at) || now()
    if (event.kind === 'access') { opts.onAccess?.(event); return }
    if (event.kind === 'counts') {
      const active = cap(event.down, 10000) + cap(event.drag, 100000) + cap(event.up, 10000) + cap(event.undo, 1000) + cap(event.redo, 1000)
      const last = Number(event.lastInputAt) || (active ? at : 0)
      if (last) global.lastInputAt = Math.max(global.lastInputAt, last)
      global.dragging = !!event.dragging
      if (isDeckBundle(event.bundle)) {
        const s = session(event.bundle)
        if (event.name) s.app = String(event.name).slice(0, 40)
        s.buckets.push({
          at,
          down: cap(event.down, 10000), drag: cap(event.drag, 100000), up: cap(event.up, 10000),
          undo: cap(event.undo, 1000), redo: cap(event.redo, 1000), dragging: !!event.dragging,
        })
        s.buckets = rollBuckets(s.buckets, now())
      }
      if (!global.dragging) arm(opts.pauseMs?.() ?? BEHAVIOR.pauseMs)
      return
    }
    if (event.kind === 'file' && event.internal) {
      const s = session(event.bundle)
      const path = safeDeckPath(event.path)
      if (path) s.path = path
      pushSnapshot(s, event.deck)
      arm(opts.pauseMs?.() ?? BEHAVIOR.pauseMs)
      return
    }
    if (!isDeckBundle(event.bundle)) return
    const s = session(event.bundle)
    if (event.kind === 'ax') {
      const hint = parseSlideHint(event.slideHint)
      const prev = s.slide
      if (hint?.slide) s.slide = hint.slide
      else if (Number.isInteger(event.slide) && event.slide > 0 && event.slide < 10000) s.slide = event.slide
      if (typeof event.element === 'string' && /^[\w@:.+-]{1,80}$/.test(event.element)) s.element = event.element
      const name = docNameFromTitle(event.doc)
      if (name) s.docName = name
      if (s.slide && prev && s.slide !== prev) {
        s.slideChangedAt = at
        arm(BEHAVIOR.slidePauseMs)
      }
      return
    }
    if (event.kind === 'gesture') {
      const action = normalizeUndoTitle(event.title)
      if (!action) return
      const slide = Number.isInteger(event.slide) ? event.slide : s.slide
      s.actions.push({
        at, kind: action.kind, action: action.action,
        slide: Number.isInteger(slide) && slide > 0 ? slide : null,
        element: typeof event.element === 'string' && /^[\w@:.+-]{1,80}$/.test(event.element) ? event.element : s.element,
      })
      s.actions = s.actions.filter(a => now() - a.at <= BEHAVIOR.windowMs).slice(-60)
      if (s.after && !s.offered) { s.after = null; s.rule = null }
      arm(80)
    }
  }

  function pushSnapshot(s, deck) {
    if (!deck?.slides?.length) return
    if (!s.baseline) s.baseline = deck
    else {
      s.after = deck
      s.rule = inferRule(s.baseline, s.after)
    }
  }

  function noteFile(bundle, path, deck) {
    ingest({ kind: 'file', internal: true, bundle, path, deck, at: now() })
  }

  function settle() {
    const run = chain.then(() => considerAll())
    chain = run.then(() => {}, () => {})
    return run
  }

  async function considerAll() {
    if (!enabled()) return
    for (const bundle of [...sessions.keys()]) await consider(bundle)
  }

  async function capture(s) {
    if (s.reading || now() - s.lastReadAt < BEHAVIOR.readGapMs) return
    s.reading = true
    s.lastReadAt = now()
    try {
      if (!s.path && opts.resolvePath) s.path = safeDeckPath(await opts.resolvePath(s)) || s.path
      if (s.path) opts.watchFile?.(s)
      const deck = await opts.readDeck?.(s)
      pushSnapshot(s, deck)
    } catch (err) { opts.onError?.(err) }
    finally { s.reading = false }
  }

  async function consider(bundle) {
    const s = session(bundle)
    if (s.offered) return
    const counts = sumBuckets(s.buckets)
    const recent = s.actions.filter(a => now() - a.at <= BEHAVIOR.windowMs)
    if (isForming(recent) && !s.baseline) await capture(s)
    const pattern = detectFormatPattern({
      actions: recent, undoKeys: counts.undo, redoKeys: counts.redo, now: now(),
    })
    if (!pattern) return
    if (isDismissed(dismissed(), keysOf(s), today())) return
    if (!s.after) await capture(s)
    if (!s.rule?.remainingSlides?.length) return
    const picked = selectSignals(
      [{ type: 'format', quote: pattern.quote, strength: pattern.strength }],
      { bundle, feedback: feedback() },
    )
    if (!picked.kept.length) {
      if (!s.quietNoted && picked.blocked.some(item => item.reason === 'suppressed')) {
        s.quietNoted = true
        opts.onQuiet?.(s, 'suppressed')
      }
      return
    }
    const gate = pauseGate({
      now: now(), lastInputAt: global.lastInputAt, dragging: global.dragging,
      slideChangedAt: s.slideChangedAt, pauseMs: opts.pauseMs?.() ?? BEHAVIOR.pauseMs,
      maySpeak: opts.maySpeak?.() !== false,
    })
    if (!gate.speak) {
      if (gate.reason === 'dragging' || gate.reason === 'active') arm(gate.reason === 'dragging' ? 400 : (opts.pauseMs?.() ?? BEHAVIOR.pauseMs))
      else if (!s.quietNoted) { s.quietNoted = true; opts.onQuiet?.(s, gate.reason) }
      return
    }
    const fx = effect(rowOf(feedback(), bundle, 'format'))
    if (pattern.strength < fx.strength) return
    let sentence = s.rule.sentence
    if (!opts.isDemo?.()) {
      try { sentence = (await opts.sentence?.(s.rule)) || sentence }
      catch { sentence = s.rule.sentence }
    }
    s.offered = true
    const card = {
      id: opts.uid?.() ?? `fmt-${now().toString(36)}`,
      kind: 'opportunity', actionMode: 'format', opportunityType: 'format', formatPhase: 'offer',
      bundle, app: s.app || appLabel(bundle), title: sentence,
      why: '我不会自己改。你点头之后，我只改一份副本，给你看过，你确认了才换掉原件。',
      quote: pattern.quote, rule: s.rule, docKey: keysOf(s)[0] || bundle, docKeys: keysOf(s),
      docPath: s.path, docName: s.docName, signals: '排版', status: 'suggested',
    }
    s.cardId = card.id
    opts.onOffer?.(card)
  }

  function rememberDismiss(cd) {
    const map = dismissed()
    const day = today()
    for (const key of cd?.docKeys?.length ? cd.docKeys : [cd?.docKey]) noteDismiss(map, key, day)
    const s = cd?.bundle && sessions.get(cd.bundle)
    if (s) s.offered = true
  }

  return { ingest, settle, noteFile, rememberDismiss, sessions }
}

function appLabel(bundle) {
  const id = String(bundle || '').toLowerCase()
  if (id.includes('keynote')) return 'Keynote'
  if (id.includes('powerpoint')) return 'PowerPoint'
  return '幻灯片'
}
