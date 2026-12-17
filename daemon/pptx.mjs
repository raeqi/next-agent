// 读、改 .pptx。pptx 是 zip 包着的 OOXML，这里只动形状的位置和字号。
// 用 Node 自带的 zlib，不拉 python-pptx：测试和 CI 不用另装 Python，
// 也不会把整份文稿交给外部进程。图片等未改动的条目按原压缩字节拷回去。
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { readFileSync, writeFileSync } from 'node:fs'

const EMU = 12700 // 1 磅
const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (~c) >>> 0
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i
  }
  throw new Error('不是 pptx/zip')
}

export function readZip(buf) {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const eocd = findEocd(input)
  const count = input.readUInt16LE(eocd + 10)
  if (count === 0xffff) throw new Error('这份 pptx 太大，暂不处理')
  let p = input.readUInt32LE(eocd + 16)
  const entries = []
  for (let i = 0; i < count; i++) {
    if (input.readUInt32LE(p) !== 0x02014b50) throw new Error('pptx 目录损坏')
    const method = input.readUInt16LE(p + 10)
    const crc = input.readUInt32LE(p + 16)
    const compSize = input.readUInt32LE(p + 20)
    const size = input.readUInt32LE(p + 24)
    const nameLen = input.readUInt16LE(p + 28)
    const extraLen = input.readUInt16LE(p + 30)
    const commentLen = input.readUInt16LE(p + 32)
    const localOff = input.readUInt32LE(p + 42)
    const name = input.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    if (name.includes('..') || name.startsWith('/')) throw new Error('pptx 路径不安全')
    const localNameLen = input.readUInt16LE(localOff + 26)
    const localExtraLen = input.readUInt16LE(localOff + 28)
    const dataOff = localOff + 30 + localNameLen + localExtraLen
    const comp = Buffer.from(input.subarray(dataOff, dataOff + compSize))
    entries.push({ name, method, crc, size, comp })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function inflateEntry(entry) {
  if (entry.method === 0) return entry.comp
  if (entry.method === 8) return inflateRawSync(entry.comp)
  throw new Error('不认识的压缩方式')
}

export function zipText(entries, name) {
  const entry = entries.find(item => item.name === name)
  if (!entry) return ''
  return inflateEntry(entry).toString('utf8')
}

function dosTime(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = (date.getFullYear() - 1980) << 9 | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

export function writeZip(entries) {
  const { time, day } = dosTime()
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    let method = entry.method
    let crc = entry.crc
    let comp = entry.comp
    let size = entry.size
    if (entry.rewritten != null) {
      const raw = Buffer.isBuffer(entry.rewritten) ? entry.rewritten : Buffer.from(String(entry.rewritten))
      comp = deflateRawSync(raw)
      method = 8
      crc = crc32(raw)
      size = raw.length
    }
    const name = Buffer.from(entry.name)
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(comp.length, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    name.copy(local, 30)
    locals.push(local, comp)
    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(day, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(comp.length, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centrals.push(central)
    offset += local.length + comp.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

function attr(block, tag, name) {
  const m = new RegExp(`<${tag}\\b[^>]*\\b${name}="([^"]*)"`).exec(block)
  return m ? m[1] : ''
}

function placeholderOf(block) {
  const type = (attr(block, 'p:ph', 'type') || '').toLowerCase()
  if (type === 'title' || type === 'ctrtitle') return 'title'
  if (type === 'subtitle') return 'subtitle'
  if (type === 'body' || type === 'obj' || type === 'object') return 'body'
  if (/<p:ph\b/.test(block)) return 'body'
  return ''
}

function shapesOf(xml) {
  const out = []
  const re = /<p:sp\b[\s\S]*?<\/p:sp>/g
  let m
  while ((m = re.exec(xml))) {
    const block = m[0]
    const x = Number(attr(block, 'a:off', 'x'))
    const y = Number(attr(block, 'a:off', 'y'))
    const w = Number(attr(block, 'a:ext', 'cx'))
    const h = Number(attr(block, 'a:ext', 'cy'))
    const sz = Number(attr(block, 'a:rPr', 'sz') || attr(block, 'a:defRPr', 'sz'))
    const font = attr(block, 'a:latin', 'typeface') || attr(block, 'a:ea', 'typeface')
    out.push({
      placeholder: placeholderOf(block),
      x: Number.isFinite(x) ? x / EMU : null,
      y: Number.isFinite(y) ? y / EMU : null,
      w: Number.isFinite(w) ? w / EMU : null,
      h: Number.isFinite(h) ? h / EMU : null,
      fontSize: Number.isFinite(sz) && sz ? sz / 100 : null,
      font: font || '',
      start: m.index,
      end: m.index + block.length,
      block,
    })
  }
  return out
}

function slideOrder(entries) {
  const rels = zipText(entries, 'ppt/_rels/presentation.xml.rels')
  const pres = zipText(entries, 'ppt/presentation.xml')
  const targets = new Map()
  for (const m of rels.matchAll(/Id="([^"]+)"[^>]*Target="([^"]*slides\/slide\d+\.xml)"/g)) {
    targets.set(m[1], `ppt/${m[2].replace(/^\//, '')}`)
  }
  for (const m of rels.matchAll(/Target="([^"]*slides\/slide\d+\.xml)"[^>]*Id="([^"]+)"/g)) {
    targets.set(m[2], `ppt/${m[1].replace(/^\//, '')}`)
  }
  const ordered = []
  for (const m of pres.matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)) {
    const name = targets.get(m[1])
    if (name) ordered.push(name)
  }
  if (ordered.length) return ordered
  return entries.map(e => e.name).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => {
    return Number(a.match(/slide(\d+)/)[1]) - Number(b.match(/slide(\d+)/)[1])
  })
}

function deckSize(entries) {
  const tag = /<p:sldSz\b[^>]*>/.exec(zipText(entries, 'ppt/presentation.xml'))?.[0] || ''
  const cx = Number(/cx="(\d+)"/.exec(tag)?.[1])
  const cy = Number(/cy="(\d+)"/.exec(tag)?.[1])
  if (!cx || !cy) return { w: 960, h: 540 }
  return { w: cx / EMU, h: cy / EMU }
}

/** 从已经打开的 zip 条目读结构。不含正文。 */
export function deckFromEntries(entries) {
  const { w, h } = deckSize(entries)
  const slides = []
  slideOrder(entries).forEach((name, i) => {
    const xml = zipText(entries, name)
    if (!xml) return
    const ordinal = {}
    const elements = shapesOf(xml).filter(shape => shape.x != null).map(shape => {
      const ph = shape.placeholder || 'object'
      ordinal[ph] = (ordinal[ph] || 0) + 1
      return {
        placeholder: ph, ordinal: ordinal[ph],
        x: shape.x, y: shape.y, w: shape.w, h: shape.h,
        fontSize: shape.fontSize, font: shape.font,
      }
    })
    slides.push({ index: i + 1, name, w, h, elements })
  })
  return { app: 'powerpoint', w, h, slides }
}

/** 从 pptx 字节读出每页形状的位置、大小、字体和占位角色。不含正文。 */
export function readPptx(buf) {
  return deckFromEntries(readZip(buf))
}

function setNumAttr(block, tag, name, value) {
  const re = new RegExp(`(<${tag}\\b[^>]*\\b${name}=")(-?\\d+)(")`)
  if (!re.test(block)) return block
  return block.replace(re, `$1${Math.round(value)}$3`)
}

function applyToShape(block, set) {
  let next = block
  if (num(set.x)) next = setNumAttr(next, 'a:off', 'x', set.x * EMU)
  if (num(set.y)) next = setNumAttr(next, 'a:off', 'y', set.y * EMU)
  if (num(set.w)) next = setNumAttr(next, 'a:ext', 'cx', set.w * EMU)
  if (num(set.h)) next = setNumAttr(next, 'a:ext', 'cy', set.h * EMU)
  if (num(set.fontSize)) next = next.replace(/(\bsz=")(\d+)(")/, `$1${Math.round(set.fontSize * 100)}$3`)
  if (set.font && /^[\p{L}\p{N} .+-]{1,40}$/u.test(set.font)) {
    if (/<a:latin\b[^>]*typeface="/.test(next)) next = next.replace(/(<a:latin\b[^>]*typeface=")[^"]*(")/, `$1${set.font}$2`)
  }
  return next
}

function num(n) { return typeof n === 'number' && Number.isFinite(n) }

/**
 * 把规则套到副本的剩余页。返回新的 zip 条目，不写原文件。
 * 只改规则点名的占位符（默认每页第一个），组内坐标不换算。
 */
export function applyRuleToEntries(entries, rule) {
  const deck = deckFromEntries(entries)
  const wanted = new Set(rule.remainingSlides || [])
  const ordinal = rule.ordinal || 1
  const changed = []
  for (const slide of deck.slides) {
    if (!wanted.has(slide.index)) continue
    const entry = entries.find(item => item.name === slide.name)
    if (!entry) continue
    let xml = inflateEntry(entry).toString('utf8')
    const shapes = shapesOf(xml)
    let count = 0
    let delta = 0
    for (const shape of shapes) {
      const ph = shape.placeholder || 'object'
      if (ph !== rule.placeholder) continue
      count += 1
      if (count !== ordinal) continue
      const updated = applyToShape(shape.block, rule.set || {})
      if (updated === shape.block) continue
      xml = xml.slice(0, shape.start + delta) + updated + xml.slice(shape.end + delta)
      delta += updated.length - shape.block.length
      changed.push(slide.index)
    }
    if (changed.includes(slide.index)) entry.rewritten = xml
  }
  return { changedSlides: changed }
}

export function readPptxFile(path) {
  return readPptx(readFileSync(path))
}

export function writePptxFile(path, entries) {
  writeFileSync(path, writeZip(entries))
}

/** 测试和兜底用的最小 pptx。每页一个标题形状，可选正文。 */
export function buildPptx({ w = 960, h = 540, slides }) {
  const entries = []
  const rels = []
  const sldIds = []
  const overrides = []
  slides.forEach((slide, i) => {
    const n = i + 1
    const rid = `rId${n + 1}`
    rels.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`)
    sldIds.push(`<p:sldId id="${256 + n}" r:id="${rid}"/>`)
    overrides.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
    const shapes = (slide.elements || []).map((el, j) => shapeXml(el, j + 2)).join('')
    entries.push({
      name: `ppt/slides/slide${n}.xml`, method: 0, crc: 0, size: 0, comp: Buffer.alloc(0),
      rewritten: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld></p:sld>`,
    })
  })
  entries.push({
    name: 'ppt/presentation.xml', method: 0, crc: 0, size: 0, comp: Buffer.alloc(0),
    rewritten: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst>${sldIds.join('')}</p:sldIdLst><p:sldSz cx="${Math.round(w * EMU)}" cy="${Math.round(h * EMU)}"/></p:presentation>`,
  })
  entries.push({
    name: 'ppt/_rels/presentation.xml.rels', method: 0, crc: 0, size: 0, comp: Buffer.alloc(0),
    rewritten: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`,
  })
  entries.push({
    name: '[Content_Types].xml', method: 0, crc: 0, size: 0, comp: Buffer.alloc(0),
    rewritten: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>${overrides.join('')}</Types>`,
  })
  return writeZip(entries)
}

function shapeXml(el, id) {
  const ph = el.placeholder === 'object' || !el.placeholder ? '' : `<p:ph type="${el.placeholder === 'title' ? 'title' : el.placeholder}"/>`
  const sz = Math.round((el.fontSize || 18) * 100)
  const font = el.font || 'Calibri'
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${Math.round((el.x || 0) * EMU)}" y="${Math.round((el.y || 0) * EMU)}"/><a:ext cx="${Math.round((el.w || 100) * EMU)}" cy="${Math.round((el.h || 40) * EMU)}"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr lang="zh-CN" sz="${sz}"><a:latin typeface="${font}"/><a:ea typeface="${font}"/></a:rPr><a:t>${el.text || '标题'}</a:t></a:r></a:p></p:txBody></p:sp>`
}
