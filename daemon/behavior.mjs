// 行为信号编排：计数一直记在本地；只有通用信号成形后才取证、才叫一次模型。
// 点头之前不改任何文件，也不写剪贴板。
import { normalizeUndoTitle } from './behavior-actions.mjs'
import {
  BEHAVIOR, contextId, detectBehaviorPattern, pauseGate, rollBuckets, rollEvents, sumBuckets,
} from './behavior-pattern.mjs'
import { assembleEvidence, demoInduction, parseInduction, rememberClip, safeLocalPath } from './behavior-evidence.mjs'
import { effect, rowOf } from './feedback.mjs'
import { selectSignals } from './signals.mjs'

const cap = (n, max) => Math.max(0, Math.min(max, Math.round(Number(n) || 0)))

export function docKeysOf({ path = '', title = '', bundle = '' } = {}) {
  const keys = []
  if (path) keys.push(`path:${path}`)
  const id = contextId({ path, title, bundle })
  if (id && !keys.includes(id)) keys.push(id)
  if (!keys.length && bundle) keys.push(`front:${bundle}`)
  return keys
}

export function isDismissed(map, keys, today) {
  return (keys || []).some(key => key && map?.[key] === today)
}

export function noteDismiss(map, key, today) {
  if (!map || !key || !today) return
  map[key] = today
}

export function createBehavior(opts = {}) {
  const global = {
    lastInputAt: 0, dragging: false, buckets: [],
    switches: [], actions: [], clips: [],
    bundle: '', app: '', title: '', path: '',
    boundaryAt: 0, offered: false, cardId: '',
    quietNoted: false, inducing: false, lastInduceAt: 0,
  }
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
    bag.behaviorDismissed ??= {}
    return bag.behaviorDismissed
  }
  const enabled = () => opts.enabled?.() !== false

  function arm(ms) {
    if (opts.schedule) { opts.schedule(() => settle(), ms); return }
    clearTimeout(timer)
    timer = setTimeout(() => { timer = null; settle().catch(err => opts.onError?.(err)) }, ms)
    timer.unref?.()
  }

  function keysNow() {
    return docKeysOf({ path: global.path, title: global.title, bundle: global.bundle })
  }

  function noteSwitch(event, at) {
    const nextBundle = String(event.bundle || global.bundle || '')
    const nextTitle = String(event.title || event.doc || global.title || '').slice(0, 160)
    const nextApp = String(event.name || global.app || '').slice(0, 40)
    const prev = contextId({ bundle: global.bundle, title: global.title, path: global.path })
    const next = contextId({ bundle: nextBundle, title: nextTitle, path: event.path || global.path })
    global.bundle = nextBundle || global.bundle
    global.app = nextApp || global.app
    if (nextTitle) global.title = nextTitle
    const path = safeLocalPath(event.path)
    if (path) global.path = path
    if (prev && next && prev !== next) {
      global.switches.push({ at, bundle: nextBundle, name: nextApp, title: nextTitle, path: global.path })
      global.switches = rollEvents(global.switches, now(), BEHAVIOR.windowMs, 40)
      global.boundaryAt = at
      global.offered = false
      global.quietNoted = false
      arm(BEHAVIOR.boundaryPauseMs)
    }
  }

  function ingest(event = {}) {
    if (!enabled()) return
    const at = Number(event.at) || now()
    if (event.kind === 'access') { opts.onAccess?.(event); return }
    if (event.kind === 'counts') {
      const active = cap(event.down, 10000) + cap(event.drag, 100000) + cap(event.up, 10000)
        + cap(event.undo, 1000) + cap(event.redo, 1000) + cap(event.copy, 1000) + cap(event.paste, 1000)
      const last = Number(event.lastInputAt) || (active ? at : 0)
      if (last) global.lastInputAt = Math.max(global.lastInputAt, last)
      global.dragging = !!event.dragging
      if (event.bundle) global.bundle = String(event.bundle)
      if (event.name) global.app = String(event.name).slice(0, 40)
      if (event.title) global.title = String(event.title).slice(0, 160)
      global.buckets.push({
        at,
        down: cap(event.down, 10000), drag: cap(event.drag, 100000), up: cap(event.up, 10000),
        undo: cap(event.undo, 1000), redo: cap(event.redo, 1000),
        copy: cap(event.copy, 1000), paste: cap(event.paste, 1000),
        dragging: !!event.dragging, bundle: global.bundle,
      })
      global.buckets = rollBuckets(global.buckets, now())
      if (!global.dragging) arm(opts.pauseMs?.() ?? BEHAVIOR.pauseMs)
      return
    }
    if (event.kind === 'switch' || event.kind === 'ax') {
      noteSwitch(event, at)
      return
    }
    if (event.kind === 'clipboard') {
      const remembered = rememberClip(global.clips, event.text, at)
      global.clips = remembered.list
      if (remembered.kept) arm(opts.pauseMs?.() ?? BEHAVIOR.pauseMs)
      return
    }
    if (event.kind === 'gesture') {
      const action = normalizeUndoTitle(event.title)
      if (!action) return
      global.actions.push({
        at, kind: action.kind, action: action.action,
        title: String(event.title || '').slice(0, 80),
        bundle: event.bundle || global.bundle,
      })
      global.actions = rollEvents(global.actions, now(), BEHAVIOR.windowMs, 60)
      arm(80)
    }
  }

  function settle() {
    const run = chain.then(() => consider())
    chain = run.then(() => {}, () => {})
    return run
  }

  function snapshot() {
    const counts = sumBuckets(global.buckets)
    return {
      counts,
      switches: global.switches,
      actions: global.actions,
      clips: global.clips,
      copies: counts.copy,
      pastes: counts.paste,
      now: now(),
      context: contextId({ bundle: global.bundle, title: global.title, path: global.path }),
    }
  }

  async function consider() {
    if (!enabled() || global.offered || global.inducing) return
    const snap = snapshot()
    const pattern = detectBehaviorPattern(snap)
    if (!pattern) return
    if (isDismissed(dismissed(), keysNow(), today())) return
    const picked = selectSignals(
      [{ type: 'behavior', quote: pattern.quote, strength: pattern.strength }],
      { bundle: global.bundle, feedback: feedback() },
    )
    if (!picked.kept.length) {
      if (!global.quietNoted && picked.blocked.some(item => item.reason === 'suppressed')) {
        global.quietNoted = true
        opts.onQuiet?.(global, 'suppressed')
      }
      return
    }
    const gate = pauseGate({
      now: now(), lastInputAt: global.lastInputAt, dragging: global.dragging,
      boundaryAt: global.boundaryAt, pauseMs: opts.pauseMs?.() ?? BEHAVIOR.pauseMs,
      maySpeak: opts.maySpeak?.() !== false,
    })
    if (!gate.speak) {
      if (gate.reason === 'dragging' || gate.reason === 'active') {
        arm(gate.reason === 'dragging' ? 400 : (opts.pauseMs?.() ?? BEHAVIOR.pauseMs))
      } else if (!global.quietNoted) {
        global.quietNoted = true
        opts.onQuiet?.(global, gate.reason)
      }
      return
    }
    const fx = effect(rowOf(feedback(), global.bundle, 'behavior'))
    if (pattern.strength < fx.strength) return
    if (now() - global.lastInduceAt < BEHAVIOR.readGapMs && global.lastInduceAt) return

    global.inducing = true
    global.lastInduceAt = now()
    try {
      if (!global.path && opts.resolvePath) global.path = safeLocalPath(await opts.resolvePath(global)) || global.path
      const ocr = opts.ocrSummaries?.(global) || []
      const frames = opts.frameMeta?.(global) || []
      const evidence = assembleEvidence({
        pattern,
        apps: [global.app, ...global.switches.map(s => s.name)].filter(Boolean),
        windows: [global.title, ...global.switches.map(s => s.title)].filter(Boolean),
        switches: global.switches,
        actions: global.actions,
        counts: snap.counts,
        clips: global.clips,
        ocr,
        path: global.path,
        frames,
      })
      let induction = demoInduction(evidence)
      if (!opts.isDemo?.() && opts.induce) {
        try {
          const raw = await opts.induce(evidence)
          induction = raw?.decision ? raw : parseInduction(typeof raw === 'string' ? raw : JSON.stringify(raw || {}), evidence)
        } catch {
          induction = { decision: 'ignore' }
        }
      }
      if (induction.decision !== 'offer') {
        if (!global.quietNoted) {
          global.quietNoted = true
          opts.onQuiet?.(global, 'ignore')
        }
        return
      }
      global.offered = true
      const card = {
        id: opts.uid?.() ?? `bhv-${now().toString(36)}`,
        kind: 'opportunity', actionMode: 'behavior', opportunityType: 'behavior',
        behaviorPhase: 'offer', execMode: induction.mode,
        bundle: global.bundle, app: global.app || '当前应用',
        title: induction.title, why: induction.why || '我不会自己改。你点头之后，我才准备预览。',
        quote: pattern.quote, preview: induction.preview, steps: induction.steps,
        clipboardResult: induction.clipboardResult, replacementText: induction.replacementText,
        evidence, docKey: keysNow()[0] || global.bundle, docKeys: keysNow(),
        docPath: global.path, signals: '行为', status: 'suggested',
      }
      global.cardId = card.id
      opts.onOffer?.(card)
    } catch (err) {
      opts.onError?.(err)
    } finally {
      global.inducing = false
    }
  }

  function rememberDismiss(cd) {
    const map = dismissed()
    const day = today()
    for (const key of cd?.docKeys?.length ? cd.docKeys : [cd?.docKey]) noteDismiss(map, key, day)
    global.offered = true
  }

  return { ingest, settle, rememberDismiss, snapshot: () => ({ ...global }), keysNow }
}
