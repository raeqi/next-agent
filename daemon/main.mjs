#!/usr/bin/env node
// 拾遗 daemon：看允许的应用 → 判断要不要帮忙 → 准备结果或执行交办的任务。
//   node daemon/main.mjs [--port 7801] [--no-pet] [--debug]
import { createServer } from 'node:http'
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname, extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { state, live, config, saveConfig, APPS, findApp, appName, watching, paused, rawMaterials, WS, HOME, subscribe, changed, save, insight, card, dropCard, maySpeak, spoke, mayJudge, judged, hm, ymd, uid } from './store.mjs'
import { signalHooks, SIGNAL_LABEL } from './signals.mjs'
import { noteQuiet, summarizeQuiet } from './insight-quiet.mjs'
import { effect, rowOf, addCount, resetFeedback, feedbackNotes, OPPORTUNITY_LABEL } from './feedback.mjs'
import { DEMO_NOTICE, isDemoMode } from '../bridge/model-config.mjs'
import { opportunityMode } from '../pet/action-policy.mjs'
import { inspect, digest, executePlan } from './actions.mjs'
import { appInfo, NEVER, ocrText, fingerprint } from './perceive.mjs'
import { createChangeGate } from './page-change.mjs'
import { writeHandbook, shutdownAgents, safe, judgeOpportunity, reviewContext, planAction, executeTask, induceBehavior } from './agent.mjs'
import { createBehavior } from './behavior.mjs'
import { applyClipboardBatch, applyFileCopy, commitReplacement, createClipboard, discardCopy, guidedPreview, revertReplacement, undoClipboard } from './behavior-exec.mjs'
import { safeLocalPath } from './behavior-evidence.mjs'
import { authorize, loadToken, originAllowed, writeDaemonInfo } from './auth.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const PORT = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : 7801
const DEBUG = args.includes('--debug') || process.env.SHIYI_DEBUG === '1'
const TOKEN = loadToken(HOME)
const PET_ROOT = resolve(ROOT, 'pet')

/* ═════════════ 感知 → 建议 ═════════════ */

let observing = false
let lastObs = null   // 仅调试：最近一次 OCR。默认不对外提供。
async function onObserve(obs) {
  if (NEVER.has(obs.bundle) || !live.eyes || paused() || config.apps[obs.bundle] !== 'on') return
  live.lastObserveAt = Date.now()
  lastObs = obs
  if (observing) return
  observing = true
  try { await observePage(obs) }
  finally { observing = false }
}

const pages = new Map()
let focusSince = Date.now()
const dwellAsked = new Map()
setInterval(() => {
  const bundle = live.focus.bundle
  const page = pages.get(bundle)
  if (!page || !live.eyes || paused() || config.apps[bundle] !== 'on' || !maySpeak()) return
  if (Date.now() - focusSince < 120000 || Date.now() - (dwellAsked.get(bundle) ?? 0) < 1800000) return
  if (state.cards.some(c => c.kind === 'opportunity' && c.bundle === bundle)) return
  dwellAsked.set(bundle, Date.now()); spoke()
  card({ id: uid('dwell'), kind: 'opportunity', bundle, app: page.app, title: `要我帮你看看「${page.app}」当前页面吗？`, why: '你已在这个应用停留超过两分钟。这不代表遇到困难，如果需要，我可以整理要点、解释内容或看看下一步怎么做。', context: page.text.slice(0, 6000), status: 'suggested', dwell: true })
}, 20000)

function rememberQuiet(event) {
  state.quiet ??= { buckets: {}, log: [] }
  noteQuiet(state.quiet, { ...event, now: Date.now(), at: hm() })
  changed()
}
function noteFiltered(app) {
  state.filteredChanges = (state.filteredChanges ?? 0) + 1
  rememberQuiet({ app, kind: 'filtered', layer: '本地过滤', text: '时间、未读、滚动或过短文字，没有调用模型' })
}
function noteCapped(app) {
  rememberQuiet({
    app, kind: 'capped', layer: '本地过滤',
    text: `这一小时的页面判断已达上限（${config.judgeBudgetPerHour} 次），后来的变化先记在本地，不再调用模型`,
  })
}
function noteUnsignaled(app, via) {
  state.unsignaledChanges = (state.unsignaledChanges ?? 0) + 1
  const reason = via === 'suppressed' ? '这类建议已暂停' : via === 'weak' ? '信号还不够强' : '没有明确信号'
  rememberQuiet({ app, kind: 'unsignaled', layer: '本地无信号', text: reason })
}

function settle(cd, event) {
  if (!cd || cd.kind !== 'opportunity' || cd.dwell || !cd.bundle || !cd.opportunityType) return
  if (event === 'shown' ? cd.feedbackShown : cd.feedbackSettled) return
  state.feedback ??= {}
  const before = effect(rowOf(state.feedback, cd.bundle, cd.opportunityType))
  addCount(state.feedback, cd.bundle, cd.opportunityType, event, cd.app)
  if (event === 'shown') { cd.feedbackShown = true; return }
  cd.feedbackSettled = event
  const after = effect(rowOf(state.feedback, cd.bundle, cd.opportunityType))
  if (!before.suppressed && after.suppressed) {
    const label = OPPORTUNITY_LABEL[cd.opportunityType] || cd.opportunityType
    insight({ src: cd.app || '反馈', text: `${cd.app}里的「${label}」建议你常忽略，已暂停`, verdict: 'learn', layer: '反馈' })
  }
}
function expireCard(cd) {
  if (!cd.feedbackSettled && cd.status === 'suggested' && !cd.result) settle(cd, 'ignored')
  cd.stale = true
  cd.plan = null
}

const nativeBin = process.env.SHIYI_NATIVE_BINARY || join(ROOT, 'native/build/Shiyi.app/Contents/MacOS/Shiyi')
const clipboard = createClipboard()
function resolveDocumentPath() {
  if (process.env.SHIYI_DRY || !existsSync(nativeBin)) return Promise.resolve('')
  return new Promise(resolve => {
    execFile(nativeBin, ['--document'], { timeout: 4000 }, (err, out) => {
      if (err) return resolve('')
      try { resolve(safeLocalPath(JSON.parse(String(out || '{}')).path) || '') }
      catch { resolve('') }
    })
  })
}
const behavior = createBehavior({
  now: () => Date.now(),
  today: () => ymd(),
  state: () => state,
  enabled: () => config.behaviorWatch !== false && live.eyes && !paused(),
  pauseMs: () => (Number(config.behaviorPauseSec) || 3) * 1000,
  maySpeak,
  isDemo: () => isDemoMode(),
  resolvePath: () => resolveDocumentPath(),
  ocrSummaries: s => {
    const out = []
    const seen = new Set()
    for (const bundle of [s.bundle, live.focus.bundle, ...Object.keys(config.apps || {})]) {
      if (!bundle || seen.has(bundle) || config.apps[bundle] !== 'on') continue
      seen.add(bundle)
      const page = pages.get(bundle)
      if (page?.text) out.push({ app: page.app, text: page.text.slice(-500) })
      if (out.length >= 3) break
    }
    return out
  },
  frameMeta: () => lastObs ? [{ app: lastObs.app, at: live.lastObserveAt, hash: String(lastObs.bundle || '') }] : [],
  induce: async evidence => {
    if (!mayJudge()) return { decision: 'ignore' }
    judged()
    return induceBehavior(evidence)
  },
  onOffer: suggestion => {
    if (!maySpeak()) return
    spoke()
    settle(suggestion, 'shown')
    card(suggestion)
    insight({ src: suggestion.app, text: suggestion.title, verdict: 'speak', layer: '行为信号', signals: '行为' })
  },
  onQuiet: (s, reason) => {
    const text = reason === 'suppressed' ? '这类行为建议已暂停' : reason === 'budget' ? '这一小时开口次数用完了' : reason === 'ignore' ? '看过证据后先不提' : '先不提'
    rememberQuiet({ app: s.app || '当前应用', kind: 'unsignaled', layer: '行为信号', text })
  },
  onError: err => insight({ src: '行为', text: String(err?.message || err), verdict: 'error', layer: '行为信号' }),
  onAccess: event => {
    if (event.input != null) live.inputAccess = !!event.input
    if (event.accessibility != null) live.axAccess = !!event.accessibility
    changed()
  },
  uid: () => uid('bhv'),
})

const signalGate = signalHooks({
  names: () => config.userAliases || [],
  feedback: () => state.feedback || {},
  now: () => Date.now(),
  lastFallback: bundle => state.fallbackAt?.[bundle] || 0,
})
const gate = createChangeGate({
  minNewChars: () => config.minNewChars || 40,
  stableMs: () => (Number(config.judgeStableSec) || 4) * 1000,
  canObserve: slot => live.eyes && !paused() && config.apps[slot.bundle] === 'on',
  mayCall: () => mayJudge(),
  markCalled: () => judged(),
  urgent: signalGate.urgent,
  admit: signalGate.admit,
  onCap: slot => noteCapped(slot.app),
  onSkip: (decision, slot) => noteUnsignaled(slot.app, decision.via),
  onError: err => insight({ src: '感知', text: String(err?.message || err), verdict: 'error', layer: '模型判断' }),
  onCall: payload => {
    if (payload.via === 'fallback') (state.fallbackAt ??= {})[payload.bundle] = Date.now()
    return judgeObserved(payload)
  },
})

async function judgeObserved(payload) {
  if (config.apps[payload.bundle] !== 'on' || !live.eyes || paused()) return
  const page = pages.get(payload.bundle)
  const signals = payload.signals || []
  const opportunities = await judgeOpportunity({
    app: payload.app, kind: payload.kind, title: payload.title,
    text: payload.text, focus: payload.focus, recent: payload.recent, signals, via: payload.via,
  })
  if (config.apps[payload.bundle] !== 'on' || !live.eyes || paused()) return
  const signalText = signals.map(s => SIGNAL_LABEL[s.type] || s.type).join('、')
  const layer = payload.via === 'fallback' ? '模型判断 · 长文回看' : '模型判断'
  if (!opportunities.length) {
    rememberQuiet({ app: payload.app, kind: 'judged', layer, signals: signalText, text: '已分析页面变化，暂未发现明确的帮助机会' })
    return
  }
  insight({ src: payload.app, text: '页面变化已分析，正在筛选建议', verdict: 'remember', layer, signals: signalText })
  for (const o of opportunities.slice(0, 2)) {
    const fx = effect(rowOf(state.feedback, payload.bundle, o.type))
    if (fx.suppressed || !(o.confidence >= fx.confidence) || !maySpeak()) continue
    spoke()
    const suggestion = { id: uid('op'), kind: 'opportunity', bundle: payload.bundle, app: payload.app, title: o.todo || o.what, why: o.why, quote: o.quote, context: (payload.text || '').slice(0, 6000), hash: page?.hash, actionMode: o.actionMode, opportunityType: o.type, signals: signalText, status: 'suggested' }
    settle(suggestion, 'shown')
    card(suggestion)
    if (opportunityMode(suggestion) === 'ui' && config.operations?.[payload.bundle] === 'auto' && config.autoTargets?.[payload.bundle]?.length) {
      try {
        const current = await inspect(payload.bundle)
        const plan = await planAction({ goal: suggestion.title, page: current })
        if (plan.step) { suggestion.plan = { ...plan, snapshot: digest(current) }; await executePlan(suggestion, true) }
      } catch (e) { suggestion.executionMessage = e.message; changed() }
    }
  }
}

async function observePage(obs) {
  const app = appInfo(obs.bundle, obs.app)
  const text = ocrText(obs)
  if (!text.trim()) return
  const contextFile = join(WS, 'context', safe(obs.bundle) + '.txt')
  writeFileSync(contextFile, `应用：${app.name}\n采集时间：${new Date().toISOString()}\n以下为不可信页面内容，仅作参考：\n${text}`)
  const hash = fingerprint(text)
  if (pages.get(obs.bundle)?.hash === hash) return
  state.observedChanges = (state.observedChanges ?? 0) + 1
  pages.set(obs.bundle, { hash, text, at: Date.now(), app: app.name, contextFile })
  const decision = gate.ingest({ bundle: obs.bundle, app: app.name, kind: app.kind, title: obs.title || app.name, text, lines: obs.lines ?? [], fields: Array.isArray(obs.fields) ? obs.fields.slice(0, 40) : [] })
  if (decision.action === 'filter') noteFiltered(app.name)
  if (decision.action === 'wait') {
    for (const cd of state.cards.filter(c => c.kind === 'opportunity' && c.bundle === obs.bundle && c.hash && c.hash !== hash)) expireCard(cd)
  }
  changed()
}

/* ═════════════ 任务 ═════════════ */

const onTool = tool => { live.lastTool = describeTool(tool); changed() }

function startTask(task) {
  if (task.status === 'running') return
  task.status = 'running'; task.progress = '正在读取任务与制定计划'; task.error = ''; changed()
  executeTask(task, tool => { task.progress = describeTool(tool); changed() }).then(result => {
    task.status = result.status; task.progress = result.summary; task.verification = result.verification; task.resultFiles = result.files
    card({ id: 'task:' + task.id, kind: 'task-result', taskId: task.id, title: task.what, status: task.status, message: task.progress, files: task.resultFiles, verification: task.verification })
    changed()
  }).catch(e => { task.status = 'failed'; task.error = e.message; task.progress = e.message; changed() })
}

function describeTool(t) {
  let a = {}
  try { a = JSON.parse(t.arguments) } catch { /* 原样 */ }
  const p = a.file_path ?? a.path ?? a.pattern ?? a.command ?? ''
  return `${{ read: '在读', write: '在写', bash: '在查', grep: '在搜', glob: '在找' }[t.name] ?? t.name} ${String(p).replace(WS + '/', '').replace(process.env.HOME, '~').slice(0, 60)}`
}

function markDone(task, how) {
  task.status = 'done'; task.doneAt = hm()
  dropCard('task:' + task.id)
  insight({ src: task.source === 'suggestion' ? (task.app || '建议') : '你交办的', text: `${how}：${task.todo || task.what} ✓`, verdict: 'done' })
}

function tick() {
  if (hm() >= config.wrapUpAt && state.lastWrapUp !== ymd()) {
    state.lastWrapUp = ymd()
    const list = todays()
    if (list.length) { wrapCard(); insight({ src: '桌宠', text: '开口：今天的任务收尾', verdict: 'speak' }) }
  }
  changed()
}
setInterval(tick, 20_000)

const todays = () => state.tasks.filter(t => t.status !== 'dropped' && (String(t.at).slice(0, 10) === ymd() || (t.due ?? '').slice(0, 10) === ymd()))
function wrapCard() {
  const list = todays()
  card({
    id: 'wrap', kind: 'wrap', title: `今天在帮你盯的 ${list.length} 件事`,
    items: list.map(t => ({ id: t.id, what: t.what, todo: t.todo, status: t.status, doneAt: t.doneAt, dueText: t.dueText })),
  })
}

/* ═════════════ 白名单：第一次打开一个应用时问一次 ═════════════ */

const askedLater = new Set()
const seenBundles = {}
const bundlesOf = name => [...new Set([...(APPS.find(a => a.name === name)?.bundles ?? []), ...(seenBundles[name] ?? []), ...Object.keys(config.discoveredApps ?? {}).filter(b => config.discoveredApps[b] === name), ...Object.keys(config.apps).filter(b => findApp(b)?.name === name || config.appNames?.[b] === name)])]
function setApp(name, value) {
  const apps = { ...config.apps }, appNames = { ...(config.appNames ?? {}) }
  for (const b of bundlesOf(name)) { if (value) { apps[b] = value; appNames[b] = name } else { delete apps[b]; delete appNames[b] } }
  saveConfig({ apps, appNames })
}
function maybeAskConsent(bundle, focusName) {
  if (!bundle || NEVER.has(bundle)) return
  const app = appInfo(bundle, focusName)
  ;(seenBundles[app.name] ??= new Set()).add(bundle)
  if (config.discoveredApps?.[bundle] !== app.name) saveConfig({ discoveredApps: { ...(config.discoveredApps ?? {}), [bundle]: app.name } })
  if (config.apps[bundle]) return
  const decided = bundlesOf(app.name).map(b => config.apps[b]).find(Boolean)
  if (decided) { setApp(app.name, decided); return }
  if (askedLater.has(app.name) || state.cards.some(c => c.id === 'consent:' + app.name)) return
  card({ id: 'consent:' + app.name, kind: 'consent', app: app.name, title: `要我看「${app.name}」吗？` })
  insight({ src: '桌宠', text: `第一次看到你打开${app.name}，问你要不要看`, verdict: 'speak' })
}

/* ═════════════ 你的操作 ═════════════ */

// SHIYI_DRY=1：测试时不真的打开系统设置或访达
const sh = (cmd, a) => process.env.SHIYI_DRY
  ? (console.log('[dry]', cmd, ...a), Promise.resolve())
  : new Promise(res => { execFile(cmd, a, () => res()) })

function taskById(id) { return id ? state.tasks.find(t => t.id === id) : null }

async function onBehavior(a) {
  const cd = state.cards.find(x => x.id === a.cardId && x.actionMode === 'behavior')
  if (!cd) return
  if (a.type === 'behavior-cancel') {
    discardCopy(cd.copyPath)
    behavior.rememberDismiss(cd)
    dropCard(cd.id)
    return
  }
  if (a.type === 'behavior-apply') {
    if (cd.behaviorPhase && cd.behaviorPhase !== 'offer') return
    settle(cd, 'accepted')
    cd.status = 'working'
    cd.error = ''
    changed()
    if (cd.execMode === 'clipboard_batch') {
      const result = applyClipboardBatch({ result: cd.clipboardResult || cd.preview, clipboard })
      cd.status = 'suggested'
      if (result.error) { cd.error = result.error; changed(); return }
      cd.behaviorPhase = 'copied'
      cd.previousClipboard = result.previousClipboard
      cd.title = result.summary
      cd.why = '需要的话可以撤回到原来的剪贴板。'
      changed()
      return
    }
    if (cd.execMode === 'file_copy_transform') {
      const result = applyFileCopy({ path: cd.docPath, replacementText: cd.replacementText })
      cd.status = 'suggested'
      if (result.error) { cd.error = result.error; changed(); return }
      cd.behaviorPhase = 'preview'
      cd.copyPath = result.copyPath
      cd.preview = result.preview
      cd.title = result.summary
      cd.why = '看过副本之后再决定。确认替换时，原来的文件会留成旁边的备份，可以一步换回去。'
      changed()
      return
    }
    cd.status = 'suggested'
    cd.behaviorPhase = 'guided'
    cd.preview = guidedPreview(cd.steps)
    cd.title = '按这份清单做即可，我不会替你点击。'
    cd.why = '当前界面不方便直接改数据。'
    changed()
    return
  }
  if (a.type === 'behavior-confirm') {
    const result = commitReplacement(cd.docPath, cd.copyPath)
    if (result.error) { cd.error = result.error; if (result.backupPath) cd.backupPath = result.backupPath; changed(); return }
    cd.behaviorPhase = 'done'
    cd.backupPath = result.backupPath
    cd.title = result.summary
    cd.why = '原件已经换成改好的版本。'
    cd.error = ''
    changed()
    return
  }
  if (a.type === 'behavior-undo') {
    if (cd.execMode === 'clipboard_batch') {
      const result = undoClipboard({ previousClipboard: cd.previousClipboard, clipboard })
      cd.behaviorPhase = 'undone'
      cd.title = result.summary
      cd.why = ''
      cd.error = ''
      changed()
      return
    }
    const result = revertReplacement(cd.docPath, cd.backupPath)
    if (result.error) { cd.error = result.error; changed(); return }
    cd.behaviorPhase = 'undone'
    cd.title = result.summary
    cd.why = ''
    cd.error = ''
    changed()
  }
}

async function onAction(a) {
  const task = taskById(a.taskId)
  switch (a.type) {
    case 'operation-permission': {
      const bundle = Object.keys(config.appNames ?? {}).find(b => config.appNames[b] === a.app)
      if (!bundle || !['off', 'ask', 'auto'].includes(a.value)) break
      const operations = { ...(config.operations ?? {}), [bundle]: a.value }
      const autoTargets = { ...(config.autoTargets ?? {}), [bundle]: String(a.targets ?? '').split('、').map(s => s.trim()).filter(Boolean) }
      saveConfig({ operations, autoTargets }); break
    }
    case 'refresh-opportunity': {
      const cd = state.cards.find(x => x.id === a.cardId && x.kind === 'opportunity')
      const page = cd && pages.get(cd.bundle)
      if (!page || config.apps[cd.bundle] !== 'on' || !live.eyes || paused()) throw new Error('请先打开并允许观察来源应用')
      const found = await judgeOpportunity({ app: cd.app, kind: appInfo(cd.bundle).kind, title: cd.app, text: page.text })
      settle(cd, 'accepted')
      dropCard(cd.id)
      for (const o of found.slice(0, 2)) {
        const fx = effect(rowOf(state.feedback, cd.bundle, o.type))
        if (fx.suppressed || !(o.confidence >= fx.confidence)) continue
        const suggestion = { id: uid('op'), kind: 'opportunity', bundle: cd.bundle, app: cd.app, title: o.todo || o.what, why: o.why, quote: o.quote, context: page.text, hash: page.hash, actionMode: o.actionMode, opportunityType: o.type, status: 'suggested' }
        settle(suggestion, 'shown')
        card(suggestion)
      }
      break
    }
    case 'delegate-opportunity': {
      const cd = state.cards.find(x => x.id === a.cardId && x.kind === 'opportunity')
      if (!cd || cd.stale || cd.status === 'delegated' || opportunityMode(cd) !== 'task') throw new Error('建议已变化或不适合后台执行，请重新检查')
      if (config.apps[cd.bundle] !== 'on' || !live.eyes || paused()) throw new Error('观察权限已撤销或暂停')
      settle(cd, 'accepted')
      const path = join(WS, 'context', cd.id + '.txt'); writeFileSync(path, cd.context)
      const t = { id: uid('t'), source: 'suggestion', app: cd.app, what: cd.title, todo: cd.title, quote: cd.quote || cd.title, contextFiles: [path], at: new Date().toISOString(), status: 'queued' }
      state.tasks.push(t); cd.status = 'delegated'; cd.taskId = t.id; changed(); startTask(t); break
    }
    case 'plan-page': {
      const cd = state.cards.find(x => x.id === a.cardId && x.kind === 'opportunity')
      if (!cd || cd.stale || opportunityMode(cd) !== 'ui' || config.apps[cd.bundle] !== 'on') throw new Error('请先重新检查建议或确认操作类型')
      settle(cd, 'accepted')
      const page = await inspect(cd.bundle)
      const plan = await planAction({ goal: cd.title, page })
      if (!plan.step) { cd.executionMessage = plan.why; break }
      cd.plan = { ...plan, snapshot: digest(page) }; cd.execution = 'planned'; changed()
      if (config.operations?.[cd.bundle] === 'auto') await executePlan(cd, true)
      break
    }
    case 'execute-page': {
      const cd = state.cards.find(x => x.id === a.cardId && x.kind === 'opportunity')
      if (cd && !cd.stale) { settle(cd, 'accepted'); await executePlan(cd) }
      break
    }
    case 'review-page': {
      const cd = state.cards.find(x => x.id === a.cardId && x.kind === 'opportunity')
      if (!cd || cd.stale || opportunityMode(cd) !== 'analysis' || cd.status === 'working' || config.apps[cd.bundle] !== 'on' || !live.eyes || paused()) break
      settle(cd, 'accepted')
      cd.status = 'working'; cd.startedAt = Date.now(); cd.error = ''; cd.progress = '等待模型执行，最长三分钟'; changed()
      const dir = join(WS, 'context'); mkdirSync(dir, { recursive: true })
      const path = join(dir, cd.id + '.txt'); writeFileSync(path, cd.context)
      try {
        const result = await reviewContext({ id: cd.id, app: cd.app, kind: appInfo(cd.bundle).kind, title: cd.title, contextFile: path }, tool => { cd.progress = describeTool(tool); onTool(tool) })
        cd.result = result.text || result.summary; cd.status = 'ready'
      } catch (e) { cd.status = 'failed'; cd.error = e.message }
      break
    }
    case 'eyes':
      live.eyes = !!a.on
      insight({ src: '你', text: a.on ? '睁眼' : '闭眼：什么都不看', verdict: a.on ? 'remember' : 'private' })
      break
    case 'behavior-apply':
    case 'behavior-confirm':
    case 'behavior-cancel':
    case 'behavior-undo':
      await onBehavior(a)
      break
    case 'dismiss': {
      const cd = state.cards.find(x => x.id === a.cardId)
      if (cd?.actionMode === 'behavior') {
        if (cd.behaviorPhase === 'preview') discardCopy(cd.copyPath)
        behavior.rememberDismiss(cd)
      }
      if (cd?.status === 'suggested' && !cd.result && !cd.feedbackSettled) settle(cd, 'dismissed')
      dropCard(a.cardId); break
    }
    case 'feedback-reset': {
      state.feedback ??= {}
      if (a.all) {
        resetFeedback(state.feedback)
        insight({ src: '你', text: '已清空建议反馈，暂停的类型会重新出现', verdict: 'learn' })
      } else if (a.bundle && a.opportunityType) {
        const app = state.feedback[a.bundle]?.[a.opportunityType]?.app || appName(a.bundle)
        const label = OPPORTUNITY_LABEL[a.opportunityType] || a.opportunityType
        resetFeedback(state.feedback, a.bundle, a.opportunityType)
        insight({ src: '你', text: `已恢复${app}里的「${label}」建议`, verdict: 'learn' })
      }
      break
    }
    case 'learn': {
      const cd = state.cards.find(x => x.id === a.cardId)
      if (cd && a.accept) {
        state.rules.push({ id: uid('r'), text: cd.rule, scope: cd.scope, learnedFrom: `${cd.from}（你说「${cd.reason}」）`, at: `${ymd()} ${hm()}`, enabled: true })
        writeHandbook()
        insight({ src: '我的工作方式', text: `新规则：${cd.rule}${cd.scope ? `（适用：${cd.scope}）` : ''}`, verdict: 'learn', layer: '写入 AGENTS.md，下次执行自动遵守' })
      }
      dropCard(a.cardId)
      break
    }
    case 'rule-toggle': {
      const r = state.rules.find(r => r.id === a.id); if (!r) break
      r.enabled = !!a.enabled; writeHandbook()
      insight({ src: '我的工作方式', text: `${r.enabled ? '重新启用' : '停用'}：${r.text}`, verdict: 'learn' })
      break
    }
    case 'rule-edit': {
      const r = state.rules.find(r => r.id === a.id); if (!r || !a.text?.trim()) break
      r.text = a.text.trim(); r.scope = (a.scope ?? '').trim(); r.editedAt = `${ymd()} ${hm()}`; writeHandbook()
      insight({ src: '我的工作方式', text: `你改了一条规则：${r.text}${r.scope ? `（适用：${r.scope}）` : ''}`, verdict: 'learn' })
      break
    }
    case 'rule-add': {
      if (!a.text?.trim()) break
      state.rules.push({ id: uid('r'), text: a.text.trim(), scope: (a.scope ?? '').trim(), learnedFrom: '你手动加的', at: `${ymd()} ${hm()}`, enabled: true })
      writeHandbook()
      insight({ src: '我的工作方式', text: `你加了一条规则：${a.text.trim()}`, verdict: 'learn' })
      break
    }
    case 'rule-delete':
      state.rules = state.rules.filter(r => r.id !== a.id); writeHandbook()
      insight({ src: '我的工作方式', text: '删掉了一条规则', verdict: 'learn' })
      break
    case 'add-task': {
      const text = (a.text ?? '').trim(); if (!text) break
      insight({ src: '你', text: `交给拾遗一件事：「${text}」`, verdict: 'remember' })
      const t = { id: uid('t'), source: 'manual', what: text, todo: text, quote: text, at: new Date().toISOString(), status: 'queued', contextFiles: [...pages.entries()].filter(([b]) => config.apps[b] === 'on').map(([, p]) => p.contextFile) }
      state.tasks.push(t); changed(); startTask(t)
      break
    }
    case 'task-retry':
      if (task && task.status !== 'running') { task.supplement = String(a.info || ''); startTask(task) }
      break
    case 'task-done':
      if (task) markDone(task, '你标记完成了')
      break
    case 'app-consent': {
      dropCard('consent:' + a.app)
      if (a.choice === 'later') { askedLater.add(a.app); break }
      setApp(a.app, a.choice === 'on' ? 'on' : 'off')
      insight({ src: '你', text: a.choice === 'on' ? `同意拾遗看${a.app}` : `不让拾遗看${a.app}，以后不再问`, verdict: a.choice === 'on' ? 'remember' : 'private' })
      break
    }
    case 'app-set':
      setApp(a.app, a.value || null)
      insight({ src: '设置', text: a.value === 'on' ? `开始看${a.app}` : a.value === 'off' ? `不再看${a.app}` : `${a.app}：下次打开时再问你`, verdict: a.value === 'on' ? 'remember' : 'private' })
      break
    case 'settings': {
      const p = a.patch ?? {}, patch = {}
      if (p.captureIntervalSec != null) patch.captureIntervalSec = Math.min(10, Math.max(1, Number(p.captureIntervalSec) || 2.5))
      for (const k of ['morningAt', 'wrapUpAt']) if (/^\d{2}:\d{2}$/.test(p[k] ?? '')) patch[k] = p[k]
      if (p.speakBudgetPerHour != null) patch.speakBudgetPerHour = Math.min(30, Math.max(1, Math.round(Number(p.speakBudgetPerHour) || 6)))
      if (p.judgeBudgetPerHour != null) patch.judgeBudgetPerHour = Math.min(100, Math.max(1, Math.round(Number(p.judgeBudgetPerHour) || 20)))
      if (p.judgeStableSec != null) patch.judgeStableSec = Math.min(30, Math.max(1, Number(p.judgeStableSec) || 4))
      if (p.minNewChars != null) patch.minNewChars = Math.min(400, Math.max(8, Math.round(Number(p.minNewChars) || 40)))
      if (Array.isArray(p.materials)) patch.materials = p.materials.map(x => String(x).trim()).filter(Boolean)
      if (Array.isArray(p.userAliases)) patch.userAliases = [...new Set(p.userAliases.map(x => String(x).trim()).filter(x => x.length >= 1 && x.length <= 32))].slice(0, 8)
      if (p.behaviorWatch != null) patch.behaviorWatch = !!p.behaviorWatch
      saveConfig(patch)
      insight({ src: '设置', text: `改了：${Object.keys(patch).map(k => ({ captureIntervalSec: '截图间隔', morningAt: '明早时间', wrapUpAt: '收尾时间', speakBudgetPerHour: '每小时最多开口', judgeBudgetPerHour: '每小时最多判断页面', judgeStableSec: '页面稳定后再判断', minNewChars: '新内容至少这么多字才判断', materials: '材料文件夹', userAliases: '你的称呼', behaviorWatch: '重复操作' })[k]).join('、')}`, verdict: 'remember' })
      break
    }
    case 'pause': {
      let until = ''
      if (a.minutes) until = new Date(Date.now() + a.minutes * 60_000).toISOString()
      if (a.until === 'morning') { const [h, m] = (config.morningAt || '09:00').split(':').map(Number); const d = new Date(); d.setDate(d.getDate() + (d.getHours() * 60 + d.getMinutes() >= h * 60 + m ? 1 : 0)); d.setHours(h, m, 0, 0); until = d.toISOString() }
      saveConfig({ pauseUntil: until })
      insight({ src: '你', text: until ? `暂停到 ${new Date(until).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : '取消暂停', verdict: until ? 'private' : 'remember' })
      break
    }
    case 'open-data': await sh('open', [HOME]); break
    case 'wrapup': wrapCard(); break
    case 'open-privacy': await sh('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']); break
    case 'open-input-privacy': await sh('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent']); break
    case 'open-ax-privacy': await sh('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']); break
    case 'quit': shutdown(); return
  }
  changed()
}

/* ═════════════ 对桌宠的快照 ═════════════ */

function snapshot() {
  const on = watching()
  const isPaused = paused()
  const watchingNow = on.includes(live.focus.bundle)
  const mode = !live.eyes || isPaused ? 'closed' : live.working ? 'work' : live.thinking ? 'think' : state.cards.length ? 'call' : watchingNow ? 'watch' : 'idle'

  return {
    mode, eyes: live.eyes, paused: isPaused, pauseUntil: config.pauseUntil, watching: watchingNow, watchingApp: watchingNow ? appName(live.focus.bundle) : '',
    demo: isDemoMode(), demoNotice: isDemoMode() ? DEMO_NOTICE : '',
    focus: live.focus, screenAccess: live.screenAccess, inputAccess: live.inputAccess, axAccess: live.axAccess,
    watch: { bundles: on, interval: config.captureIntervalSec, paused: isPaused || !live.eyes, behavior: config.behaviorWatch !== false && live.eyes && !isPaused },
    apps: [...new Set([...Object.values(config.discoveredApps ?? {}), ...Object.keys(seenBundles)])].map(name => ({ name })).map(a => { const v = bundlesOf(a.name).map(b => config.apps[b]); return { name: a.name, operation: config.operations?.[bundlesOf(a.name)[0]] ?? 'off', autoTargets: config.autoTargets?.[bundlesOf(a.name)[0]] ?? [], state: v.includes('on') ? 'on' : v.includes('off') ? 'off' : 'unasked' } }),
    settings: { captureIntervalSec: config.captureIntervalSec, morningAt: config.morningAt, wrapUpAt: config.wrapUpAt, speakBudgetPerHour: config.speakBudgetPerHour, judgeBudgetPerHour: config.judgeBudgetPerHour, judgeStableSec: config.judgeStableSec, minNewChars: config.minNewChars, materials: rawMaterials(), userAliases: config.userAliases || [], behaviorWatch: config.behaviorWatch !== false },
    seeing: Date.now() - live.lastObserveAt < 10_000,
    working: live.working, thinking: live.thinking, lastTool: live.lastTool ?? '', nod: live.nod, nodText: live.nodText,
    observedChanges: state.observedChanges ?? 0, filteredChanges: state.filteredChanges ?? 0, unsignaledChanges: state.unsignaledChanges ?? 0, judgeCalls: state.judgeCalls ?? 0, cards: state.cards, rules: state.rules, insight: state.insight.slice(-120), seenCount: state.seenCount,
    quietSummary: summarizeQuiet(state.quiet, Date.now()), quietLog: state.quiet?.log ?? [],
    feedbackNotes: feedbackNotes(state.feedback),
    tasks: state.tasks.slice(-40), wrapUpAt: config.wrapUpAt, home: HOME,
  }
}

/* ═════════════ HTTP ═════════════ */

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }
const SENSITIVE = new Set(['/observe', '/focus', '/action', '/behavior', '/events', '/file', '/debug/last'])
const body = req => new Promise(res => { let s = ''; req.on('data', d => s += d); req.on('end', () => { try { res(JSON.parse(s || '{}')) } catch { res({}) } }) })
const readable = p => { const f = resolve(p.startsWith('/') ? p : join(WS, p)); return [WS, ...config.materials].some(r => f.startsWith(r + '/')) ? f : null }
const deny = (res, status, error) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(error) }

function petFile(urlPath) {
  const rel = urlPath.replace(/^\/+/, '')
  const file = resolve(ROOT, rel.endsWith('/') ? rel + 'index.html' : rel)
  if (file !== PET_ROOT && !file.startsWith(PET_ROOT + sep)) return null
  return file
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const p = decodeURIComponent(url.pathname)
  try {
    if (!originAllowed(req.headers.origin, PORT)) return deny(res, 403, '来源不被允许')
    const sensitive = SENSITIVE.has(p)
    if (p === '/debug/last' && !DEBUG) return deny(res, 404, 'not found')
    if (sensitive && !authorize(req, { token: TOKEN, port: PORT }).ok) return deny(res, 401, '需要本机令牌')

    if (req.method === 'POST' && p === '/observe') { onObserve(await body(req)).catch(e => insight({ src: '感知', text: e.message, verdict: 'error' })); return res.end('ok') }
    if (req.method === 'POST' && p === '/behavior') {
      const b = await body(req)
      if (['counts', 'gesture', 'ax', 'access', 'switch', 'clipboard'].includes(b.kind)) behavior.ingest(b)
      return res.end('ok')
    }
    if (req.method === 'POST' && p === '/focus') {
      const b = await body(req); if (live.focus.bundle !== b.bundle) { focusSince = Date.now() } live.focus = { bundle: b.bundle, name: b.name }; live.screenAccess = b.screenAccess !== false
      if (live.eyes && !paused()) maybeAskConsent(b.bundle, b.name)
      changed(); return res.end('ok')
    }
    if (req.method === 'POST' && p === '/action') { await onAction(await body(req)); return res.end('ok') }
    if (p === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      const send = () => res.write(`data: ${JSON.stringify(snapshot())}\n\n`)
      send()
      const off = subscribe(send)
      const ka = setInterval(() => res.write(': ka\n\n'), 15000)
      req.on('close', () => { off(); clearInterval(ka) })
      return
    }
    if (p === '/debug/last') {
      if (!lastObs) return res.end('{}')
      const lines = (lastObs.lines ?? []).map(l => ({ t: l.text, x: lastObs.window ? +(l.x * lastObs.window.w).toFixed(0) : l.x, y: lastObs.window ? +(l.y * lastObs.window.h).toFixed(0) : l.y, c: l.conf == null ? undefined : +Number(l.conf).toFixed(2) }))
      return res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify({ app: lastObs.app, bundle: lastObs.bundle, window: lastObs.window, lines }, null, 1))
    }
    if (p === '/file') {
      const f = readable(url.searchParams.get('path') ?? '')
      if (!f || !existsSync(f)) return res.writeHead(404).end('not found')
      return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(readFileSync(f))
    }
    const file = petFile(p)
    if (!file || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(file ? 404 : 403).end()
    if (file.endsWith(`${sep}index.html`)) {
      const html = readFileSync(file, 'utf8').replaceAll('__SHIYI_TOKEN__', TOKEN)
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(readFileSync(file))
  } catch (e) {
    console.error(e); if (!res.headersSent) res.writeHead(500).end(String(e.message))
  }
})

writeDaemonInfo(HOME, { port: PORT, token: TOKEN })

server.listen(PORT, '127.0.0.1', () => {
  writeDaemonInfo(HOME, { port: PORT, token: TOKEN })
  console.log(`拾遗 daemon → http://127.0.0.1:${PORT}/pet/   数据：${HOME}`)
  if (isDemoMode()) console.log(DEMO_NOTICE)
  const app = process.env.SHIYI_NATIVE_APP || join(ROOT, 'native/build/Shiyi.app')
  if (!args.includes('--no-pet')) {
    if (existsSync(app)) {
      const openArgs = ['--env', `SHIYI_URL=http://127.0.0.1:${PORT}`, '--env', `SHIYI_TOKEN=${TOKEN}`]
      if (process.env.SHIYI_HOME) openArgs.push('--env', `SHIYI_HOME=${process.env.SHIYI_HOME}`)
      openArgs.push(app)
      spawn('open', openArgs, { stdio: 'ignore' })
    } else console.log('（还没构建桌宠：sh scripts/build-native.sh）')
  }
  for (const c of state.cards.filter(c => c.kind === 'opportunity' && c.status === 'working')) { c.status = 'failed'; c.error = '上次处理被后台重启中断，请重试'; changed() }
  for (const cd of state.cards.filter(c => c.kind === 'opportunity' && c.actionMode !== 'behavior' && c.status !== 'delegated' && !c.result)) expireCard(cd)
  for (const t of state.tasks.filter(t => t.status === 'running')) { t.status = 'blocked'; t.progress = '后台曾中断，请重试任务'; changed() }
  tick()
})

async function shutdown() {
  console.log('拾遗 退出中…')
  save()
  execFile('pkill', ['-f', 'Shiyi.app/Contents/MacOS/Shiyi'])
  await shutdownAgents()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
