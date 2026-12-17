// 把「编辑」菜单里的撤销/重做标题收成动作类型。
// 中英文菜单都能认。只留类型，不留原文，原文里也不该有用户打的字。

const RULES = [
  [/font\s*size|字体大小|字号|文字大小/i, 'font-size'],
  [/align|对齐|分布/i, 'align'],
  [/resize|缩放|调整大小|改变大小/i, 'resize'],
  [/\bmove\b|\bdrag\b|移动|拖移|拖动|拖曳/i, 'move'],
  [/typing|type\s*text|键入|输入文字|输入文本|打字/i, 'typing'],
  [/\bfont\b|字体|字形/i, 'font'],
  [/bold|italic|underline|加粗|斜体|下划线/i, 'style'],
  [/format|格式/i, 'format'],
  [/paste|粘贴/i, 'paste'],
  [/delete|删除|清除/i, 'delete'],
  [/insert|插入/i, 'insert'],
]

const UNDO = /^(?:undo|撤销|还原)\s*/i
const REDO = /^(?:redo|重做|恢复)\s*/i
const EMPTY = /^(?:$|不能|无法|can't|cannot|nothing)/i

/** @returns {{kind:'undo'|'redo', action:string}|null} */
export function normalizeUndoTitle(title) {
  const raw = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (!raw || raw.length > 80) return null
  let kind = null
  let rest = ''
  if (UNDO.test(raw)) { kind = 'undo'; rest = raw.replace(UNDO, '').trim() }
  else if (REDO.test(raw)) { kind = 'redo'; rest = raw.replace(REDO, '').trim() }
  else return null
  if (EMPTY.test(rest)) return null
  let action = 'other'
  for (const [re, name] of RULES) {
    if (re.test(rest)) { action = name; break }
  }
  return { kind, action }
}

/** 一串菜单标题 → 归一化序列。认不出的标题丢掉。 */
export function actionSequence(titles) {
  return (titles || []).map(normalizeUndoTitle).filter(Boolean)
}
