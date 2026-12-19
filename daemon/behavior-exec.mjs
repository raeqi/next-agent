// 按数据形态执行：剪贴板批处理、本地文件副本、或只给步骤。
// 绝不静默跑模型给的任意命令。文件只写「…-拾遗副本」，确认后才替换原件。
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { readTextPreview, safeLocalPath } from './behavior-evidence.mjs'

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
  cpSync(src, dest)
}

export function createClipboard(io = {}) {
  let memory = ''
  return {
    read() {
      if (io.read) return io.read()
      if (process.env.SHIYI_DRY || process.platform !== 'darwin') return memory
      try { return execFileSync('pbpaste', { encoding: 'utf8', timeout: 2000 }) } catch { return memory }
    },
    write(text) {
      const value = String(text ?? '')
      memory = value
      if (io.write) { io.write(value); return }
      if (process.env.SHIYI_DRY || process.platform !== 'darwin') return
      execFileSync('pbcopy', { input: value, timeout: 2000 })
    },
  }
}

export function applyClipboardBatch({ result, clipboard }) {
  const text = String(result ?? '')
  if (!text.trim()) return { error: '没有可以写入剪贴板的整理结果。' }
  const previous = clipboard.read()
  clipboard.write(text)
  return {
    previousClipboard: previous,
    summary: '整理后的文本已经放进剪贴板，你可以直接粘贴。需要的话可以撤回到原来的剪贴板。',
  }
}

export function undoClipboard({ previousClipboard, clipboard }) {
  clipboard.write(previousClipboard ?? '')
  return { summary: '已把剪贴板换回原来的内容。' }
}

export function applyFileCopy({ path, replacementText }) {
  const src = safeLocalPath(path)
  if (!src) return { error: '还不知道当前窗口对应的本地文件，没法先改副本。' }
  if (!existsSync(src)) return { error: '找不到这份文件。' }
  const preview = readTextPreview(src, 80_000)
  if (!preview && replacementText == null) return { error: '这份文件不是可预览的文本，我只能给你步骤，不会直接改。' }
  const next = String(replacementText ?? '')
  if (!next) return { error: '没有可写入副本的改动说明。' }
  const original = readFileSync(src)
  const copyPath = siblingPath(src, '拾遗副本')
  writeFileSync(copyPath, next)
  if (!readFileSync(src).equals(original)) return { error: '原件被碰到了，已中止。' }
  return {
    copyPath,
    preview: next.slice(0, 1200),
    summary: `已在副本「${basename(copyPath)}」里改好。原件没动。你看过副本后再决定要不要替换。`,
  }
}

export function commitReplacement(original, copy) {
  const src = safeLocalPath(original)
  const edited = safeLocalPath(copy)
  if (!src || !edited || !existsSync(src) || !existsSync(edited)) return { error: '找不到原件或副本。' }
  const backup = siblingPath(src, '替换前')
  const staging = siblingPath(src, '替换中')
  try { duplicate(edited, staging) }
  catch { return { error: '没能准备替换用的副本。原件没动。' } }
  try { renameSync(src, backup) }
  catch {
    rmSync(staging, { force: true })
    return { error: '原件正在使用，没替换。副本还在，可以先关掉文件再确认。' }
  }
  try { renameSync(staging, src) }
  catch {
    try { renameSync(backup, src) } catch { /* 备份留在旁边 */ }
    return { error: '替换没完成，已尽量把原件放回去。请看旁边的备份。', backupPath: backup }
  }
  return { backupPath: backup, summary: `已换成改好的版本。原来的文件在「${basename(backup)}」，可以一步换回去。` }
}

export function revertReplacement(original, backup) {
  const src = safeLocalPath(original)
  const old = safeLocalPath(backup)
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
  const path = safeLocalPath(copy)
  if (!path || !existsSync(path)) return
  rmSync(path, { force: true })
}

export function guidedPreview(steps = []) {
  return (steps || []).map((step, i) => `${i + 1}. ${step}`).join('\n')
}
