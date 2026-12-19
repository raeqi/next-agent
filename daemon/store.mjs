// 持久状态（~/.shiyi/state.json）+ 配置 + 变更广播。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { isDemoMode, modelConfig } from '../bridge/model-config.mjs'
import { QUIET_LOG_CAP } from './insight-quiet.mjs'
import { homedir } from 'node:os'

export const HOME = process.env.SHIYI_HOME ?? join(homedir(), '.shiyi')
export const WS = join(HOME, 'workspace')          // 「电脑根目录」：agent 的项目根
export const SHADOW = join(WS, 'shadow')           // agent 唯一可写处
mkdirSync(SHADOW, { recursive: true })

const activeModels = () => isDemoMode()
  ? { triageModel: '演示剧本', draftModel: '演示剧本' }
  : { triageModel: modelConfig().triageModel, draftModel: modelConfig().draftModel }

const DEFAULT_CONFIG = {
  // agent 可以只读查找材料的目录
  materials: ['~/Documents', '~/Desktop', '~/Downloads'],
  // 应用白名单：bundle id → 'on'（看）| 'off'（你说不看，不再问）。不在这里的支持应用，第一次打开时会问你
  apps: {},
  // 截图间隔（秒）；画面没变时本来就会跳过识别
  captureIntervalSec: 2.5,
  // 暂停到这个时间（ISO），空 = 没暂停
  pauseUntil: '',
  morningAt: '09:00',
  wrapUpAt: '18:30',
  triageModel: activeModels().triageModel,
  draftModel: activeModels().draftModel,
  // 每小时最多主动开口次数（不含你主动点开）
  speakBudgetPerHour: 6,
  // 新内容至少这么多字（汉字算 1 个）才自动交给模型
  minNewChars: 40,
  // 新内容稳定这么多秒后才判断，避免打在变化中途
  judgeStableSec: 4,
  // 每小时最多自动调用判断模型的次数（不含你手动重新检查，也不含开口预算）
  judgeBudgetPerHour: 20,
  // 别人这样叫你时，当成在找你。空着也能认 @我 / @me，以及聊天里问「你」的句子
  userAliases: [],
  // 重复操作：数安全行为事件。关掉后不申请输入监测，也不做行为取证
  behaviorWatch: true,
}

const CONFIG_PATH = join(HOME, 'config.json')
if (!existsSync(CONFIG_PATH)) writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2))
const rawConfig = { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) }
delete rawConfig.privateApps
delete rawConfig.wechatListWidth
const expand = c => ({ ...c, ...activeModels(), materials: c.materials.map(p => p.replace(/^~/, homedir())) })
export const config = expand(rawConfig)
export const rawMaterials = () => rawConfig.materials
/** 写回 config.json（材料目录保留 ~ 写法）。 */
export function saveConfig(patch) {
  Object.assign(rawConfig, patch)
  Object.assign(config, expand(rawConfig))
  writeFileSync(CONFIG_PATH, JSON.stringify(rawConfig, null, 2))
}

/**
 * 认识这些应用，只是为了给它们一个稳定的名字，并在判断时知道这是对话。
 * 没列在这里的应用一样可以观察，名字用系统给的。
 */
const APP_LIST = [
  { name: '微信', bundles: ['com.tencent.xinWeChat', 'com.tencent.WeChat'], names: ['微信', 'WeChat'] },
  { name: '飞书', bundles: ['com.electron.lark', 'com.bytedance.lark', 'com.larksuite.lark'], names: ['飞书', 'Feishu', 'Lark'] },
  { name: '钉钉', bundles: ['com.alibaba.DingTalkMac', 'com.dingtalk.mac'], names: ['钉钉', 'DingTalk'] },
  { name: '企业微信', bundles: ['com.tencent.WeWorkMac'], names: ['企业微信', 'WeCom', 'WeWork'] },
  { name: '信息', bundles: ['com.apple.MobileSMS'], names: ['信息', 'Messages'] },
  { name: 'Telegram', bundles: ['ru.keepcoder.Telegram', 'org.telegram.desktop'], names: ['Telegram'] },
  { name: 'WhatsApp', bundles: ['net.whatsapp.WhatsApp', 'desktop.WhatsApp'], names: ['WhatsApp'] },
  { name: 'Slack', bundles: ['com.tinyspeck.slackmacgap'], names: ['Slack'] },
  { name: 'Discord', bundles: ['com.hnc.Discord'], names: ['Discord'] },
  { name: 'Teams', bundles: ['com.microsoft.teams2', 'com.microsoft.teams'], names: ['Microsoft Teams', 'Teams'] },
]
export const APPS = APP_LIST
/** 按 bundle id（或应用名）找到适配记录。 */
export function findApp(bundle, name = '') {
  return APP_LIST.find(a => a.bundles.includes(bundle)) ?? (name ? APP_LIST.find(a => a.names.some(n => n.toLowerCase() === name.toLowerCase())) : undefined)
}
// 兼容旧调用：bundle → {name, family}
export const SUPPORTED_APPS = Object.fromEntries(APP_LIST.flatMap(a => a.bundles.map(b => [b, a])))
export const appName = b => config.appNames?.[b] ?? findApp(b)?.name ?? b
/** 白名单里状态为「看」的 bundle id（含你实际打开时记下的 bundle）。 */
export const watching = () => Object.keys(config.apps).filter(b => config.apps[b] === 'on')
export const paused = () => !!config.pauseUntil && new Date(config.pauseUntil) > new Date()

const STATE_PATH = join(HOME, 'state.json')
const EMPTY = {
  tasks: [],         // 直接交办或从建议转来的任务
  cards: [],         // {id, kind, title, why, quote?, taskId?, rule?, at}
  rules: [],         // {id, text, learnedFrom, at, enabled}
  insight: [],       // {at, src, text, verdict, layer?, cost?}
  seen: {},
  seenCount: 0,
  observedChanges: 0,
  filteredChanges: 0, // 本地滤掉、没有调用模型的页面变化
  unsignaledChanges: 0, // 有新内容，但没有明确信号（或信号不够、类型已暂停）
  judgeCalls: 0,      // 自动判断实际调用模型的次数
  judgeCallsAt: [],   // 自动判断时间戳（每小时上限）
  feedback: {},       // bundle → 建议类型 → {shown, accepted, dismissed, ignored, app}
  fallbackAt: {},     // bundle → 上次长文回看的时间戳
  behaviorDismissed: {}, // 上下文键 → 日期。今天忽略过的窗口或文档不再提
  quiet: { buckets: {}, log: [] }, // 过去一小时没开口的观察；log 有上限
  spokenAt: [],      // 主动开口时间戳（打扰预算）
  lastWrapUp: '', lastMorning: '',
}
function loadState() {
  if (!existsSync(STATE_PATH)) return structuredClone(EMPTY)
  const raw = JSON.parse(readFileSync(STATE_PATH, 'utf8'))
  const legacy = Array.isArray(raw.commitments) ? raw.commitments : []
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : legacy.filter(c => c.source === 'manual' || c.source === 'suggestion' || c.resultFiles || ['queued', 'running', 'completed', 'blocked', 'failed'].includes(c.status))
  const cards = (Array.isArray(raw.cards) ? raw.cards : [])
    .filter(c => c.kind !== 'commitment')
    .map(c => c.commitmentId && !c.taskId ? { ...c, taskId: c.commitmentId } : c)
  const quiet = raw.quiet?.buckets
    ? { buckets: raw.quiet.buckets, log: Array.isArray(raw.quiet.log) ? raw.quiet.log.slice(-QUIET_LOG_CAP) : [] }
    : { buckets: {}, log: [] }
  const next = { ...EMPTY, ...raw, tasks, cards, quiet }
  delete next.commitments
  return next
}
export const state = loadState()

// 运行时（不持久）
export const live = { eyes: true, focus: { bundle: '', name: '' }, screenAccess: true, inputAccess: null, axAccess: null, working: 0, thinking: 0, lastObserveAt: 0, nod: 0, nodText: '', currentConv: '' }

let saveTimer
export function save() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    state.insight = state.insight.slice(-400)
    if (state.quiet?.log?.length > QUIET_LOG_CAP) state.quiet.log = state.quiet.log.slice(-QUIET_LOG_CAP)
    writeFileSync(STATE_PATH + '.tmp', JSON.stringify(state, null, 1))
    renameSync(STATE_PATH + '.tmp', STATE_PATH)
  }, 200)
}

const subs = new Set()
export const subscribe = fn => { subs.add(fn); return () => subs.delete(fn) }
export function changed() { save(); for (const fn of subs) fn() }

export const now = () => new Date()
export const hm = (d = now()) => d.toTimeString().slice(0, 5)
export const ymd = (d = now()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
export const uid = p => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`

export function insight(e) {
  state.insight.push({ at: hm(), ...e })
  changed()
}

export function card(c) {
  state.cards = state.cards.filter(x => x.id !== c.id)
  state.cards.unshift({ at: hm(), ...c })
  changed()
}
export function dropCard(id) { state.cards = state.cards.filter(x => x.id !== id); changed() }

/** 主动开口前检查打扰预算。 */
export function maySpeak() {
  const hourAgo = Date.now() - 3600_000
  state.spokenAt = state.spokenAt.filter(t => t > hourAgo)
  return state.spokenAt.length < config.speakBudgetPerHour
}
export function spoke() { state.spokenAt.push(Date.now()) }

/** 自动页面判断的每小时上限。和开口预算分开计。 */
export function mayJudge() {
  const hourAgo = Date.now() - 3600_000
  state.judgeCallsAt = (state.judgeCallsAt ?? []).filter(t => t > hourAgo)
  return state.judgeCallsAt.length < (config.judgeBudgetPerHour || 20)
}
export function judged() {
  ;(state.judgeCallsAt ??= []).push(Date.now())
  state.judgeCalls = (state.judgeCalls ?? 0) + 1
}
