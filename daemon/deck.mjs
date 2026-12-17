// 文稿适配器。Keynote / PowerPoint 的实时结构走 AppleScript，只在重复排版成形时读一次。
// .pptx 用本地解析兜底，也负责改副本。其他应用以后加一项 adapters 即可。
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { applyRuleToEntries, readPptx, readZip, writeZip } from './pptx.mjs'

export const DECKS = [
  { id: 'powerpoint', bundles: ['com.microsoft.powerpoint', 'com.microsoft.powerpoint.16'] },
  { id: 'keynote', bundles: ['com.apple.iwork.keynote'] },
]

export function deckKind(bundle = '', path = '') {
  const id = String(bundle || '').toLowerCase()
  if (DECKS.some(d => d.id === 'keynote' && d.bundles.includes(id)) || /\.key$/i.test(path)) return 'keynote'
  if (DECKS.some(d => d.id === 'powerpoint' && d.bundles.includes(id)) || /\.pptx$/i.test(path)) return 'powerpoint'
  return ''
}

export function isDeckBundle(bundle) {
  return !!deckKind(bundle)
}

const pathCache = new Map()

export function osascript(source) {
  if (process.env.SHIYI_DRY) return Promise.resolve('')
  return new Promise(resolve => {
    execFile('osascript', ['-e', source], { timeout: 8000, maxBuffer: 4 << 20 }, (err, out) => {
      resolve(err ? '' : String(out || ''))
    })
  })
}

function asString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

const INT = `on intStr(n)
  try
    return (round n) as integer as string
  on error
    return "0"
  end try
end intStr`

export function parseDeckText(text, app) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  let w = 960
  let h = 540
  const slides = []
  let current = null
  for (const line of lines) {
    if (line.length > 240) continue
    if (line.startsWith('DECK ')) {
      const [dw, dh] = line.slice(5).split(/\s+/).map(Number)
      if (dw) w = dw
      if (dh) h = dh
      continue
    }
    if (line.startsWith('SLIDE ')) {
      const index = Number(line.slice(6)) || slides.length + 1
      current = { index, elements: [] }
      slides.push(current)
      continue
    }
    if (!line.startsWith('EL|') || !current) continue
    const p = line.split('|')
    if (p.length < 7) continue
    const el = {
      placeholder: normalizePh(p[1]),
      x: Number(p[2]), y: Number(p[3]), w: Number(p[4]), h: Number(p[5]),
      fontSize: Number(p[6]) || null,
      font: p.slice(7).join('|').trim(),
    }
    if (![el.x, el.y].every(Number.isFinite)) continue
    current.elements.push(el)
  }
  if (!slides.length) return null
  return { app, w, h, slides }
}

function normalizePh(value) {
  const t = String(value || '').toLowerCase()
  if (t.includes('subtitle') || t.includes('副标题')) return 'subtitle'
  if (t.includes('ctrtitle') || t.includes('title') || t.includes('标题')) return 'title'
  if (t.includes('body') || t.includes('正文')) return 'body'
  return 'object'
}

function powerpointScript() {
  return `${INT}
tell application "Microsoft PowerPoint"
  if (count of presentations) is 0 then return ""
  set pres to active presentation
  set dw to "960"
  set dh to "540"
  try
    set dw to my intStr(slide width of page setup of pres)
    set dh to my intStr(slide height of page setup of pres)
  end try
  set out to "DECK " & dw & " " & dh & linefeed
  set sc to count of slides of pres
  repeat with i from 1 to sc
    set out to out & "SLIDE " & i & linefeed
    tell slide i of pres
      set nc to count of shapes
      repeat with j from 1 to nc
        tell shape j
          set ph to "object"
          try
            set ph to placeholder type of placeholder format as string
          end try
          if ph is "object" or ph is "missing value" then
            try
              set nm to name as string
              if nm contains "Subtitle" or nm contains "副标题" then
                set ph to "subtitle"
              else if nm contains "Title" or nm contains "标题" then
                set ph to "title"
              else if nm contains "Body" or nm contains "正文" then
                set ph to "body"
              end if
            end try
          end if
          set fs to 0
          set fn to ""
          try
            if has text frame then
              set fs to font size of font of text range of text frame
              set fn to font name of font of text range of text frame
            end if
          end try
          set out to out & "EL|" & ph & "|" & my intStr(left position) & "|" & my intStr(top) & "|" & my intStr(width) & "|" & my intStr(height) & "|" & my intStr(fs) & "|" & fn & linefeed
        end tell
      end repeat
    end tell
  end repeat
  return out
end tell`
}

function keynoteScript() {
  return `${INT}
tell application "Keynote"
  if (count of documents) is 0 then return ""
  tell front document
    set out to "DECK " & my intStr(width) & " " & my intStr(height) & linefeed
    set i to 0
    repeat with s in slides
      set i to i + 1
      set out to out & "SLIDE " & i & linefeed
      set out to out & my itemLine(s, "title")
      set out to out & my itemLine(s, "body")
    end repeat
    return out
  end tell
end tell
on itemLine(s, kind)
  try
    if kind is "title" then
      tell default title item of s
        set p to position
        return "EL|title|" & my intStr(item 1 of p) & "|" & my intStr(item 2 of p) & "|" & my intStr(width) & "|" & my intStr(height) & "|" & my intStr(size of object text) & "|" & (name of font of object text as string) & linefeed
      end tell
    else
      tell default body item of s
        set p to position
        return "EL|body|" & my intStr(item 1 of p) & "|" & my intStr(item 2 of p) & "|" & my intStr(width) & "|" & my intStr(height) & "|" & my intStr(size of object text) & "|" & (name of font of object text as string) & linefeed
      end tell
    end if
  on error
    return ""
  end try
end itemLine`
}

function pathScript(kind) {
  if (kind === 'powerpoint') return 'tell application "Microsoft PowerPoint" to if (count of presentations) > 0 then return POSIX path of (full name of active presentation as text)'
  return 'tell application "Keynote" to if (count of documents) > 0 then return POSIX path of (file of front document as alias)'
}

export async function frontDeckPath(bundle, run = osascript) {
  const kind = deckKind(bundle)
  if (!kind) return ''
  const hit = pathCache.get(kind)
  if (hit && Date.now() - hit.at < 8000) return hit.path
  const path = safeDeckPath((await run(pathScript(kind))).trim())
  pathCache.set(kind, { at: Date.now(), path })
  return path
}

export function safeDeckPath(value) {
  const path = String(value || '').trim()
  if (!path.startsWith('/') || path.includes('\0') || path.length > 1024) return ''
  if (!/\.(pptx|key)$/i.test(path)) return ''
  return path
}

/** 触发时才读。PowerPoint 优先实时界面，失败再读磁盘上的 pptx。 */
export async function readFrontDeck({ bundle, path = '', run = osascript } = {}) {
  const kind = deckKind(bundle, path)
  if (!kind) return null
  const script = kind === 'keynote' ? keynoteScript() : powerpointScript()
  const live = parseDeckText(await run(script), kind)
  if (live?.slides?.length) return live
  if (kind === 'powerpoint' && /\.pptx$/i.test(path)) {
    try { return readPptx(readFileSync(path)) } catch { return null }
  }
  return null
}

export function siblingPath(path, tag) {
  const ext = extname(path)
  const base = basename(path, ext)
  const dir = dirname(path)
  let dest = join(dir, `${base}-${tag}${ext}`)
  if (!existsSync(dest)) return dest
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(8, 14)
  return join(dir, `${base}-${tag}-${stamp}${ext}`)
}

function duplicate(src, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  cpSync(src, dest, { recursive: true })
}

/** 只写副本。原路径除了读取以外不会被打开来写。 */
export async function applyToCopy({ path, rule, run = osascript } = {}) {
  const src = safeDeckPath(path)
  if (!src) return { error: '这份文稿还没保存成文件，我没法先改副本。请先保存，再点一起改。' }
  if (!rule?.remainingSlides?.length) return { error: '没有还没改到的页。' }
  if (!existsSync(src)) return { error: '找不到文稿文件。' }
  const copyPath = siblingPath(src, '拾遗副本')
  if (/\.pptx$/i.test(src)) {
    const original = readFileSync(src)
    const entries = readZip(original)
    const { changedSlides } = applyRuleToEntries(entries, rule)
    if (!changedSlides.length) return { error: '副本里没找到还能改的标题或正文。' }
    writeFileSync(copyPath, writeZip(entries))
    if (!readFileSync(src).equals(original)) return { error: '原件被碰到了，已中止。' }
    return { copyPath, changedSlides, summary: previewSummary(changedSlides.length, copyPath) }
  }
  if (/\.key$/i.test(src)) {
    duplicate(src, copyPath)
    const out = await run(keynoteApplyScript(copyPath, rule))
    if (!/OK/.test(out)) {
      rmSync(copyPath, { recursive: true, force: true })
      return { error: '没能在 Keynote 副本里改。原件没动。请确认辅助功能和「允许控制 Keynote」都开着。' }
    }
    return { copyPath, changedSlides: rule.remainingSlides, summary: previewSummary(rule.remainingSlides.length, copyPath) }
  }
  return { error: '我只能改 Keynote 或 PowerPoint 的副本。' }
}

function keynoteApplyScript(copyPath, rule) {
  const slides = (rule.remainingSlides || []).filter(n => Number.isInteger(n) && n > 0).join(',')
  const hasPos = num(rule.set?.x) && num(rule.set?.y)
  const x = Math.round(rule.set?.x || 0)
  const y = Math.round(rule.set?.y || 0)
  const size = Math.round(rule.set?.fontSize || 0)
  const which = rule.placeholder === 'body' ? 'body' : 'title'
  const pos = hasPos ? `set position to {${x}, ${y}}` : ''
  const font = size ? `set size of object text to ${size}` : ''
  return `tell application "Keynote"
  set theDoc to open POSIX file ${asString(copyPath)}
  tell theDoc
    set targets to {${slides}}
    set i to 0
    repeat with s in slides
      set i to i + 1
      if targets contains i then
        try
          if ${asString(which)} is "body" then
            tell default body item of s
              ${pos}
              ${font}
            end tell
          else
            tell default title item of s
              ${pos}
              ${font}
            end tell
          end if
        end try
      end if
    end repeat
    save
  end tell
  return "OK"
end tell`
}

function num(n) { return typeof n === 'number' && Number.isFinite(n) }

export function previewSummary(n, copyPath) {
  return `已在副本「${basename(copyPath)}」里改了 ${n} 页。原件没动。如果应用里还有没保存的改动，先保存再让我改。`
}

/** 你确认之后才动原件。失败就保持原样，副本留在旁边。 */
export function commitReplacement(original, copy) {
  const src = safeDeckPath(original)
  const edited = safeDeckPath(copy)
  if (!src || !edited || !existsSync(src) || !existsSync(edited)) return { error: '找不到原件或副本。' }
  const backup = siblingPath(src, '替换前')
  const staging = siblingPath(src, '替换中')
  try { duplicate(edited, staging) }
  catch { return { error: '没能准备替换用的副本。原件没动。' } }
  try { renameSync(src, backup) }
  catch {
    rmSync(staging, { recursive: true, force: true })
    return { error: '原件正在使用，没替换。副本还在，可以先关掉文稿再确认。' }
  }
  try { renameSync(staging, src) }
  catch {
    try { renameSync(backup, src) } catch { /* 备份留在旁边 */ }
    return { error: '替换没完成，已尽量把原件放回去。请看旁边的备份。', backupPath: backup }
  }
  return { backupPath: backup, summary: `已换成改好的版本。原来的文件在「${basename(backup)}」，可以一步换回去。` }
}

export function revertReplacement(original, backup) {
  const src = safeDeckPath(original)
  const old = safeDeckPath(backup)
  if (!src || !old || !existsSync(src) || !existsSync(old)) return { error: '找不到可以换回去的备份。' }
  const aside = siblingPath(src, '换回中')
  try { renameSync(src, aside) }
  catch { return { error: '原件正在使用，没能换回。备份还在。' } }
  try { renameSync(old, src) }
  catch {
    try { renameSync(aside, src) } catch { /* 两边都留着 */ }
    return { error: '换回失败。请看旁边的文件，不要只留一份。' }
  }
  try { renameSync(aside, old) } catch { /* 改过的版本留在临时名字上 */ }
  return { summary: `已换回原来的文件。改过的版本在「${basename(old)}」。` }
}

export function discardCopy(copy) {
  const path = safeDeckPath(copy)
  if (!path || !existsSync(path)) return
  rmSync(path, { recursive: true, force: true })
}
