// 桌宠页面用的元素构造和 markdown 子集（含出处标注）。

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v)
    else if (k === 'html') el.innerHTML = v
    else if (k === 'dataset') Object.assign(el.dataset, v)
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v)
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue
    el.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return el
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

const CITE = /\[来源:\s*([^\]#]+)#L(\d+)(?:-L?(\d+))?\]/g

function inline(text, cites) {
  let s = esc(text)
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>')
  s = s.replace(CITE, (_, path, a, b) => {
    if (!cites) return ''
    const key = `${path.trim()}#${a}`
    let i = cites.findIndex(c => c.key === key)
    if (i < 0) { cites.push({ key, path: path.trim(), line: Number(a), end: b ? Number(b) : Number(a) }); i = cites.length - 1 }
    return `<button class="cite" data-cite="${i}" title="${esc(path.trim())} 第 ${a} 行">${i + 1}</button>`
  })
  return s
}

/** markdown 子集 → 块数组。 */
export function mdBlocks(text) {
  const cites = []
  const blocks = []
  const lines = text.replace(/\r/g, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    let m
    if ((m = line.match(/^(#{1,4})\s+(.*)/))) blocks.push({ kind: 'h' + m[1].length, html: inline(m[2], cites), raw: line })
    else if (line.startsWith('>')) blocks.push({ kind: 'quote', html: inline(line.replace(/^>\s?/, ''), cites), raw: line })
    else if ((m = line.match(/^\s*[-*]\s+(?:\[( |x)\]\s+)?(.*)/))) blocks.push({ kind: 'li', check: m[1], html: inline(m[2], cites), raw: line })
    else if (line.trim().startsWith('|')) {
      const rows = []
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(lines[i++])
      i--
      const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
      const body = rows.filter(r => !/^\s*\|[\s:|-]+\|\s*$/.test(r))
      const [head, ...rest] = body
      const html = `<table><thead><tr>${cells(head).map(c => `<th>${inline(c, cites)}</th>`).join('')}</tr></thead><tbody>${rest.map(r => `<tr>${cells(r).map(c => `<td>${inline(c, cites)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      blocks.push({ kind: 'table', html, raw: rows.join('\n') })
    } else blocks.push({ kind: 'p', html: inline(line, cites), raw: line })
  }
  return { blocks, cites }
}

/** 把块数组渲染进容器；连续列表项合并进 ul。 */
export function renderBlocks(container, blocks) {
  container.replaceChildren()
  let ul = null
  for (const b of blocks) {
    const tag = { h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', quote: 'blockquote', li: 'li', table: 'div', p: 'p' }[b.kind]
    const el = h(tag, { class: `md-${b.kind}`, html: b.html })
    if (b.kind === 'li' && b.check !== undefined) el.classList.add('md-task', b.check === 'x' ? 'is-done' : 'is-todo')
    if (b.kind === 'li') {
      if (!ul) { ul = h('ul'); container.append(ul) }
      ul.append(el)
    } else { ul = null; container.append(el) }
  }
}
