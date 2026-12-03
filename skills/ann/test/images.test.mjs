import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {PNG} from 'pngjs'
import {EditError} from '../lib/edit.mjs'
import {applyImageEdit, parse, serialize, listImages, imageSize, timeFromName, cleanShape, cropBox, syncCrops, wantedCrops, localIso, utcIso, STORE} from '../lib/images.mjs'

const now = new Date(2026, 11, 3, 10, 15)
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ann-img-'))

function png(dir, name, w, h, fill = (x, y) => [x % 256, y % 256, 0, 255]) {
  const p = new PNG({width: w, height: h})
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.data.set(fill(x, y), (y * w + x) * 4)
  fs.writeFileSync(path.join(dir, name), PNG.sync.write(p))
}

function folder() {
  const dir = scratch()
  png(dir, 'Screenshot from 2026-12-02 19-26-21.png', 2088, 1335, () => [255, 255, 255, 255])
  png(dir, 'Screenshot from 2026-12-02 19-29-36.png', 40, 20)
  png(dir, 'other.png', 30, 30)
  fs.utimesSync(path.join(dir, 'other.png'), new Date(2026, 0, 1), new Date(2026, 0, 1))
  return dir
}

const ctxOf = (dir) => ({images: listImages(dir), dirName: path.basename(dir), author: 'you', now})
const run = (dir, src, name, body) => applyImageEdit(name, src, body, ctxOf(dir)).source
const rejects = (fn, re) => assert.throws(fn, (e) => e instanceof EditError && (!re || re.test(e.message)))

test('capture time: GNOME screenshot names are local time; other names use the mtime; order is chronological', () => {
  const t = timeFromName('Screenshot from 2026-12-02 19-26-21.png')
  assert.deepEqual([t.getFullYear(), t.getMonth(), t.getDate(), t.getHours(), t.getMinutes(), t.getSeconds()], [2026, 11, 2, 19, 26, 21])
  assert.equal(timeFromName('Screenshot from 2026-13-02 19-26-21.png'), null, 'no month 13')
  assert.ok(timeFromName('Screenshot_20261202_192621.png'))
  assert.equal(timeFromName('photo.png'), null)
  assert.match(localIso(t), /^2026-12-02T19:26:21[+-]\d\d:\d\d$/)
  assert.equal(utcIso(new Date(Date.UTC(2026, 11, 3, 0, 26, 21))), '2026-12-03T00:26:21Z')
  const dir = folder()
  const list = listImages(dir)
  assert.deepEqual(list.map((i) => [i.file, i.source]), [
    ['other.png', 'mtime'],
    ['Screenshot from 2026-12-02 19-26-21.png', 'name'],
    ['Screenshot from 2026-12-02 19-29-36.png', 'name'],
  ])
  assert.deepEqual([list[1].width, list[1].height], [2088, 1335])
})

test('image sizes from headers: PNG, GIF, JPEG, WebP', () => {
  const gif = Buffer.from('GIF89a\x10\x00\x20\x00', 'latin1')
  assert.deepEqual(imageSize(gif), {width: 16, height: 32})
  // A minimal JPEG: SOI, an APP0 segment, then SOF0 with height 300 and width 500.
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0xf4, 0x03, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(imageSize(jpg), {width: 500, height: 300})
  const webp = Buffer.alloc(30)
  webp.write('RIFF', 0, 'latin1')
  webp.write('WEBPVP8X', 8, 'latin1')
  webp.writeUIntLE(799, 24, 3)
  webp.writeUIntLE(599, 27, 3)
  assert.deepEqual(imageSize(webp), {width: 800, height: 600})
})

test('labels from .ann/labels.json, missing file or key = no label', () => {
  const dir = folder()
  assert.equal(listImages(dir)[1].label, null)
  fs.mkdirSync(path.join(dir, '.ann'))
  fs.writeFileSync(path.join(dir, '.ann', 'labels.json'), JSON.stringify({'Screenshot from 2026-12-02 19-26-21.png': 'session-a', 'x.png': 'nope'}))
  assert.deepEqual(listImages(dir).map((i) => i.label), [null, 'session-a', null])
})

test('a comment with marks lands in original-image pixels with capture times, label and crop links, and parses back', () => {
  const dir = folder()
  fs.mkdirSync(path.join(dir, '.ann'))
  fs.writeFileSync(path.join(dir, '.ann', 'labels.json'), JSON.stringify({'Screenshot from 2026-12-02 19-26-21.png': 'session-a'}))
  const file = 'Screenshot from 2026-12-02 19-26-21.png'
  let src = run(dir, '', 'comment', {image: file, text: 'Two things wrong here', marks: [{type: 'rect', x: 1500.4, y: 1200.6, w: 700, h: 200}, {type: 'ellipse', cx: 100, cy: 100, rx: 40.4, ry: 20}]})
  assert.match(src, /^# Annotations: /)
  assert.match(src, new RegExp(`^## ${file} · session-a$`, 'm'))
  assert.match(src, /^- size: 2088 × 1335 px$/m)
  assert.match(src, /^- captured: 2026-12-02T19:26:21[+-]\d\d:\d\d local · 2026-12-0\dT\d\d:26:21Z UTC \(from the file name\)$/m)
  assert.match(src, /^- label: session-a$/m)
  assert.match(src, /^ {2}- m1 rect x=1500 y=1201 w=588 h=134 · \[crop\]\(\.ann\/Screenshot%20from%202026-12-02%2019-26-21-c1-m1\.png\)$/m, 'clamped to the image')
  assert.match(src, /^ {2}- m2 ellipse cx=100 cy=100 rx=40 ry=20 · /m)
  assert.match(src, /^- you · 2026-12-03 10:15: Two things wrong here$/m)
  const m = parse(src)
  assert.deepEqual(m.problems, [])
  assert.deepEqual(m.images.get(file)[0].marks.map((x) => x.shape.type), ['rect', 'ellipse'])
  assert.equal(serialize(m, listImages(dir), path.basename(dir)), src, 'writing what was read changes nothing')
})

test('one comment, three marks, one deleted; the last deleted leaves a whole-image comment', () => {
  const dir = folder()
  const file = 'Screenshot from 2026-12-02 19-29-36.png'
  let src = run(dir, '', 'comment', {image: file, text: 'three', marks: [{type: 'pin', x: 1, y: 1}, {type: 'pin', x: 2, y: 2}, {type: 'rect', x: 3, y: 3, w: 4, h: 4}]})
  src = run(dir, src, 'deletemark', {comment: 'c1', mark: 'm2'})
  assert.deepEqual(parse(src).images.get(file)[0].marks.map((m) => m.id), ['m1', 'm3'])
  src = run(dir, src, 'addmark', {comment: 'c1', shape: {type: 'pin', x: 9, y: 9}})
  assert.deepEqual(parse(src).images.get(file)[0].marks.map((m) => m.id), ['m1', 'm3', 'm4'], 'ids are never reused')
  for (const id of ['m1', 'm3', 'm4']) src = run(dir, src, 'deletemark', {comment: 'c1', mark: id})
  const c = parse(src).images.get(file)[0]
  assert.deepEqual([c.marks.length, c.entries[0].text], [0, 'three'])
  assert.doesNotMatch(src, /- marks:/)
})

test('two comments on overlapping regions stay separate; moving a mark keeps its kind', () => {
  const dir = folder()
  const file = 'Screenshot from 2026-12-02 19-26-21.png'
  let src = run(dir, '', 'comment', {image: file, text: 'a', marks: [{type: 'rect', x: 100, y: 100, w: 300, h: 300}]})
  src = run(dir, src, 'comment', {image: file, text: 'b', marks: [{type: 'ellipse', cx: 300, cy: 300, rx: 150, ry: 100}]})
  src = run(dir, src, 'mark', {comment: 'c2', mark: 'm1', shape: {type: 'ellipse', cx: 320, cy: 310, rx: 150, ry: 100}})
  const [a, b] = parse(src).images.get(file)
  assert.deepEqual([a.marks[0].shape, b.marks[0].shape], [{type: 'rect', x: 100, y: 100, w: 300, h: 300}, {type: 'ellipse', cx: 320, cy: 310, rx: 150, ry: 100}])
  rejects(() => run(dir, src, 'mark', {comment: 'c2', mark: 'm1', shape: {type: 'rect', x: 1, y: 1, w: 2, h: 2}}), /keeps its kind/)
  rejects(() => run(dir, src, 'addmark', {comment: 'c1', image: 'other.png', shape: {type: 'pin', x: 1, y: 1}}), /stay on one image/)
})

test('folder and whole-image comments, replies with several lines, edit, delete, resolve', () => {
  const dir = folder()
  let src = run(dir, '', 'comment', {image: null, text: 'about all of them'})
  src = run(dir, src, 'comment', {image: 'other.png', text: 'whole image'})
  src = run(dir, src, 'reply', {comment: 'c2', text: 'line one\n\n- not a list\n### not a heading'})
  let m = parse(src)
  assert.deepEqual(m.problems, [])
  assert.equal(m.folder[0].entries[0].text, 'about all of them')
  assert.deepEqual(m.images.get('other.png')[0].entries.map((e) => e.text), ['whole image', 'line one\n\n- not a list\n### not a heading'])
  src = run(dir, src, 'edit', {comment: 'c2', entry: 0, text: 'changed'})
  src = run(dir, src, 'delete', {comment: 'c2', entry: 1})
  assert.deepEqual(parse(src).images.get('other.png')[0].entries.map((e) => e.text), ['changed'])
  src = run(dir, src, 'delete', {comment: 'c2', entry: 0})
  assert.equal(parse(src).images.get('other.png')?.length ?? 0, 0, 'the last entry deleted removes the comment')
  assert.doesNotMatch(src, /other\.png/, 'and an image with no comments has no section')
  src = run(dir, src, 'resolve', {comment: 'c1'})
  assert.equal(parse(src).folder.length, 0)
  rejects(() => run(dir, src, 'reply', {comment: 'c1', text: 'x'}), /no longer in the file/)
  rejects(() => run(dir, src, 'comment', {image: null, text: '  '}), /Type a comment/)
})

test('a hand edit ann cannot read is refused, not overwritten; a missing image keeps its comments', () => {
  const dir = folder()
  let src = run(dir, '', 'comment', {image: 'other.png', text: 'keep me'})
  const broken = src.replace('### c1', '### c1\nsome stray line')
  assert.ok(parse(broken).problems.length)
  rejects(() => run(dir, broken, 'comment', {image: null, text: 'x'}), /cannot read/)
  fs.unlinkSync(path.join(dir, 'other.png'))
  src = run(dir, src, 'comment', {image: null, text: 'y'})
  assert.match(src, /^- file: other\.png \(missing\)$/m)
  assert.equal(parse(src).images.get('other.png')[0].entries[0].text, 'keep me')
  rejects(() => run(dir, src, 'comment', {image: 'other.png', text: 'z'}), /not in the folder/)
})

test('shapes are cleaned to whole pixels inside the image', () => {
  const img = {width: 100, height: 50}
  assert.deepEqual(cleanShape({type: 'rect', x: 90, y: 40, w: -30, h: 30}, img), {type: 'rect', x: 60, y: 40, w: 30, h: 10})
  assert.deepEqual(cleanShape({type: 'path', points: [[1, 1], [1.2, 1.1], [200, -5]]}, img), {type: 'path', points: [[1, 1], [100, 0]]})
  assert.throws(() => cleanShape({type: 'star'}, img), EditError)
  assert.throws(() => cleanShape({type: 'pin', x: 'a', y: 1}, img), EditError)
  assert.deepEqual(cropBox({type: 'pin', x: 10, y: 10}, {width: 1000, height: 1000}), {x: 0, y: 0, w: 130, h: 130})
})

test('crops: one PNG per mark with a margin, rewritten when the mark moves, removed when it goes; nothing else touched', async () => {
  const dir = folder()
  const file = 'Screenshot from 2026-12-02 19-29-36.png' // 40 x 20, red = x, green = y
  fs.mkdirSync(path.join(dir, '.ann'))
  fs.writeFileSync(path.join(dir, '.ann', 'labels.json'), '{}')
  let src = run(dir, '', 'comment', {image: file, text: 'a', marks: [{type: 'rect', x: 20, y: 5, w: 4, h: 4}]})
  const memo = new Map()
  assert.equal(await syncCrops(dir, parse(src), listImages(dir), memo), 1)
  const name = 'Screenshot from 2026-12-02 19-29-36-c1-m1.png'
  let crop = PNG.sync.read(fs.readFileSync(path.join(dir, '.ann', name)))
  assert.deepEqual([crop.width, crop.height, crop.data[0], crop.data[1]], [4 + 2 * 16, 20, 4, 0], 'margin 16 px, clipped to the image; first pixel is x=4, y=0')
  assert.equal(await syncCrops(dir, parse(src), listImages(dir), memo), 0, 'unchanged marks are not rewritten')
  src = run(dir, src, 'mark', {comment: 'c1', mark: 'm1', shape: {type: 'rect', x: 0, y: 0, w: 4, h: 4}})
  await syncCrops(dir, parse(src), listImages(dir), memo)
  crop = PNG.sync.read(fs.readFileSync(path.join(dir, '.ann', name)))
  assert.deepEqual([crop.width, crop.data[0]], [20, 0])
  src = run(dir, src, 'resolve', {comment: 'c1'})
  await syncCrops(dir, parse(src), listImages(dir), memo)
  assert.deepEqual(fs.readdirSync(path.join(dir, '.ann')), ['labels.json'])
  assert.equal(wantedCrops(parse(src), listImages(dir)).size, 0)
})

test('the store file name', () => assert.equal(STORE, 'annotations.md'))
