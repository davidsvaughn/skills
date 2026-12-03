// Image-folder mode: the images of one folder, their capture times and labels, and the comments on them, kept in
// one `annotations.md` in that folder. The file is the only store: it is parsed on every change and written whole
// on every edit. Coordinates are pixels of the original image, origin top left, so an agent can open the image and
// look at the spot. Crops of every mark are written to `.ann/` beside it; they are derived and rebuilt from the file.
//
// The format (see references/image-annotations.md):
//
//   # Annotations: <folder>                       <- everything before the first `## ` is kept as written
//   ## Folder                                      <- comments on the whole folder
//   ## <image file> · <label>                      <- one section per image with comments
//   - file: <image file>                           <- identifies the section; size, captured, label are rewritten
//   ### c3                                         <- one comment thread
//   - marks:                                       <- absent for a whole-image comment
//     - m1 rect x=120 y=40 w=200 h=60 · [crop](.ann/<stem>-c3-m1.png)
//   - you · 2026-12-03 10:14: the comment          <- entries; later lines of the text are indented two spaces
//   - you · 2026-12-03 10:16: a reply

import fs from 'node:fs'
import path from 'node:path'
import {EditError} from './edit.mjs'

export const STORE = 'annotations.md'
export const ANN_DIR = '.ann'
export const LABELS = 'labels.json'
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const CROP_RE = /-c\d+-m\d+\.png$/
export const SHAPES = ['pin', 'rect', 'ellipse', 'path']

// ---------------------------------------------------------------------------------------------------------
// Images: size from the file header, capture time from a screenshot name else the mtime, label from .ann/labels.json

export function isImageName(name) {
  return !name.startsWith('.') && IMAGE_EXT.has(path.extname(name).toLowerCase())
}

// Width and height from the header bytes: PNG, JPEG (first SOF marker), GIF, WebP (VP8, VP8L, VP8X).
export function imageSize(buf) {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) return {width: buf.readUInt32BE(16), height: buf.readUInt32BE(20)}
  if (buf.length >= 10 && buf.toString('latin1', 0, 3) === 'GIF') return {width: buf.readUInt16LE(6), height: buf.readUInt16LE(8)}
  if (buf.length >= 30 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const kind = buf.toString('latin1', 12, 16)
    if (kind === 'VP8 ') return {width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff}
    if (kind === 'VP8L') {
      const b = buf.readUInt32LE(21)
      return {width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1}
    }
    if (kind === 'VP8X') return {width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1}
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null
      const m = buf[i + 1]
      if (m === 0xff) {
        i++
        continue
      }
      const len = buf.readUInt16BE(i + 2)
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return {width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5)}
      i += 2 + len
    }
  }
  return null
}

// GNOME and similar screenshot names carry the local capture time: "Screenshot from 2026-12-02 19-26-21.png",
// "Screenshot_2026-12-02_19-26-21.png", "Screenshot_20261202_192621.png".
const NAME_TIME = [
  /^screenshot[ _-]*(?:from[ _-]*)?(\d{4})-(\d\d)-(\d\d)[ _T](\d\d)[-.:](\d\d)[-.:](\d\d)/i,
  /^screenshot[ _-]*(\d{4})(\d\d)(\d\d)[ _-](\d\d)(\d\d)(\d\d)/i,
]
export function timeFromName(name) {
  for (const re of NAME_TIME) {
    const m = re.exec(name)
    if (!m) continue
    const [y, mo, d, h, mi, s] = m.slice(1).map(Number)
    const t = new Date(y, mo - 1, d, h, mi, s)
    if (t.getMonth() === mo - 1 && t.getDate() === d) return t
  }
  return null
}

const pad = (n, w = 2) => String(Math.abs(n)).padStart(w, '0')

// 2026-12-02T19:26:21-05:00 in this process's time zone.
export function localIso(t) {
  const off = -t.getTimezoneOffset()
  const tz = `${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}${tz}`
}
export const utcIso = (t) => t.toISOString().replace(/\.\d{3}Z$/, 'Z')
export const localStamp = (t = new Date()) => `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`

export function readLabels(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, ANN_DIR, LABELS), 'utf8'))
    if (!j || typeof j !== 'object' || Array.isArray(j)) return {}
    return Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, v.trim()]))
  } catch {
    return {}
  }
}

const sizeCache = new Map() // `${abs}|${mtimeMs}|${size}` -> {width, height}

// The folder's images in capture order (ties by name), each {file, width, height, captured, source, label, mtimeMs}.
export function listImages(dir) {
  const labels = readLabels(dir)
  const out = []
  for (const name of fs.readdirSync(dir)) {
    if (!isImageName(name)) continue
    const abs = path.join(dir, name)
    let st
    try {
      st = fs.statSync(abs)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    const key = `${abs}|${st.mtimeMs}|${st.size}`
    let size = sizeCache.get(key)
    if (size === undefined) {
      try {
        size = imageSize(readHead(abs))
      } catch {
        size = null
      }
      sizeCache.set(key, size)
    }
    if (!size) continue // half-written or not really an image; it shows once it is complete
    const fromName = timeFromName(name)
    const t = fromName || new Date(st.mtimeMs)
    out.push({file: name, ...size, captured: t, source: fromName ? 'name' : 'mtime', label: labels[name] || null, mtimeMs: st.mtimeMs})
  }
  out.sort((a, b) => a.captured - b.captured || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return out
}

function readHead(abs) {
  // A JPEG's size marker can sit after a large EXIF block; the other formats have it in the first bytes.
  const fd = fs.openSync(abs, 'r')
  try {
    const n = /\.jpe?g$/i.test(abs) ? fs.fstatSync(fd).size : 64
    const buf = Buffer.alloc(Math.min(n, 64 << 20))
    const got = fs.readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, got)
  } finally {
    fs.closeSync(fd)
  }
}

// What changes the page without changing the store: the image list, their files, the labels.
export function listingStamp(dir, images = listImages(dir)) {
  let labels = ''
  try {
    labels = String(fs.statSync(path.join(dir, ANN_DIR, LABELS)).mtimeMs)
  } catch {}
  return images.map((i) => `${i.file}:${i.mtimeMs}`).join('|') + `#${labels}`
}

// ---------------------------------------------------------------------------------------------------------
// Shapes. Integers in image pixels. pin {x,y}; rect {x,y,w,h}; ellipse {cx,cy,rx,ry}; path {points: [[x,y], ...]}.

export function shapeText(s) {
  if (s.type === 'pin') return `pin x=${s.x} y=${s.y}`
  if (s.type === 'rect') return `rect x=${s.x} y=${s.y} w=${s.w} h=${s.h}`
  if (s.type === 'ellipse') return `ellipse cx=${s.cx} cy=${s.cy} rx=${s.rx} ry=${s.ry}`
  return `path points=${s.points.map(([x, y]) => `${x},${y}`).join(';')}`
}

export function parseShape(text) {
  const m = /^(pin|rect|ellipse|path)\s+(.*)$/.exec(text.trim())
  if (!m) return null
  const kv = Object.fromEntries([...m[2].matchAll(/(\w+)=(\S+)/g)].map((x) => [x[1], x[2]]))
  const n = (k) => (/^-?\d+$/.test(kv[k] ?? '') ? Number(kv[k]) : NaN)
  let s
  if (m[1] === 'pin') s = {type: 'pin', x: n('x'), y: n('y')}
  else if (m[1] === 'rect') s = {type: 'rect', x: n('x'), y: n('y'), w: n('w'), h: n('h')}
  else if (m[1] === 'ellipse') s = {type: 'ellipse', cx: n('cx'), cy: n('cy'), rx: n('rx'), ry: n('ry')}
  else {
    const pts = (kv.points || '').split(';').filter(Boolean).map((p) => p.split(',').map((v) => (/^-?\d+$/.test(v) ? Number(v) : NaN)))
    s = {type: 'path', points: pts}
  }
  return validShape(s) ? s : null
}

function validShape(s) {
  const ints = (...v) => v.every((x) => Number.isInteger(x))
  if (s.type === 'pin') return ints(s.x, s.y)
  if (s.type === 'rect') return ints(s.x, s.y, s.w, s.h) && s.w > 0 && s.h > 0
  if (s.type === 'ellipse') return ints(s.cx, s.cy, s.rx, s.ry) && s.rx > 0 && s.ry > 0
  if (s.type === 'path') return Array.isArray(s.points) && s.points.length >= 2 && s.points.every((p) => p.length === 2 && ints(...p))
  return false
}

// A shape from the page: numbers rounded to whole pixels and kept inside the image.
export function cleanShape(raw, img) {
  if (!raw || typeof raw !== 'object' || !SHAPES.includes(raw.type)) throw new EditError('A mark must be a pin, rectangle, ellipse or freehand path.')
  const W = img.width
  const H = img.height
  const cx = (v) => Math.min(W, Math.max(0, Math.round(Number(v))))
  const cy = (v) => Math.min(H, Math.max(0, Math.round(Number(v))))
  const num = (...v) => v.every((x) => Number.isFinite(Number(x)) && x !== null && x !== '')
  let s
  if (raw.type === 'pin') {
    if (!num(raw.x, raw.y)) throw new EditError('That pin has no position.')
    s = {type: 'pin', x: cx(raw.x), y: cy(raw.y)}
  } else if (raw.type === 'rect') {
    if (!num(raw.x, raw.y, raw.w, raw.h)) throw new EditError('That rectangle has no size.')
    const x0 = cx(Math.min(raw.x, raw.x + raw.w))
    const y0 = cy(Math.min(raw.y, raw.y + raw.h))
    const x1 = cx(Math.max(raw.x, raw.x + raw.w))
    const y1 = cy(Math.max(raw.y, raw.y + raw.h))
    s = {type: 'rect', x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0)}
  } else if (raw.type === 'ellipse') {
    if (!num(raw.cx, raw.cy, raw.rx, raw.ry)) throw new EditError('That ellipse has no size.')
    s = {type: 'ellipse', cx: cx(raw.cx), cy: cy(raw.cy), rx: Math.max(1, Math.round(Math.abs(raw.rx))), ry: Math.max(1, Math.round(Math.abs(raw.ry)))}
  } else {
    if (!Array.isArray(raw.points) || raw.points.length < 2 || !raw.points.every((p) => Array.isArray(p) && num(p[0], p[1]))) throw new EditError('That freehand mark has no path.')
    const pts = []
    for (const [x, y] of raw.points) {
      const p = [cx(x), cy(y)]
      const q = pts.at(-1)
      if (!q || q[0] !== p[0] || q[1] !== p[1]) pts.push(p)
    }
    if (pts.length < 2) throw new EditError('That freehand mark is a single point; use a pin.')
    s = {type: 'path', points: pts.slice(0, 2000)}
  }
  return s
}

// The box a shape covers, in image pixels.
export function shapeBox(s) {
  if (s.type === 'pin') return {x: s.x, y: s.y, w: 0, h: 0}
  if (s.type === 'rect') return {x: s.x, y: s.y, w: s.w, h: s.h}
  if (s.type === 'ellipse') return {x: s.cx - s.rx, y: s.cy - s.ry, w: 2 * s.rx, h: 2 * s.ry}
  const xs = s.points.map((p) => p[0])
  const ys = s.points.map((p) => p[1])
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return {x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y}
}

// The crop written for a mark: the shape's box with a margin (a fixed square around a pin), inside the image.
export function cropBox(s, img) {
  const b = shapeBox(s)
  const m = s.type === 'pin' ? 120 : Math.min(120, Math.max(16, Math.round(0.15 * Math.max(b.w, b.h))))
  const x0 = Math.max(0, b.x - m)
  const y0 = Math.max(0, b.y - m)
  const x1 = Math.min(img.width, b.x + b.w + m)
  const y1 = Math.min(img.height, b.y + b.h + m)
  return {x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0)}
}

export const cropName = (file, cid, mid) => `${path.basename(file, path.extname(file))}-${cid}-${mid}.png`
const canCrop = (file) => /\.(png|jpe?g)$/i.test(file)

// ---------------------------------------------------------------------------------------------------------
// Parse and write annotations.md

// {header, folder: [comments], images: Map file -> [comments], problems: [line numbers and why]}
// comment: {id, marks: [{id, shape}], entries: [{author, date, text}]}
export function parse(source) {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const model = {header: '', folder: [], images: new Map(), problems: []}
  const headerLines = []
  let i = 0
  while (i < lines.length && !lines[i].startsWith('## ')) headerLines.push(lines[i++])
  model.header = headerLines.join('\n').replace(/\s+$/, '')
  let section = null // {list}
  let pendingFile = null // an image section waits for its `- file:` line
  let comment = null
  let entry = null
  let inMarks = false
  let blanks = 0
  const bad = (n, why) => model.problems.push(`line ${n + 1}: ${why}`)
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('## ')) {
      comment = entry = null
      inMarks = false
      blanks = 0
      if (/^## Folder\s*$/.test(line)) {
        section = {list: model.folder}
        pendingFile = null
      } else {
        section = null
        pendingFile = {line: i}
      }
      continue
    }
    if (line.trim() === '') {
      if (entry) blanks++
      continue
    }
    const file = /^- file: (.+)$/.exec(line)
    if (file && pendingFile && !comment) {
      const name = file[1].replace(/ \(missing\)$/, '').trim()
      if (!model.images.has(name)) model.images.set(name, [])
      section = {list: model.images.get(name)}
      pendingFile = null
      continue
    }
    if (pendingFile) {
      if (/^- (size|captured|label|image): /.test(line)) continue
      if (line.startsWith('### ')) {
        bad(pendingFile.line, 'an image section has no "- file:" line')
        pendingFile = null
        section = {list: []}
      } else continue // unknown metadata before `- file:` is regenerated anyway
    }
    if (!section) continue
    if (!comment && /^- (size|captured|label|image): /.test(line)) continue // regenerated on write
    const head = /^### (c\d+)\b/.exec(line)
    if (head) {
      if ([...model.folder, ...[...model.images.values()].flat()].some((c) => c.id === head[1])) bad(i, `${head[1]} appears twice`)
      comment = {id: head[1], marks: [], entries: []}
      section.list.push(comment)
      entry = null
      inMarks = false
      blanks = 0
      continue
    }
    if (!comment) {
      bad(i, 'text outside a comment (comments start with "### c<number>")')
      continue
    }
    if (line === '- marks:') {
      inMarks = true
      entry = null
      continue
    }
    const mk = /^ {2}- (m\d+) (.*?)(?: · .*)?$/.exec(line)
    if (inMarks && mk) {
      const shape = parseShape(mk[2])
      if (!shape) bad(i, `${comment.id} ${mk[1]}: unreadable shape "${mk[2]}"`)
      else if (comment.marks.some((m) => m.id === mk[1])) bad(i, `${comment.id} ${mk[1]} appears twice`)
      else comment.marks.push({id: mk[1], shape})
      continue
    }
    const en = /^- (.+?) · (\d{4}-\d\d-\d\d \d\d:\d\d): ?(.*)$/.exec(line)
    if (en) {
      inMarks = false
      entry = {author: en[1].trim(), date: en[2], text: en[3]}
      comment.entries.push(entry)
      blanks = 0
      continue
    }
    if (entry && /^ {2}/.test(line)) {
      entry.text += '\n'.repeat(blanks + 1) + line.slice(2)
      blanks = 0
      continue
    }
    bad(i, `unreadable line in ${comment.id}: "${line.slice(0, 60)}"`)
  }
  for (const list of [model.folder, ...model.images.values()]) {
    for (const c of list) if (!c.entries.length) model.problems.push(`${c.id} has no comment text`)
  }
  return model
}

const encodeLink = (p) => p.split('/').map(encodeURIComponent).join('/')

function writeComment(c, file, imagesByName) {
  const out = [`### ${c.id}`]
  if (c.marks.length) {
    out.push('- marks:')
    const img = file && imagesByName.get(file)
    for (const m of c.marks) {
      let crop = ''
      if (img && canCrop(file)) crop = ` · [crop](${encodeLink(`${ANN_DIR}/${cropName(file, c.id, m.id)}`)})`
      out.push(`  - ${m.id} ${shapeText(m.shape)}${crop}`)
    }
  }
  for (const e of c.entries) {
    const [first, ...rest] = e.text.split('\n')
    out.push(`- ${e.author} · ${e.date}: ${first}`)
    for (const r of rest) out.push(r === '' ? '' : `  ${r}`)
  }
  return out.join('\n')
}

export function defaultHeader(dirName) {
  return [
    `# Annotations: ${dirName}`,
    '',
    'Written by /ann (image mode). Coordinates are pixels of the original image, origin at the top left.',
    'Each mark has a crop of its region in `.ann/`. How to read and address these: `references/image-annotations.md` in the ann skill.',
  ].join('\n')
}

// The whole file from the model. Image sections follow capture order; sections for images no longer in the folder
// are kept, after the others, marked missing.
export function serialize(model, images, dirName) {
  const byName = new Map(images.map((i) => [i.file, i]))
  const parts = [model.header || defaultHeader(dirName)]
  if (model.folder.length) parts.push('## Folder\n\n' + model.folder.map((c) => writeComment(c, null, byName)).join('\n\n'))
  const order = [...images.map((i) => i.file).filter((f) => model.images.get(f)?.length), ...[...model.images.keys()].filter((f) => !byName.has(f) && model.images.get(f).length)]
  for (const file of order) {
    const img = byName.get(file)
    const meta = [`- file: ${file}${img ? '' : ' (missing)'}`]
    if (img) {
      meta.push(`- size: ${img.width} × ${img.height} px`)
      meta.push(`- captured: ${localIso(img.captured)} local · ${utcIso(img.captured)} UTC (${img.source === 'name' ? 'from the file name' : 'file modification time'})`)
      if (img.label) meta.push(`- label: ${img.label}`)
    }
    const title = `## ${file}${img?.label ? ` · ${img.label}` : ''}`
    parts.push(`${title}\n\n${meta.join('\n')}\n\n${model.images.get(file).map((c) => writeComment(c, file, byName)).join('\n\n')}`)
  }
  return parts.join('\n\n') + '\n'
}

// ---------------------------------------------------------------------------------------------------------
// Edits: pure functions of the store text and the current image list, returning {source, summary}

function load(source) {
  const model = parse(source)
  if (model.problems.length) {
    throw new EditError(`${STORE} has lines ann cannot read, so it was not changed: ${model.problems.slice(0, 3).join('; ')}. Fix or remove them in the file.`)
  }
  return model
}

function find(model, id) {
  for (const [file, list] of [[null, model.folder], ...model.images]) {
    const c = list.find((x) => x.id === id)
    if (c) return {c, list, file}
  }
  throw new EditError('That comment is no longer in the file.')
}

function nextId(model) {
  let n = 0
  for (const list of [model.folder, ...model.images.values()]) for (const c of list) n = Math.max(n, Number(c.id.slice(1)))
  return `c${n + 1}`
}

const nextMark = (c) => `m${c.marks.reduce((n, m) => Math.max(n, Number(m.id.slice(1))), 0) + 1}`

function cleanText(text) {
  if (typeof text !== 'string' || !text.trim()) throw new EditError('Type a comment first.')
  return text.replace(/\r\n?/g, '\n').replace(/\s+$/, '').replace(/^\n+/, '')
}

function imageOf(images, file) {
  const img = images.find((i) => i.file === file)
  if (!img) throw new EditError(`${file} is not in the folder any more.`)
  return img
}

// ctx: {images, dirName, author, now}
export const imageEdits = {
  comment(source, b, ctx) {
    const model = load(source)
    const text = cleanText(b.text)
    const id = nextId(model)
    const c = {id, marks: [], entries: [{author: ctx.author, date: localStamp(ctx.now), text}]}
    if (b.image == null) {
      if (b.marks?.length) throw new EditError('A folder comment has no marks.')
      model.folder.push(c)
      return {model, summary: `${id} on the folder`}
    }
    const img = imageOf(ctx.images, b.image)
    for (const raw of b.marks || []) c.marks.push({id: nextMark(c), shape: cleanShape(raw, img)})
    if (!model.images.has(img.file)) model.images.set(img.file, [])
    model.images.get(img.file).push(c)
    return {model, summary: `${id} on ${img.file}${c.marks.length ? ` with ${c.marks.length} mark${c.marks.length === 1 ? '' : 's'}` : ''}`}
  },
  reply(source, b, ctx) {
    const model = load(source)
    const {c} = find(model, b.comment)
    c.entries.push({author: ctx.author, date: localStamp(ctx.now), text: cleanText(b.text)})
    return {model, summary: `reply on ${c.id}`}
  },
  edit(source, b) {
    const model = load(source)
    const {c} = find(model, b.comment)
    const e = c.entries[b.entry]
    if (!e) throw new EditError('That comment is no longer in the file.')
    e.text = cleanText(b.text)
    return {model, summary: `edited ${c.id} #${b.entry + 1}`}
  },
  delete(source, b) {
    const model = load(source)
    const {c, list} = find(model, b.comment)
    if (!c.entries[b.entry]) throw new EditError('That comment is no longer in the file.')
    c.entries.splice(b.entry, 1)
    if (!c.entries.length) list.splice(list.indexOf(c), 1)
    return {model, summary: c.entries.length ? `deleted ${c.id} #${b.entry + 1}` : `deleted ${c.id}`}
  },
  resolve(source, b) {
    const model = load(source)
    const {c, list} = find(model, b.comment)
    list.splice(list.indexOf(c), 1)
    return {model, summary: `resolved ${c.id}`}
  },
  addmark(source, b, ctx) {
    const model = load(source)
    const {c, file} = find(model, b.comment)
    if (!file) throw new EditError('A folder comment has no marks; comment on an image instead.')
    if (b.image != null && b.image !== file) throw new EditError(`${c.id} is on ${file}; a comment's marks stay on one image.`)
    const m = {id: nextMark(c), shape: cleanShape(b.shape, imageOf(ctx.images, file))}
    c.marks.push(m)
    return {model, summary: `${c.id} ${m.id} added`}
  },
  mark(source, b, ctx) {
    const model = load(source)
    const {c, file} = find(model, b.comment)
    const m = c.marks.find((x) => x.id === b.mark)
    if (!m) throw new EditError('That mark is no longer in the file.')
    const shape = cleanShape(b.shape, imageOf(ctx.images, file))
    if (shape.type !== m.shape.type) throw new EditError('A mark keeps its kind; delete it and draw another.')
    m.shape = shape
    return {model, summary: `${c.id} ${m.id} moved`}
  },
  deletemark(source, b) {
    const model = load(source)
    const {c} = find(model, b.comment)
    const k = c.marks.findIndex((x) => x.id === b.mark)
    if (k < 0) throw new EditError('That mark is no longer in the file.')
    c.marks.splice(k, 1)
    return {model, summary: c.marks.length ? `${c.id} ${b.mark} deleted` : `${c.id} ${b.mark} deleted; ${c.id} is now on the whole image`}
  },
}

export function applyImageEdit(name, source, body, ctx) {
  const {model, summary} = imageEdits[name](source, body, ctx)
  return {source: serialize(model, ctx.images, ctx.dirName), summary}
}

// ---------------------------------------------------------------------------------------------------------
// Crops: .ann/<image stem>-<comment>-<mark>.png for every mark on a PNG or JPEG. Derived from the store; files of
// that pattern that no mark names are removed, nothing else in .ann is touched.

export function wantedCrops(model, images) {
  const byName = new Map(images.map((i) => [i.file, i]))
  const want = new Map()
  for (const [file, list] of model.images) {
    const img = byName.get(file)
    if (!img || !canCrop(file)) continue
    for (const c of list) for (const m of c.marks) want.set(cropName(file, c.id, m.id), {img, box: cropBox(m.shape, img)})
  }
  return want
}

export async function syncCrops(dir, model, images, memo, log = () => {}) {
  const want = wantedCrops(model, images)
  const annDir = path.join(dir, ANN_DIR)
  let existing = []
  try {
    existing = fs.readdirSync(annDir)
  } catch {}
  for (const name of existing) {
    if (CROP_RE.test(name) && !want.has(name)) {
      try {
        fs.unlinkSync(path.join(annDir, name))
        memo.delete(name)
      } catch {}
    }
  }
  const todo = [...want].filter(([name, w]) => memo.get(name) !== `${w.img.file}|${w.img.mtimeMs}|${JSON.stringify(w.box)}` || !existing.includes(name))
  if (!todo.length) return 0
  const {PNG} = await import('pngjs')
  fs.mkdirSync(annDir, {recursive: true})
  const decoded = new Map()
  let n = 0
  for (const [name, {img, box}] of todo) {
    try {
      let px = decoded.get(img.file)
      if (!px) {
        const buf = fs.readFileSync(path.join(dir, img.file))
        if (/\.png$/i.test(img.file)) px = PNG.sync.read(buf)
        else {
          const jpeg = (await import('jpeg-js')).default
          px = jpeg.decode(buf, {useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024})
        }
        decoded.set(img.file, px)
      }
      const out = new PNG({width: box.w, height: box.h})
      const W = px.width
      for (let y = 0; y < box.h; y++) {
        const from = ((box.y + y) * W + box.x) * 4
        out.data.set(px.data.subarray(from, from + box.w * 4), y * box.w * 4)
      }
      const tmp = path.join(annDir, `.${name}.tmp`)
      fs.writeFileSync(tmp, PNG.sync.write(out))
      fs.renameSync(tmp, path.join(annDir, name))
      memo.set(name, `${img.file}|${img.mtimeMs}|${JSON.stringify(box)}`)
      n++
    } catch (e) {
      log(`crop ${name}: ${e.message}`)
    }
  }
  return n
}
