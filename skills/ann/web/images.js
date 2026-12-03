// The image-folder page. Every image of the folder in capture order, with its marks (pins, rectangles, ellipses,
// freehand paths) drawn in an SVG whose viewBox is the image's own pixel size, so every coordinate here and in the
// file is an original-image pixel whatever the zoom. Comments are cards beside their image, with a leader line to
// each of their marks. All state is the document the server sends; every action posts an edit and re-renders from
// the response. The composer is one element moved between blocks, so a re-render never destroys typed text.
'use strict'

const $ = (sel, el = document) => el.querySelector(sel)
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)]
const NS = 'http://www.w3.org/2000/svg'
const imagesEl = $('#images')
const folderCards = $('#folder-cards')
const composerEl = $('#composer')
const textEl = $('#composer-text')
const narrow = matchMedia('(max-width: 1000px)')
const DRAFT_KEY = `ann-images:${location.pathname}`

const state = {
  doc: null,
  connected: false,
  busy: false,
  client: null,
  dictation: {available: false, reason: 'Not connected.'},
  tool: 'select',
  composer: null, // {mode: new|image|folder|reply|edit, key, file, marks, comment, entry, original, stale}
  drafts: new Map(),
  sel: null, // {comment, mark} or {comment} (a card), or {pending: index} (an unsaved mark)
  addTo: null, // a comment id waiting for one more mark
  drag: null, // the pointer gesture in progress
  override: null, // {comment, mark, shape} shown until the server's answer arrives
  restored: false,
}
const blocks = new Map() // file -> {el, stage, svg, leaders, margin, img}
const imgCache = new Map() // url -> <img>, so a re-render never reloads an image

const dict = annDictation({
  textEl,
  micEl: $('#mic'),
  hintEl: $('#composer-hint'),
  post,
  layout: () => layout(),
  showError: (m) => showError(m),
  hideError: () => ($('#composer-error').hidden = true),
  connected: () => state.connected,
  client: () => state.client,
  info: () => state.dictation,
  composerOpen: () => !!state.composer,
})

// ---------------------------------------------------------------------------------------------------------
// Server

async function getDoc() {
  const r = await fetch('api/doc', {cache: 'no-store'})
  if (!r.ok) throw new Error(`api/doc ${r.status}`)
  return r.json()
}

async function post(path, body) {
  const r = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})
  let j = {}
  try {
    j = await r.json()
  } catch {}
  return {ok: r.ok, status: r.status, ...j}
}

function connect() {
  const es = new EventSource('api/events')
  es.addEventListener('hello', async (e) => {
    const {rev, client, dictation} = JSON.parse(e.data)
    state.client = client
    if (dictation) state.dictation = dictation
    setConnected(true)
    if (!state.doc || state.doc.rev !== rev) applyDoc(await getDoc())
  })
  es.addEventListener('dictation', (e) => dict.onEvent(JSON.parse(e.data)))
  es.addEventListener('doc', async (e) => {
    const {rev} = JSON.parse(e.data)
    if (state.doc && state.doc.rev === rev) return
    applyDoc(await getDoc())
  })
  es.onerror = () => setConnected(false)
}

function setConnected(on) {
  state.connected = on
  document.body.classList.toggle('offline', !on)
  setStatus(on ? 'connected' : 'lost', on ? 'connected' : 'server stopped')
  for (const b of [$('#general'), $('#undo')]) b.disabled = !on
  if (!on && dict.active) dict.end('The server connection dropped, so dictation stopped. The text so far is kept.')
  dict.render()
}

let statusTimer = null
function setStatus(name, text, revertMs = 0) {
  const el = $('#status')
  el.dataset.state = name
  el.textContent = text
  clearTimeout(statusTimer)
  if (revertMs) statusTimer = setTimeout(() => setConnected(state.connected), revertMs)
}

let toastTimer = null
function toast(msg, ms = 2800) {
  const el = $('#toast')
  el.textContent = msg
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (el.hidden = true), ms)
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v
    else if (k === 'text') e.textContent = v
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
    else if (v != null) e.setAttribute(k, v)
  }
  for (const c of children) if (c != null) e.append(c)
  return e
}

function svg(tag, attrs = {}) {
  const e = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v)
  return e
}

// ---------------------------------------------------------------------------------------------------------
// Lookups

function allComments() {
  const d = state.doc
  const out = d.folder.map((c) => ({c, file: null}))
  for (const img of d.images) for (const c of img.comments) out.push({c, file: img.file})
  for (const m of d.missing) for (const c of m.comments) out.push({c, file: m.file, missing: true})
  return out
}
const findComment = (id) => allComments().find((x) => x.c.id === id) || null
const imageOf = (file) => state.doc.images.find((i) => i.file === file) || null

// ---------------------------------------------------------------------------------------------------------
// Rendering

function applyDoc(d) {
  const y = window.scrollY
  const prev = state.doc
  const hadFocus = document.activeElement === textEl
  state.doc = d
  state.override = null
  document.title = `${d.name} · ann`
  $('#title').textContent = `${d.name}/`
  $('#title').title = d.file
  $('#folder-store').textContent = d.store
  const probs = $('#problems')
  probs.hidden = !d.problems.length
  probs.textContent = d.problems.length ? `annotations.md has lines ann cannot read, so edits are refused until they are fixed: ${d.problems.join('; ')}` : ''
  document.body.append(composerEl) // out of the blocks while they are rebuilt
  renderFolder()
  renderImages()
  renderCount()
  if (prev && state.composer) composerDocChanged()
  if (!state.restored) restoreDraft()
  placeComposer()
  if (state.sel && !selectionExists(state.sel)) state.sel = null
  if (state.addTo && !findComment(state.addTo)) setAddTo(null)
  drawAll()
  window.scrollTo(0, y)
  layout()
  if (hadFocus) textEl.focus({preventScroll: true})
}

function renderCount() {
  const n = allComments().reduce((k, x) => k + x.c.entries.length, 0)
  $('#count').textContent = `${state.doc.images.length} image${state.doc.images.length === 1 ? '' : 's'} · ${n ? `${n} comment${n === 1 ? '' : 's'}` : 'no comments'}`
}

function renderFolder() {
  folderCards.textContent = ''
  for (const c of state.doc.folder) folderCards.append(card(c, null))
}

function fmtLocal(iso) {
  return iso.replace('T', ' ').replace(/([+-]\d\d:\d\d|Z)$/, '')
}

function renderImages() {
  imagesEl.textContent = ''
  blocks.clear()
  let prevLabel
  state.doc.images.forEach((img, k) => {
    if (k > 0 && img.label !== prevLabel) imagesEl.append(el('div', {class: 'label-divider'}, el('span', {text: img.label ? `label ${img.label}` : 'no label'})))
    prevLabel = img.label
    imagesEl.append(imageBlock(img))
  })
  for (const m of state.doc.missing) {
    const b = el('section', {class: 'img-block missing'})
    b.append(el('div', {class: 'img-head'}, el('span', {class: 'img-name', text: m.file}), el('span', {class: 'img-size', text: 'not in the folder any more; its comments are kept in annotations.md'})))
    const cards = el('div', {class: 'folder-cards'})
    for (const c of m.comments) cards.append(card(c, m.file))
    b.append(cards)
    imagesEl.append(b)
  }
}

function imageBlock(img) {
  const block = el('section', {class: 'img-block', 'data-file': img.file})
  const head = el(
    'div',
    {class: 'img-head'},
    el('span', {class: 'img-name', text: img.file}),
    el('span', {class: 'img-time', text: fmtLocal(img.local), title: `local ${img.local} · UTC ${img.utc} · ${img.source === 'name' ? 'from the file name' : 'file modification time'}`}),
    img.label ? el('span', {class: 'img-label', text: img.label, title: 'label from .ann/labels.json'}) : null,
    el('span', {class: 'img-size', text: `${img.width} × ${img.height} px`}),
    el('button', {class: 'link-btn', type: 'button', text: 'Comment on image', onclick: () => openComposer('image', {file: img.file})}),
  )
  let pic = imgCache.get(img.url)
  if (!pic) {
    pic = el('img', {src: img.url, alt: img.file, width: img.width, height: img.height, draggable: 'false', decoding: 'async'})
    pic.addEventListener('load', () => layout(), {once: true})
    imgCache.set(img.url, pic)
  }
  const overlay = svg('svg', {class: 'overlay', viewBox: `0 0 ${img.width} ${img.height}`, preserveAspectRatio: 'none'})
  const stage = el('div', {class: 'stage', style: `max-width: ${img.width}px`}, pic, overlay)
  const leaders = svg('svg', {class: 'leaders'})
  const margin = el('aside', {class: 'margin'})
  for (const c of img.comments) margin.append(card(c, img.file))
  block.append(head, el('div', {class: 'img-row'}, stage, leaders, margin))
  const b = {el: block, stage, svg: overlay, leaders, margin, img}
  blocks.set(img.file, b)
  overlay.addEventListener('pointerdown', (e) => pointerDown(e, b))
  overlay.addEventListener('pointermove', (e) => pointerMove(e, b))
  overlay.addEventListener('pointerup', (e) => pointerUp(e, b))
  overlay.addEventListener('pointercancel', () => cancelDrag())
  overlay.addEventListener('mouseover', (e) => {
    const g = e.target.closest('g[data-c]')
    if (g) setHot(g.dataset.c, true)
  })
  overlay.addEventListener('mouseout', (e) => {
    const g = e.target.closest('g[data-c]')
    if (g) setHot(g.dataset.c, false)
  })
  return block
}

const SHAPE_NAME = {pin: 'pin', rect: 'rectangle', ellipse: 'ellipse', path: 'freehand'}

function card(c, file) {
  const x = el('div', {class: 'card' + (state.sel?.comment === c.id ? ' sel' : ''), 'data-c': c.id})
  const where = file === null ? 'whole folder' : c.marks.length ? `${c.marks.length} mark${c.marks.length === 1 ? '' : 's'}` : 'whole image'
  x.append(el('div', {class: 'card-head'}, el('span', {class: 'kind', text: c.id}), el('span', {class: 'where', text: where})))
  if (c.marks.length) {
    const list = el('div', {class: 'marklist'})
    for (const m of c.marks) {
      const chip = el(
        'span',
        {class: 'markchip' + (state.sel?.comment === c.id && state.sel.mark === m.id ? ' chosen' : ''), title: 'Select this mark', onclick: () => select({comment: c.id, mark: m.id})},
        `${m.id} ${SHAPE_NAME[m.shape.type]}`,
        el('button', {type: 'button', title: `Delete mark ${m.id}`, text: '×', onclick: (e) => (e.stopPropagation(), deleteMark(c.id, m.id))}),
      )
      list.append(chip)
    }
    x.append(list)
  }
  const list = el('div', {class: 'comments'})
  c.entries.forEach((en, i) => {
    const editing = state.composer?.mode === 'edit' && state.composer.comment === c.id && state.composer.entry === i
    const item = el('div', {class: 'comment' + (editing ? ' editing' : '')})
    const meta = el('div', {class: 'meta'}, el('b', {text: en.author}), el('span', {text: en.date}))
    meta.append(
      el(
        'span',
        {class: 'actions'},
        el('button', {class: 'link-btn', type: 'button', text: 'Edit', onclick: () => openComposer('edit', {comment: c.id, entry: i, original: en.text})}),
        el('button', {class: 'link-btn danger', type: 'button', text: 'Delete', onclick: () => act('api/delete', {comment: c.id, entry: i}, 'deleted')}),
      ),
    )
    item.append(meta, el('div', {class: 'text', text: en.text}))
    list.append(item)
  })
  x.append(list)
  const acts = el('div', {class: 'card-actions'}, el('button', {class: 'link-btn', type: 'button', text: 'Reply', onclick: () => openComposer('reply', {comment: c.id})}))
  if (file && imageOf(file)) acts.append(el('button', {class: 'link-btn', type: 'button', text: 'Add mark', title: 'Draw one more mark for this comment on its image', onclick: () => setAddTo(c.id)}))
  acts.append(el('button', {class: 'link-btn', type: 'button', text: 'Resolve', onclick: () => act('api/resolve', {comment: c.id}, 'resolved')}))
  x.append(acts)
  x.addEventListener('mouseenter', () => setHot(c.id, true))
  x.addEventListener('mouseleave', () => setHot(c.id, false))
  x.addEventListener('click', (e) => {
    if (e.target.closest('button, .markchip')) return
    if (state.sel?.comment !== c.id && c.marks.length) select({comment: c.id})
  })
  return x
}

function setHot(id, on) {
  for (const g of $$(`[data-c="${id}"]`)) g.classList.toggle('hot', on)
}

function focusCard(id) {
  const c = $(`.card[data-c="${id}"]`)
  if (!c) return
  c.scrollIntoView({block: 'nearest', behavior: 'smooth'})
  c.classList.add('focus')
  setTimeout(() => c.classList.remove('focus'), 1200)
}

// ---------------------------------------------------------------------------------------------------------
// Shapes, in image pixels

function bbox(s) {
  if (s.type === 'pin') return {x: s.x, y: s.y, w: 0, h: 0}
  if (s.type === 'rect') return {x: s.x, y: s.y, w: s.w, h: s.h}
  if (s.type === 'ellipse') return {x: s.cx - s.rx, y: s.cy - s.ry, w: 2 * s.rx, h: 2 * s.ry}
  const xs = s.points.map((p) => p[0])
  const ys = s.points.map((p) => p[1])
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return {x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y}
}

function translate(s, dx, dy) {
  if (s.type === 'pin') return {...s, x: s.x + dx, y: s.y + dy}
  if (s.type === 'rect') return {...s, x: s.x + dx, y: s.y + dy}
  if (s.type === 'ellipse') return {...s, cx: s.cx + dx, cy: s.cy + dy}
  return {...s, points: s.points.map(([x, y]) => [x + dx, y + dy])}
}

// The shape stretched from box `a` to box `b`.
function reshape(s, a, b) {
  if (s.type === 'rect') return {type: 'rect', x: b.x, y: b.y, w: b.w, h: b.h}
  if (s.type === 'ellipse') return {type: 'ellipse', cx: b.x + b.w / 2, cy: b.y + b.h / 2, rx: b.w / 2, ry: b.h / 2}
  if (s.type === 'path') {
    const fx = (x) => (a.w ? b.x + ((x - a.x) * b.w) / a.w : b.x + b.w / 2)
    const fy = (y) => (a.h ? b.y + ((y - a.y) * b.h) / a.h : b.y + b.h / 2)
    return {type: 'path', points: s.points.map(([x, y]) => [fx(x), fy(y)])}
  }
  return s
}

function rounded(s) {
  const r = Math.round
  if (s.type === 'pin') return {type: 'pin', x: r(s.x), y: r(s.y)}
  if (s.type === 'rect') return {type: 'rect', x: r(s.x), y: r(s.y), w: Math.max(1, r(s.w)), h: Math.max(1, r(s.h))}
  if (s.type === 'ellipse') return {type: 'ellipse', cx: r(s.cx), cy: r(s.cy), rx: Math.max(1, r(s.rx)), ry: Math.max(1, r(s.ry))}
  return {type: 'path', points: s.points.map(([x, y]) => [r(x), r(y)])}
}

const sameShape = (a, b) => JSON.stringify(rounded(a)) === JSON.stringify(rounded(b))

// Image pixels per screen pixel for a block, so handles and pins keep their screen size.
function scaleOf(b) {
  const w = b.svg.getBoundingClientRect().width
  return w ? b.img.width / w : 1
}

function toImg(e, b) {
  const r = b.svg.getBoundingClientRect()
  const x = ((e.clientX - r.left) * b.img.width) / r.width
  const y = ((e.clientY - r.top) * b.img.height) / r.height
  return [Math.min(b.img.width, Math.max(0, x)), Math.min(b.img.height, Math.max(0, y))]
}

// ---------------------------------------------------------------------------------------------------------
// Drawing the overlays

function shapeEls(s, k) {
  if (s.type === 'pin') return [svg('circle', {class: 'pin', cx: s.x, cy: s.y, r: 7 * k})]
  if (s.type === 'rect') return [svg('rect', {class: 'mk', x: s.x, y: s.y, width: s.w, height: s.h})]
  if (s.type === 'ellipse') return [svg('ellipse', {class: 'mk', cx: s.cx, cy: s.cy, rx: s.rx, ry: s.ry})]
  const pts = s.points.map((p) => p.join(',')).join(' ')
  return [svg('polyline', {class: 'mk line', points: pts}), svg('polyline', {class: 'hit', points: pts})]
}

function handles(s, k) {
  if (s.type === 'pin') return []
  const b = bbox(s)
  const z = 9 * k
  return [
    [b.x, b.y],
    [b.x + b.w, b.y],
    [b.x + b.w, b.y + b.h],
    [b.x, b.y + b.h],
  ].map(([x, y], h) => svg('rect', {class: 'handle', 'data-h': h, x: x - z / 2, y: y - z / 2, width: z, height: z}))
}

// The shape a mark shows now: being dragged, waiting for the server, or as saved.
function liveShape(cid, m) {
  const d = state.drag
  if (d && d.moved && d.comment === cid && d.mark === m.id) return d.shape
  const o = state.override
  if (o && o.comment === cid && o.mark === m.id) return o.shape
  return m.shape
}

function pendingMarks(file) {
  const cm = state.composer
  return cm && cm.mode === 'new' && cm.file === file ? cm.marks : []
}

function drawAll() {
  for (const b of blocks.values()) drawOverlay(b)
}

function drawOverlay(b) {
  const o = b.svg
  o.textContent = ''
  const k = scaleOf(b)
  const sel = state.sel
  const comments = [...b.img.comments].sort((x, y) => (x.id === sel?.comment) - (y.id === sel?.comment)) // the selected one on top
  for (const c of comments) {
    const g = svg('g', {'data-c': c.id, class: sel?.comment === c.id ? 'sel' : null})
    for (const m of c.marks) {
      const s = liveShape(c.id, m)
      const mg = svg('g', {'data-m': m.id})
      for (const e of shapeEls(s, k)) mg.append(e)
      if (sel?.comment === c.id && sel.mark === m.id) {
        for (const e of mg.children) e.classList.add('chosen')
        for (const h of handles(s, k)) mg.append(h)
      }
      g.append(mg)
    }
    o.append(g)
  }
  const pend = pendingMarks(b.img.file)
  if (pend.length) {
    const g = svg('g', {class: 'pending', 'data-c': 'new'})
    pend.forEach((s0, i) => {
      const d = state.drag
      const s = d && d.moved && d.pending === i ? d.shape : s0
      const mg = svg('g', {'data-p': i})
      for (const e of shapeEls(s, k)) mg.append(e)
      if (sel?.pending === i) for (const h of handles(s, k)) mg.append(h)
      g.append(mg)
    })
    o.append(g)
  }
  const d = state.drag
  if (d && d.kind === 'draw' && d.block === b && d.shape) {
    for (const e of shapeEls(d.shape, k)) {
      e.setAttribute('class', `drawing${d.shape.type === 'path' ? ' line' : ''}`)
      o.append(e)
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Pointer gestures on an image: draw with a tool, or select, move and resize with Select

function drawingTool() {
  if (state.addTo && state.tool === 'select') return 'rect'
  return state.tool === 'select' ? null : state.tool
}

function pointerDown(e, b) {
  if (e.button !== 0 || !state.connected) return
  const p = toImg(e, b)
  const tool = drawingTool()
  if (tool) {
    e.preventDefault()
    if (tool === 'pin') return finishDraw(b, {type: 'pin', x: p[0], y: p[1]})
    state.drag = {kind: 'draw', block: b, tool, p0: p, points: [p], shape: null, shift: e.shiftKey}
    b.svg.setPointerCapture(e.pointerId)
    return
  }
  const h = e.target.closest('[data-h]')
  const mg = e.target.closest('[data-m], [data-p]')
  if (h && mg) {
    e.preventDefault()
    const t = targetOf(mg, b)
    const box = bbox(t.shape)
    const corners = [
      [box.x, box.y],
      [box.x + box.w, box.y],
      [box.x + box.w, box.y + box.h],
      [box.x, box.y + box.h],
    ]
    state.drag = {kind: 'resize', block: b, ...t, orig: t.shape, box, fixed: corners[(+h.dataset.h + 2) % 4], shape: t.shape, moved: false}
    b.svg.setPointerCapture(e.pointerId)
    return
  }
  if (mg) {
    e.preventDefault()
    const t = targetOf(mg, b)
    select(t.pending != null ? {pending: t.pending} : {comment: t.comment, mark: t.mark}, false)
    state.drag = {kind: 'move', block: b, ...t, orig: t.shape, p0: p, shape: t.shape, moved: false}
    b.svg.setPointerCapture(e.pointerId)
    return
  }
  if (state.sel) select(null)
}

function targetOf(mg, b) {
  if (mg.dataset.p != null) {
    const i = +mg.dataset.p
    return {pending: i, shape: pendingMarks(b.img.file)[i]}
  }
  const cid = mg.closest('g[data-c]').dataset.c
  const c = b.img.comments.find((x) => x.id === cid)
  const m = c.marks.find((x) => x.id === mg.dataset.m)
  return {comment: cid, mark: m.id, shape: liveShape(cid, m)}
}

function pointerMove(e, b) {
  const d = state.drag
  if (!d || d.block !== b) return
  const p = toImg(e, b)
  const k = scaleOf(b)
  const W = b.img.width
  const H = b.img.height
  if (d.kind === 'draw') {
    if (d.tool === 'path') {
      const q = d.points.at(-1)
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) >= 2 * k) d.points.push(p)
      d.shape = d.points.length > 1 ? {type: 'path', points: d.points} : null
    } else {
      let [x0, y0] = d.p0
      let w = p[0] - x0
      let hgt = p[1] - y0
      if (d.tool === 'ellipse' && e.shiftKey) {
        const r = Math.max(Math.abs(w), Math.abs(hgt))
        w = Math.sign(w || 1) * r
        hgt = Math.sign(hgt || 1) * r
      }
      const x = Math.max(0, Math.min(x0, x0 + w))
      const y = Math.max(0, Math.min(y0, y0 + hgt))
      const x1 = Math.min(W, Math.max(x0, x0 + w))
      const y1 = Math.min(H, Math.max(y0, y0 + hgt))
      d.shape = d.tool === 'rect' ? {type: 'rect', x, y, w: x1 - x, h: y1 - y} : {type: 'ellipse', cx: (x + x1) / 2, cy: (y + y1) / 2, rx: (x1 - x) / 2, ry: (y1 - y) / 2}
    }
    return drawOverlay(b)
  }
  if (d.kind === 'move') {
    const box = bbox(d.orig)
    const dx = Math.min(W - box.x - box.w, Math.max(-box.x, p[0] - d.p0[0]))
    const dy = Math.min(H - box.y - box.h, Math.max(-box.y, p[1] - d.p0[1]))
    if (!d.moved && Math.hypot(dx, dy) < 3 * k) return
    d.moved = true
    d.shape = translate(d.orig, dx, dy)
  } else {
    const [fx, fy] = d.fixed
    const nb = {x: Math.min(fx, p[0]), y: Math.min(fy, p[1]), w: Math.max(2 * k, Math.abs(p[0] - fx)), h: Math.max(2 * k, Math.abs(p[1] - fy))}
    d.moved = true
    d.shape = reshape(d.orig, d.box, nb)
  }
  drawOverlay(b)
  layout()
}

function pointerUp(e, b) {
  const d = state.drag
  if (!d || d.block !== b) return
  state.drag = null
  const k = scaleOf(b)
  if (d.kind === 'draw') {
    const s = d.shape
    const box = s && bbox(s)
    if (!s || (s.type !== 'path' && (box.w < 4 * k || box.h < 4 * k)) || (s.type === 'path' && box.w < 4 * k && box.h < 4 * k)) {
      drawOverlay(b)
      return toast(d.tool === 'path' ? 'Drag to draw a freehand mark.' : `Drag to draw a ${SHAPE_NAME[d.tool]}; a click alone draws nothing.`)
    }
    return finishDraw(b, s)
  }
  if (!d.moved) return drawOverlay(b)
  if (d.pending != null) {
    state.composer.marks[d.pending] = d.shape
    saveDraft()
    drawOverlay(b)
    return layout()
  }
  if (sameShape(d.shape, d.orig)) return drawOverlay(b)
  state.override = {comment: d.comment, mark: d.mark, shape: d.shape}
  drawOverlay(b)
  act('api/mark', {comment: d.comment, mark: d.mark, shape: rounded(d.shape)}, d.kind === 'move' ? 'moved' : 'resized', () => {
    state.override = null
    drawAll()
    layout()
  })
}

function cancelDrag() {
  const d = state.drag
  state.drag = null
  if (d) {
    drawOverlay(d.block)
    layout()
  }
}

function finishDraw(b, shape) {
  const file = b.img.file
  shape = rounded(shape)
  if (state.addTo) {
    const x = findComment(state.addTo)
    if (!x) return setAddTo(null)
    if (x.file !== file) return toast(`${x.c.id} is on ${x.file}; draw its new mark there.`, 4000)
    const id = state.addTo
    setAddTo(null)
    return act('api/addmark', {comment: id, image: file, shape}, 'mark added')
  }
  const cm = state.composer
  if (cm && cm.mode === 'new' && cm.file === file) {
    cm.marks.push(shape)
    saveDraft()
    renderComposerQuote()
    state.sel = {pending: cm.marks.length - 1}
    drawOverlay(b)
    layout()
    textEl.focus({preventScroll: true})
    return
  }
  openComposer('new', {file, marks: [shape]})
}

function select(sel, scroll = true) {
  state.sel = sel
  for (const c of $$('.card')) c.classList.toggle('sel', !!sel?.comment && c.dataset.c === sel.comment)
  for (const chip of $$('.markchip')) chip.classList.remove('chosen')
  if (sel?.comment && sel.mark) {
    const chip = $$(`.card[data-c="${sel.comment}"] .markchip`).find((x) => x.textContent.startsWith(`${sel.mark} `))
    chip?.classList.add('chosen')
  }
  drawAll()
  if (sel?.comment && scroll) focusCard(sel.comment)
}

function selectionExists(sel) {
  if (sel.pending != null) return !!state.composer?.marks?.[sel.pending]
  const x = findComment(sel.comment)
  return !!x && (!sel.mark || x.c.marks.some((m) => m.id === sel.mark))
}

function deleteMark(cid, mid) {
  act('api/deletemark', {comment: cid, mark: mid}, 'mark deleted')
}

function deleteSelected() {
  const s = state.sel
  if (!s) return false
  if (s.pending != null) {
    state.composer.marks.splice(s.pending, 1)
    state.sel = null
    saveDraft()
    renderComposerQuote()
    drawAll()
    layout()
    return true
  }
  if (!s.mark) return false
  state.sel = null
  deleteMark(s.comment, s.mark)
  return true
}

function setTool(t) {
  state.tool = t
  document.body.dataset.tool = t
  for (const b of $$('.tool')) b.setAttribute('aria-checked', b.dataset.tool === t ? 'true' : 'false')
  if (t !== 'select' && state.sel) select(null)
  renderHint()
}

function setAddTo(id) {
  state.addTo = id
  document.body.classList.toggle('adding', !!id)
  renderHint()
}

const TOOL_HINT = {
  pin: 'Click an image to drop a pin.',
  rect: 'Drag on an image to draw a rectangle.',
  ellipse: 'Drag on an image to draw an ellipse; hold Shift for a circle.',
  path: 'Drag on an image to draw a freehand mark.',
}

function renderHint() {
  const h = $('#hint')
  let text = ''
  if (state.addTo) {
    const x = findComment(state.addTo)
    text = x ? `Draw a mark on ${x.file} to add it to ${x.c.id} (with ${state.tool === 'select' ? 'Rect' : $(`.tool[data-tool="${state.tool}"]`).textContent}; pick another tool above). Esc cancels.` : ''
  } else if (state.tool !== 'select') text = `${TOOL_HINT[state.tool]} The mark opens a comment; draw more marks to add them to it. V or Esc returns to Select.`
  h.hidden = !text
  h.textContent = text
}

// ---------------------------------------------------------------------------------------------------------
// Layout: cards beside their image at the height of their first mark, pushed down so they never overlap, and a
// leader line from each card to each of its marks.

function markAnchor(b, s, card) {
  // Screen box of the shape in row coordinates; the leader ends on its side facing the card.
  const k = scaleOf(b)
  const rowTop = b.stage.offsetTop
  const rowLeft = b.stage.offsetLeft
  const box = bbox(s)
  const x0 = rowLeft + box.x / k
  const y0 = rowTop + box.y / k
  const x1 = x0 + box.w / k
  const y1 = y0 + box.h / k
  if (s.type === 'pin') return [x0, y0]
  return [x1, Math.min(y1, Math.max(y0, card))]
}

function layout() {
  fitText()
  for (const b of blocks.values()) layoutBlock(b)
  for (const b of blocks.values()) drawLeaders(b)
}

function fitText() {
  if (composerEl.hidden) return
  textEl.style.height = 'auto'
  textEl.style.height = `${textEl.scrollHeight + textEl.offsetHeight - textEl.clientHeight}px`
}

function topOf(b, shapes) {
  if (!shapes.length) return 0
  const k = scaleOf(b)
  return b.stage.offsetTop + Math.min(...shapes.map((s) => bbox(s).y)) / k
}

function layoutBlock(b) {
  const items = []
  let order = 0
  for (const c of $$(':scope > .card', b.margin)) {
    const cm = b.img.comments.find((x) => x.id === c.dataset.c)
    if (!cm) continue
    items.push({el: c, y: cm.marks.length ? topOf(b, cm.marks.map((m) => liveShape(cm.id, m))) : 0, order: order++, id: cm.id})
  }
  const cm = state.composer
  if (cm && composerEl.parentElement === b.margin) {
    let y = 0
    let ord = -0.5
    if (cm.mode === 'new') y = topOf(b, cm.marks)
    else if (cm.mode === 'reply' || cm.mode === 'edit') {
      const after = items.find((i) => i.id === cm.comment)
      if (after) {
        y = after.y
        ord = after.order + 0.5
      }
    }
    items.push({el: composerEl, y, order: ord, composer: true})
  }
  if (narrow.matches) {
    for (const i of items) i.el.style.top = ''
    b.margin.style.minHeight = ''
    return
  }
  items.sort((x, y) => x.y - y.y || x.order - y.order)
  let y = 0
  for (const i of items) {
    const top = Math.max(y, i.y)
    i.el.style.top = `${top}px`
    i.top = top
    y = top + i.el.offsetHeight + 8
  }
  b.margin.style.minHeight = `${y}px`
  b.items = items
}

function drawLeaders(b) {
  const L = b.leaders
  L.textContent = ''
  if (narrow.matches || !b.items) return
  const left = b.margin.offsetLeft
  for (const i of b.items) {
    let shapes
    let id
    if (i.composer) {
      if (state.composer?.mode !== 'new') continue
      shapes = state.composer.marks.map((s, k) => (state.drag?.pending === k && state.drag.moved ? state.drag.shape : s))
      id = 'new'
    } else {
      const c = b.img.comments.find((x) => x.id === i.id)
      shapes = c.marks.map((m) => liveShape(c.id, m))
      id = c.id
    }
    if (!shapes.length) continue
    const cy = i.top + 16
    const g = svg('g', {'data-c': id, class: id === 'new' ? 'pending' : state.sel?.comment === id ? 'sel' : null})
    for (const s of shapes) {
      const [mx, my] = markAnchor(b, s, cy)
      const elbow = Math.max(mx + 12, left - 14)
      g.append(svg('path', {d: `M${left} ${cy} H${elbow} L${mx} ${my}`}), svg('circle', {cx: mx, cy: my, r: 2.5}))
    }
    L.append(g)
  }
}

// ---------------------------------------------------------------------------------------------------------
// Composer: new (marks drawn on one image), image (the whole image), folder, reply, edit

function draftKey(mode, t) {
  if (mode === 'new') return `new:${t.file}`
  if (mode === 'image') return `image:${t.file}`
  if (mode === 'folder') return 'folder'
  if (mode === 'reply') return `reply:${t.comment}`
  return `edit:${t.comment}:${t.entry}`
}

function openComposer(mode, t = {}, text = null) {
  if (!state.connected) return toast('The server is not connected.')
  if (dict.active) return toast('Stop dictation first (Alt+S).')
  if (state.composer) state.drafts.set(state.composer.key, textEl.value)
  const key = draftKey(mode, t)
  const cm = {mode, key, stale: false}
  if (mode === 'new') Object.assign(cm, {file: t.file, marks: t.marks.slice()})
  if (mode === 'image') cm.file = t.file
  if (mode === 'reply' || mode === 'edit') cm.comment = t.comment
  if (mode === 'edit') Object.assign(cm, {entry: t.entry, original: t.original})
  state.composer = cm
  const titles = {new: 'New comment', image: 'Comment on the whole image', folder: 'Comment on the whole folder', reply: `Reply to ${t.comment}`, edit: `Edit ${t.comment}`}
  $('#composer-title').textContent = titles[mode]
  $('#composer-note').hidden = true
  $('#composer-error').hidden = true
  textEl.value = text ?? (state.drafts.has(key) ? state.drafts.get(key) : mode === 'edit' ? t.original : '')
  composerEl.hidden = false
  renderComposerQuote()
  state.sel = mode === 'new' ? {pending: cm.marks.length - 1} : state.sel
  placeComposer()
  if (mode === 'edit') rerenderCards()
  drawAll()
  layout()
  saveDraft()
  textEl.focus({preventScroll: true})
  textEl.setSelectionRange(textEl.value.length, textEl.value.length)
  composerEl.scrollIntoView({block: 'nearest'})
}

function renderComposerQuote() {
  const cm = state.composer
  const q = $('#composer-quote')
  q.hidden = !cm || !['new', 'image'].includes(cm.mode)
  if (!cm) return
  if (cm.mode === 'new') q.textContent = `${cm.file} · ${cm.marks.length} mark${cm.marks.length === 1 ? '' : 's'}${cm.marks.length ? ' · draw more on this image to add them' : ' · draw a mark, or this saves as a whole-image comment'}`
  else if (cm.mode === 'image') q.textContent = cm.file
}

// The composer goes in the margin of its image, or in the folder list, after the card it answers.
function placeComposer() {
  const cm = state.composer
  if (!cm) return
  let home = folderCards
  let after = null
  let file = cm.file ?? null
  if (cm.mode === 'reply' || cm.mode === 'edit') {
    const x = findComment(cm.comment)
    file = x && !x.missing ? x.file : null
    after = $(`.card[data-c="${cm.comment}"]`)
  }
  if (file && blocks.has(file)) home = blocks.get(file).margin
  if (home === folderCards && after && after.parentElement === folderCards) after.after(composerEl)
  else if (home === folderCards && after) after.parentElement.insertBefore(composerEl, after.nextSibling)
  else home.append(composerEl)
}

function rerenderCards() {
  for (const old of $$('.card[data-c]')) {
    const x = findComment(old.dataset.c)
    if (x) old.replaceWith(card(x.c, x.file))
  }
  layout()
}

function closeComposer(keepDraft = false) {
  const cm = state.composer
  if (!cm) return
  if (dict.active) dict.cancel()
  if (keepDraft) state.drafts.set(cm.key, textEl.value)
  else state.drafts.delete(cm.key)
  state.composer = null
  composerEl.hidden = true
  textEl.value = ''
  document.body.append(composerEl)
  if (state.sel?.pending != null) state.sel = null
  sessionStorage.removeItem(DRAFT_KEY)
  if (cm.mode === 'edit') rerenderCards()
  drawAll()
  layout()
}

// The document changed under an open composer: keep the text; find its target again.
function composerDocChanged() {
  const cm = state.composer
  const note = (m) => {
    cm.stale = true
    showNote(m)
  }
  cm.stale = false
  $('#composer-note').hidden = true
  if (cm.mode === 'folder') return
  if (cm.mode === 'new' || cm.mode === 'image') {
    if (!imageOf(cm.file)) note(`${cm.file} is no longer in the folder. Cancel: your text is kept until then.`)
    return
  }
  const x = findComment(cm.comment)
  if (!x) return note(`${cm.comment} is no longer in annotations.md. Cancel, or copy your text: it is kept here.`)
  if (cm.mode === 'edit') {
    let i = x.c.entries[cm.entry]?.text === cm.original ? cm.entry : x.c.entries.findIndex((e) => e.text === cm.original)
    if (i < 0) return note('That comment changed in the file. Cancel, or copy your text: it is kept here.')
    cm.entry = i
  }
}

// Reload mid-edit: the open composer, its text and its unsaved marks live in sessionStorage until saved or cancelled.
function saveDraft() {
  const cm = state.composer
  if (!cm) return
  sessionStorage.setItem(DRAFT_KEY, JSON.stringify({mode: cm.mode, file: cm.file, marks: cm.marks, comment: cm.comment, entry: cm.entry, original: cm.original, text: textEl.value}))
}

function restoreDraft() {
  state.restored = true
  let d
  try {
    d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null')
  } catch {}
  if (!d || state.composer || !state.connected) return
  openComposer(d.mode, {file: d.file, marks: d.marks || [], comment: d.comment, entry: d.entry, original: d.original}, d.text)
  composerDocChanged()
  toast('Your unsaved comment was restored.')
}

function showNote(msg) {
  const n = $('#composer-note')
  n.textContent = msg
  n.hidden = false
}

function showError(msg) {
  const n = $('#composer-error')
  n.textContent = msg
  n.hidden = false
}

async function saveComposer() {
  const cm = state.composer
  if (!cm || state.busy) return
  if (dict.active) return showError('Stop dictation first (Alt+S or the microphone button); the last words are still arriving.')
  const text = textEl.value.trim()
  if (!text) return showError('Type a comment first.')
  if (cm.stale) return showError('Its target is gone; cancel, or copy your text first.')
  const body = {version: state.doc.version, text}
  let path = 'api/comment'
  if (cm.mode === 'new') Object.assign(body, {image: cm.file, marks: cm.marks.map(rounded)})
  else if (cm.mode === 'image') Object.assign(body, {image: cm.file, marks: []})
  else if (cm.mode === 'folder') Object.assign(body, {image: null, marks: []})
  else if (cm.mode === 'reply') {
    path = 'api/reply'
    body.comment = cm.comment
  } else {
    path = 'api/edit'
    Object.assign(body, {comment: cm.comment, entry: cm.entry})
  }
  $('#composer-error').hidden = true
  state.busy = true
  setStatus('saving', 'saving')
  try {
    const r = await post(path, body)
    if (r.ok) {
      closeComposer()
      applyDoc(r.doc)
      setStatus('saved', 'saved', 1500)
    } else if (r.status === 409) {
      applyDoc(r.doc)
      setConnected(state.connected)
      if (!cm.stale) showError('annotations.md changed meanwhile; check the target and save again.')
    } else {
      showError(r.error || `Error ${r.status}`)
      setConnected(state.connected)
    }
  } catch (e) {
    showError(`Could not reach the server: ${e.message}`)
    setConnected(false)
  } finally {
    state.busy = false
  }
}

composerEl.addEventListener('click', (e) => {
  const a = e.target.closest('[data-act]')?.dataset.act
  if (a === 'save') saveComposer()
  if (a === 'cancel') closeComposer()
  if (a === 'mic') dict.toggle()
})
textEl.addEventListener('keydown', (e) => {
  if (dict.keydown(e)) return
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    saveComposer()
  } else if (e.key === 'Escape' && dict.active) {
    e.preventDefault()
    dict.cancel()
  } else if (e.key === 'Escape') {
    if (textEl.value.trim() === '') closeComposer()
    else showError('Clear the text or press Cancel to discard it.')
  }
})
textEl.addEventListener('input', () => {
  $('#composer-error').hidden = true
  dict.input()
  saveDraft()
  layout()
})
textEl.addEventListener('ann-dictated', saveDraft)

// ---------------------------------------------------------------------------------------------------------
// Direct actions

async function act(path, body, done, after) {
  if (!state.connected || state.busy) return
  state.busy = true
  setStatus('saving', 'saving')
  try {
    const r = await post(path, {version: state.doc.version, ...body})
    if (r.ok) {
      applyDoc(r.doc)
      setStatus('saved', done, 1500)
      if (/is now on the whole image/.test(r.summary || '')) toast(`${r.summary}.`)
    } else if (r.status === 409) {
      applyDoc(r.doc)
      setConnected(state.connected)
      toast('annotations.md changed meanwhile; try again.')
    } else {
      setConnected(state.connected)
      toast(r.error || `Error ${r.status}`, 5000)
    }
  } catch (e) {
    setConnected(false)
  } finally {
    state.busy = false
    after?.()
  }
}

$('#undo').addEventListener('click', () => act('api/undo', {}, 'undone'))
$('#general').addEventListener('click', () => openComposer('folder'))
for (const b of $$('.tool')) b.addEventListener('click', () => setTool(b.dataset.tool))

const TOOL_KEYS = {v: 'select', p: 'pin', r: 'rect', e: 'ellipse', f: 'path'}
document.addEventListener('keydown', (e) => {
  const inField = /^(TEXTAREA|INPUT)$/.test(document.activeElement?.tagName)
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey
  if (e.code === 'KeyS' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (state.composer && !composerEl.hidden) {
      e.preventDefault()
      dict.toggle()
    }
  } else if (e.key.toLowerCase() === 'z' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !inField) {
    e.preventDefault()
    act('api/undo', {}, 'undone')
  } else if (inField) {
  } else if (e.key === 'Escape') {
    if (state.drag) cancelDrag()
    else if (state.addTo) setAddTo(null)
    else if (state.sel) select(null)
    else if (state.tool !== 'select') setTool('select')
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && plain) {
    if (deleteSelected()) e.preventDefault()
  } else if (plain && !e.shiftKey && TOOL_KEYS[e.key.toLowerCase()]) {
    setTool(TOOL_KEYS[e.key.toLowerCase()])
  }
})

let resizeFrame = 0
window.addEventListener('resize', () => {
  cancelAnimationFrame(resizeFrame)
  resizeFrame = requestAnimationFrame(() => {
    drawAll()
    layout()
  })
})
narrow.addEventListener('change', layout)

setTool('select')
connect()
