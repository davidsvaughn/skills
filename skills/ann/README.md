# ann: annotate markdown, or a folder of images, in the browser

`/ann` renders a markdown file in the browser; you select text and type a comment, and the comment lands in
the `.md` file as CriticMarkup (`{==highlighted text==}{>>you|2026-09-25: comment<<}`), byte-compatible with the
VS Code md-comments extension and with the protocol in `references/criticmarkup.md`. The file on disk
is the only store; there is no database, no send button and no waiting process: when you are done you type
"address the annotations in <path>" in the terminal. `SKILL.md` is what Claude reads; this file is for whoever
maintains the tool.

Built 2026-09-25 (the core by one Claude session, the server, page, CLI and verification by the next).
Decisions taken that day and not open: one skill with the three `/draft`-like modes; terminal-only handoff; no
extras (chat panel, whiteboards, feedback queues).

## Layout

```
SKILL.md               what Claude does on /ann
references/            criticmarkup.md, image-annotations.md: how Claude addresses the annotations afterwards
scripts/ann.mjs        CLI: open <file|folder> [--no-open] [--idle-minutes N] | stop <file|folder> | list | serve <file|folder>
lib/criticmarkup.mjs   scan CriticMarkup, group into threads, mask
lib/render.mjs         parse, analyze, align, render HTML with source offsets, threadInfo()
lib/edit.mjs           addComment, addGeneral, reply, editComment, deleteComment, resolve, and the safety check
lib/server.mjs         one file served on 127.0.0.1 with a token in the path; SSE reload; atomic writes; undo
lib/dictation.mjs      live dictation: parec -> AssemblyAI v3 streaming -> transcript events; the key lookup
lib/images.mjs         folder mode: image list, sizes, capture times, labels; annotations.md parse/write; edits; crops
web/                   index.html + app.js (markdown), images.html + images.js + images.css (folder), app.css,
                       dictation.js (the comment box's dictation, used by both pages); no build step, no framework
test/edit.test.mjs     unit tests: node --test test/*.test.mjs
test/dictation.test.mjs  dictation session against a fake socket and a fake parec
test/images.test.mjs   folder mode: store format, edits, shapes, capture times, labels, crops
dev/corpus-check.mjs   read-only render of every tracked .md in a repo, checks the render invariant
dev/fuzz.mjs           random selections on real docs, in memory; every accepted edit undone by hand and compared
package.json           exact-pinned deps (mdast-util-from-markdown, gfm, frontmatter, mermaid; pngjs and jpeg-js
                       for crops); npm ci after a copy
```

State: `${XDG_STATE_HOME:-~/.local/state}/ann/<sha1(realpath)[:12]>.json` per served file (`{pid, port, token,
file, log}`) and `logs/<same>.log`, one line per event, appended.

## Using it

Paths assume the skill is installed at `~/.claude/skills/ann`.

```
node ~/.claude/skills/ann/scripts/ann.mjs open docs/foo.md      # starts or reuses a server, opens the browser
node ~/.claude/skills/ann/scripts/ann.mjs list
node ~/.claude/skills/ann/scripts/ann.mjs stop docs/foo.md
```

In the page: select text, press the floating Comment button (or Ctrl+Shift+M, the extension's key), type,
Enter. Shift+Enter is a newline, Escape cancels an empty composer. The comment box grows with its text, typed or
dictated, new or being edited, so the whole comment stays in view. Cards sit in the right margin beside their
highlights; hover links card and highlight; each comment has Edit and Delete, each thread Reply and Resolve.
"Comment on whole doc" puts a point comment above the first block. Undo (button or Ctrl+Z outside a text
field) reverts the last edit made from this page. Below 1000 px the cards are listed after the document. The
page follows the file: when Claude or an editor changes it, the page re-renders; if a composer was open, the
typed text is kept and you are asked to reselect. The author name is `ANN_AUTHOR`, else
`review-comments.authorName` from VS Code's settings, else `you`.

A server exits 30 minutes after the last tab disconnects (`--idle-minutes`, 0 = never), on SIGTERM
(`stop`), and removes its registry entry.

### Dictation

Hold Space in the comment box to dictate into it live, through AssemblyAI's streaming API, and release it to stop (push-to-talk).
A tap still types a space: the space appears when the key comes up, or as soon as the next key goes down, so fast typing keeps its order; what is lost is holding Space to repeat spaces.
The hold threshold is 300 ms (`HOLD_MS` in `web/app.js`).
For longer dictation, Alt+S or the microphone button toggles it instead.
Words appear at the caret as you speak, and the recognizer may revise them while you talk; a selection in the box is replaced.
The microphone opens at once (the button turns red) and its audio is held until AssemblyAI is ready, about 0.3 to 0.4 s later, so you can speak as soon as you press.
After release (or the second Alt+S) the last words arrive within about a second; Enter is refused until then, and so is a new Space hold.
Escape cancels and puts back the text from before, unless you edited it meanwhile.
Typing during dictation stops it and keeps your edits.
Opening another comment box is refused while dictation runs, Cancel discards it, and closing or leaving the tab stops it on the server.

Requirements: Node 22 or later (built-in `WebSocket`), `parec` on the PATH (PulseAudio, or PipeWire's pulse layer), and an AssemblyAI key.
The key comes from `ASSEMBLY_API_KEY` or `ASSEMBLYAI_API_KEY` in the server's environment, else from the same names in `${XDG_CONFIG_HOME:-~/.config}/assemblyai/env` (dotenv format; keep it mode 600).
The file matters because the server inherits the environment of whatever ran `ann.mjs open`, and a key exported only for interactive shells is missing there.
Without these the button is disabled and its tooltip says what is missing.

The server, not the browser, records the microphone: each server listens on a new port, browsers remember microphone permission per origin, so recording in the page would ask for permission on every new document.
It also keeps the key out of the page.
The audio is streamed and never written to disk.
Settings, all environment variables of the server: `ASSEMBLYAI_AUDIO_SOURCE` picks a PulseAudio source (`pactl list sources short`), `ANN_DICTATION_MODEL` the speech model (default `universal-3-6-pro`), `ANN_DICTATION_MAX_MINUTES` stops a forgotten dictation (default 15, 0 = never; the text so far is kept).
AssemblyAI bills streaming by the session hour.

## Folders of images

`ann.mjs open <folder>` (any folder holding `.png`, `.jpg`, `.gif` or `.webp` files) serves every image in the
folder in capture order, each with its capture time, its pixel size and its label. A screenshot's capture time
comes from its name (`Screenshot from 2026-12-02 19-26-21.png`, also `Screenshot_2026-12-02_19-26-21.png` and
`Screenshot_20261202_192621.png`; local time), anything else's from its modification time. Labels come from an
optional `<folder>/.ann/labels.json`, an object mapping file name to a short string; a missing file or key is no
label. A dashed divider marks where the label changes from one image to the next, so a change of session in a
run of screenshots is plain.

In the page:

- Tools in the bar: Select (V), Pin (P), Rect (R), Ellipse (E, Shift for a circle), Free (F). Draw on an image
  and a comment box opens beside it; draw more marks on the same image before saving and they all belong to
  that comment. Esc or V returns to Select.
- Select: click a mark to select it (its card lights up). Drag to move; drag a corner handle to resize (a
  freehand mark scales with its box); Delete or Backspace deletes it, as does the × on its chip in the card.
  Where marks overlap, the one on top is picked; click a card to bring its marks to the top.
- Cards sit beside their image at the height of their first mark, with a leader line to every mark. Hover
  links card and marks. Each card has Reply, Add mark (draw one more mark for it, on its image), Resolve
  (removes the thread), and Edit and Delete per entry. Deleting a comment's last mark keeps the comment as a
  whole-image comment.
- "Comment on image" in each image's header, "Comment on folder" in the bar.
- The comment box is the markdown page's, dictation included (hold Space, Alt+S, the microphone button).
- Undo (Ctrl+Z) as in the markdown page. The page follows the folder: a new screenshot appears in its place in
  the sequence within 2 s; a file still being written shows once its header is complete; an outside edit of
  `annotations.md` re-renders the page and keeps an open comment box's text. A reload keeps an unsaved comment,
  its text and its drawn marks (sessionStorage of that tab) and puts it back.

The store is `<folder>/annotations.md`, written whole on every edit (format and how Claude reads it:
`references/image-annotations.md`). Everything before the first `## ` heading is kept as written; per image it
writes the file name, pixel size, capture time in local and UTC ISO, label, and every comment with its marks as
shape and coordinates in original image pixels. A line inside a section that the parser cannot read stops
every edit (422 with the line number) and shows a banner, rather than being dropped by the next write. A
comment on an image that has left the folder is kept, marked missing.

For each mark on a PNG or JPEG the server writes a crop of its region with a margin (15% of the region's longer
side, 16 to 120 px; a pin gets a 240 px square) to `.ann/<image stem>-<comment>-<mark>.png`, linked from the
mark's line. Crops are derived: rewritten when a mark moves, removed when it goes, made for every mark on
start; files of that name pattern no mark names are deleted and nothing else in `.ann/` is touched
(`labels.json` stays). They need `pngjs` and `jpeg-js`, both pure JavaScript with no dependencies of their own;
GIF and WebP get no crop.

Server side, a folder is the same server with a different store: `api/doc` returns the image list and the
parsed comments, `POST api/comment|reply|edit|delete|resolve|addmark|mark|deletemark|undo` edit the store with
the same version check, atomic write and undo as the markdown page, and the version the page tracks (`rev`) also
covers the image list and `labels.json` (polled every 2 s, since `.ann/` is outside the folder watch).

### Why plain SVG, not Annotorious

Annotorious v3 (`@annotorious/annotorious` 3.10.0, BSD-3, vanilla JS, W3C model) was the first choice; I read
its package and the `@annotorious/plugin-tools` 1.6.0 add-on before writing anything. It has rectangles and
polygons, ellipses and freehand only through the plugin, and no pin; its UMD bundles (about 117 KB each) would
vendor without a build step. It was not used because its model is one annotation, one target shape, with the
comment bodies inside the annotation. ann needs one comment with several marks, each with its own leader line,
and marks that are added to and removed from an existing comment. That would mean either one Annotorious
annotation per mark, with our own grouping layered on top of its selection and editing, or a fork. Its editing
layer would also have to stay in step with a store that the server writes and the page re-reads on every
change. The overlay here (in `web/images.js`) is an SVG with `viewBox` set to the image's own pixel size, so
every coordinate is an original-image pixel at any zoom with no conversion code. Drawing, moving and resizing
four shape kinds, with handles at a constant screen size, came to a few hundred lines.

### Verification of folder mode (2026-12-03, a scratch copy of a real folder of 12 screenshots)

- Unit tests: 11 in `test/images.test.mjs` (52 in all), all pass.
- Headless Chromium, driven through the page with real pointer events, the file compared after each step:
  - On a 2088 × 1335 screenshot shown at 593 px, then at 722 px after a window resize, a rectangle and an
    ellipse in one comment land at exact image pixels. The drawn rectangle's screen box matches the file's
    coordinates times the scale to 0.01 px.
  - Two comments on overlapping regions: the top one is picked; a click on the other's card brings it to the
    top. Its mark was moved (+20, +10), resized from a corner and deleted with the Delete key, then undone.
  - One comment with three marks (two pins and a freehand path): the second deleted from its chip leaves m1 and
    m3, with two leader lines. Add mark adds an m4 rectangle; drawing it on another image is refused with a
    message.
  - Whole-image and folder comments, a reply and an edit.
  - A reload with a half-typed comment and one drawn mark: both come back, and the save completes it.
  - Outside edits with a reply box open: an added reply shows and the typed text is kept. When the thread is
    removed, the box says so and refuses to save. A stray line in the file shows the banner, and the banner
    goes when the line is fixed.
  - A new screenshot copied into the folder appears in order, behind a "no label" divider, within 2.5 s. A
    10-byte partial file did not show until it was complete.
  - Crops are written beside the file at the expected sizes (520 × 320 for a 400 × 200 rectangle) and removed
    with their marks.
- Dictation into an image comment, live through AssemblyAI: espeak was played into a PulseAudio null sink
  that the server used as its source. With Alt+S, "The button in the top corner is cut off." arrived and was
  saved. Hold-Space push-to-talk gave the same text, and taps after it still typed spaces.
- The markdown page after the dictation code moved into `web/dictation.js`: a comment by Ctrl+Shift+M, typed
  spaces and the microphone button enabled; no page errors.
- Not done: a real voice through a physical microphone, touch input, and a folder of hundreds of images (every
  edit re-renders every block, which is fine at 14).

## How the core works

### The one idea

The browser shows rendered markdown; the file holds source. Every run of rendered text is emitted as
`<span data-s="OFFSET">text</span>` where `text === source.slice(OFFSET, OFFSET + text.length)`. Text that
cannot map one to one (a decoded entity like `&amp;`, a whole code block) is emitted with `data-s` and `data-e`
and treated as a unit. The browser converts a DOM selection to `[start, end)` source offsets through these
attributes alone (`rangeToOffsets` in `app.js`) and posts them; the server edits the source. Offsets are
JavaScript string indices, the unit mdast positions use.

### Parsing and alignment (`lib/render.mjs`)

- `parse()` is `mdast-util-from-markdown` with GFM and YAML/TOML front matter.
- `align(value, slice, base)` walks a node's value against its source slice: equal characters extend an identity
  run; syntax characters are skipped (`\` escapes, `>` quote markers, list-continuation indentation, `\r`,
  backticks of code spans); an entity becomes a unit. An unexpected difference maps the rest as one unit; on
  the corpus this never happens.
- `repairPositions()`: the GFM literal-autolink transform splits a text node into text and link nodes with no
  positions (543 such nodes in the test corpus). They are recovered by finding each piece in order
  between positioned siblings; a second pass gives any text piece still unplaced the gap between its
  neighbours and lets `align` map inside it. Nodes that still have no position render as plain, unselectable
  text.
- `analyze()` memoizes its last result (the server renders a version, edits it, renders the result; without the
  memo each step re-parsed the same source).

### CriticMarkup scanning and masking (`lib/criticmarkup.mjs`)

- `analyze()` parses the raw source once to find fenced/indented code blocks and front matter (CriticMarkup
  there is literal, for example syntax examples in docs), scans the rest, then parses a masked copy for
  rendering.
- CriticMarkup inside inline code is live, deliberately: real review docs carry annotations inside backticks.
  Inside code blocks it is literal. A doc whose inline code shows syntax examples therefore shows them as
  annotations.
- A highlight, insertion or deletion may contain a whole code block (markers on the lines around it); a
  comment or substitution may not run into one.
- `mask()` replaces every hidden character (markers and whole comments) with `MASK = '⸰'`, same length, so
  offsets stay valid and the parser never sees CriticMarkup syntax. The mask character must be Unicode
  punctuation: a private-use character is treated as a letter by emphasis flanking, so `**Label:**==}` stopped
  closing the bold.
- Threads: an anchor (highlight, insertion, deletion, substitution) followed directly by comments, or a run of
  adjacent comments with no anchor (point comment). Threads and comments are identified by their start
  offset in a given version of the file.

### Rendering

`render(an)` walks the masked tree with a hand-written renderer (not mdast-util-to-hast, to control offsets
and escaping). Per-offset kind/thread arrays decide how each character renders: hidden (dropped, with a
`<span class="cm-anchor" data-anchor="ID">` at the first comment of each thread), `<mark class="cm-hl"
data-t="ID">`, `<ins class="cm-ins">`, `<del class="cm-del">`, substitution old/new. Code blocks are `<pre
class="code" data-s data-e>` units; a highlight around one wraps it in `<div class="cm-block cm-hl" data-t>`.
A ```` ```mermaid ```` fence gets `class="code mermaid"`; the page draws it with mermaid
(`node_modules/mermaid/dist/mermaid.min.js`, served as `mermaid.min.js` and loaded only when a document has
one), puts the SVG inside the same `<pre>` and hides the source, so a selection anywhere in a diagram comments
on the whole fence. Drawings are cached by theme and source, so a reload after an edit redraws only changed
diagrams; a diagram that fails to parse keeps its source visible with mermaid's error under it. Light and dark
follow `prefers-color-scheme` (mermaid's `default` and `dark` themes), with `securityLevel: 'strict'`.
Front matter renders as `<pre class="frontmatter">` without offsets (not annotatable). Relative link and image
targets are rewritten to `files/<path>`, which the server serves from the document's directory, refusing
anything outside the git work tree (or the file's directory when not in one); `javascript:` and other schemes
are dropped. `threadInfo()` gives the browser `{id, kind, start, end, line, quote, placed, comments}`; a
thread with `placed === false` (CriticMarkup inside a link URL, say) is shown at the top of the margin as
unplaced, never hidden.

### The safety check (`lib/edit.mjs`, `check()`)

Every edit re-analyzes the new source and is refused unless all of these hold:

1. the masked tree has the same structure (node types and nesting; paragraphs that contain only masked
   characters are ignored; bare literal autolinks are ignored because markup placed right after a URL runs
   into the URL in any renderer, which is cosmetic);
2. the visible text is the same (masked values minus MASK, whitespace-normalized);
3. the raw (unmasked) block structure is the same, computed after replacing `|` inside comments with spaces:
   the `you|date` prefix already splits table cells in renderers that do not know CriticMarkup, and annotating
   inside tables is common, so a pipe in a comment is accepted while a line break in a table comment
   (which really breaks the row) is refused;
4. the new annotation is found where it was put.

A refusal throws `EditError` with a user-facing message and `.detail` naming the failed checks; the file is
never written. The three views of a version are cached on the analysis.

### Placing a new comment (`addComment`)

1. Trim whitespace off the selection, then widen it to whole words.
2. If it lies inside an existing highlight or suggestion, it becomes a reply to that thread.
3. If it overlaps an existing thread otherwise, refuse ("select outside it, or reply").
4. Snap: inline units (inline code, images, footnote refs, inline HTML, breaks, bare URLs) are covered whole;
   emphasis, strong, strikethrough and links are covered whole when the selection half-covers them, and left
   alone when it lies wholly inside; code blocks are covered whole.
5. A fenced code block at either end is wrapped with the marker on a line of its own, keeping the container
   prefix (`> ` in a blockquote, indentation in a list); a code block that opens a list item, indented code
   and raw HTML blocks are refused with a message.
6. Insert `{==` and `==}{>>author|date: text<<}`, run the check.

`addGeneral` puts a point comment on its own paragraph above the first block (after front matter).
`deleteComment` removing the last comment of a highlight also removes the highlight; `resolve` removes markers
and comments; both remove the lines a wrapped code block added and the blank line a lone point comment
leaves. Suggestions (`{++ ++}`, `{-- --}`, `{~~ ~> ~~}`) are rendered and can carry comments, but resolve
refuses them (they are accepted or rejected in the file). CRLF files keep CRLF.

### The server (`lib/server.mjs`)

Node `http`, bound to `127.0.0.1` on a random port, every URL under `/<32 hex token>/`; requests whose `Host` is
not `127.0.0.1:PORT` or `localhost:PORT` get 403 (DNS rebinding); POST bodies must be JSON. Routes: `GET /`
(page), `app.js`, `app.css`, `mermaid.min.js`, `api/doc`, `api/ping`, `api/events` (SSE: `hello`, `doc {version}` on every change,
a comment line every 25 s), `files/<path>`; `POST api/comment|general|reply|edit|delete|resolve|undo`, each
with `version` = short sha1 of the file content: a mismatch is a 409 with the current doc and changes nothing,
so an edit never lands on a stale base; a refused edit is a 422 with the message. Writes are atomic (temp file
beside the document, same mode, rename), the in-memory hash is updated first so the watcher (`fs.watch` on the
directory plus `fs.watchFile`, debounced) sees no echo; a real outside change is broadcast. Undo keeps
`{before, afterHash}` and restores `before` only while the file still hashes to `afterHash`. The log shows every
event with timing.

Dictation: the SSE `hello` carries a per-tab `client` id and `dictation {available, reason}`.
`POST api/dictate {client, action: start|stop|cancel}` controls the one dictation a server runs (one microphone); a start from another tab is a 409.
Progress goes only to the owning tab as SSE `dictation {phase, text, error}`, with phase connecting (microphone open, audio held), recording (after `Begin`), finishing, then done or error, and `text` the whole transcript so far (turns joined in `turn_order`, each revised in place).
A stop before `Begin` still sends the held audio, then `Terminate`.
The page splices `text` between the text before and after the caret as it was at the start.
The owning tab's event stream closing cancels the dictation.

## Verification (done 2026-09-25, all against copies in a scratch directory, never repo files)

- Unit tests: 31, all pass (`node --test --test-reporter=tap test/*.test.mjs`).
- Corpus (`node dev/corpus-check.mjs <repo>` on a private docs repo, 652 tracked `.md` files): 144,123 text spans,
  0 mismatches; all 63 annotation threads placed; only `docs/TODO.md` (250 KB) renders over 150 ms (166 ms).
- Fuzz (`node dev/fuzz.mjs out.json <repo>`, same corpus): 1,444 random selections accepted and undone byte for byte (strip by
  hand, `deleteComment`, `resolve`), 31 refused as whitespace-only, 39 wrap a fenced code block; the reply
  pass placed 58 replies inside existing highlights or suggestions in 11 docs, 1 refused (whitespace). Hand reading of 18
  random placements plus all refusals found the word snapping, inline-code and link covering, and code-block
  wrapping correct; it found the bare-URL split (fixed: a bare URL is now a unit).
- Edit latency on the server (log timings): 100 to 210 ms on a 45 KB doc, 683 ms on the 250 KB `TODO.md`
  (three parses of the edited text for the check; the render is cached).
- End to end in Chromium with `playwright-cli`, headed: comment on plain text, across bold, across list items, in a
  table cell, over a fenced code block; reply, edit, delete, resolve, undo twice (file compared after each
  step); an outside edit with the page open (live reload) and with a composer open (text kept, reselect asked,
  then saved); a forced stale version (409, reloaded, toast); the overlap refusal and the line-break-in-table
  refusal (422, message shown, text kept); the whole-document comment; Ctrl+Shift+M; hover linking; dark mode;
  800 px width; a file with front matter; a file with CriticMarkup inside code blocks (stays literal); the
  250 KB file. No console errors other than the browser logging a 422 for a refused edit; no failed requests.
- CLI: idle exit with no tab (registry entry removed), `stop` on a dead and a live entry, `list`, the
  missing-`node_modules` message.
- Not yet done: opening a browser-annotated file in VS Code's preview with the md-comments extension to confirm
  it lists the comments.

## Verification of dictation (2026-10-23)

- Unit tests: 10 in `test/dictation.test.mjs` (41 in all), including audio held before `Begin` and a stop before `Begin`, all pass: handshake parameters, microphone only after `Begin`, 100 ms framing with the tail padded, turn revision and ordering, drain then `Terminate` on stop, cancel, stop while connecting, socket error, early close, a service `Error`, a failed `parec`, key precedence.
- The handshake against the live service from Node's built-in `WebSocket`: `Begin` after 0.4 s with the model confirmed, `Termination` on `Terminate`.
- End to end in Chromium with `playwright-cli`, headed, with an espeak clip played into a temporary PulseAudio null sink whose monitor was the server's source, and the key read from the config file with the environment variable unset (with Alt+S, before hold-Space existed): words appeared live and were revised in place ("the second table instead" became "the second table in section 4."), the saved comment landed in the file, stop took 0.4 s; insertion at a caret mid-text; Enter refused while recording; Escape restored the text from before; typing stopped dictation and kept the edit; leaving the page stopped the session and `parec` on the server; a server without a key reported the reason in `hello`.
- Hold Space, same day, after the microphone was made to open at once: taps typed spaces (`a b  c`, a double space kept), a Space-then-x key rollover gave ` x` in order, a 200 ms press typed a space, a 600 ms silent hold ended with no text and no error, a held clip streamed live and its last words arrived 1.3 s after release.
  To test speech starting at the press, a `module-pipe-source` virtual microphone fed in real time (with a background `parec` keeping it from suspending, which otherwise left 2 s of stale audio in the pipe) gave `parec`'s first audio in 5 ms; 300 ms of audio was held before `Begin` and "Hello there." arrived whole.
  The null sink's monitor is a poor stand-in for start latency: its first audio came after 1 to 2 s and at about 70% of real time, which swallowed a short clip spoken at the press.
- `parec` on the physical default microphone: first audio after 6 to 137 ms, at the full rate.
- Not yet done: a real voice through a physical microphone, and a long session.

## Known limits

- Highlights may span paragraphs, list items and table rows; the check accepts them and the viewer renders
  them. Outside this viewer the markers show wherever they land, as with the VS Code extension today.
- Indented code blocks, raw HTML blocks and code blocks that open a list item cannot be wrapped; the user gets a
  message suggesting a nearby selection.
- A comment placed right after a bare URL makes the URL run into the markup in plain GFM renderers (text
  intact, link wrong). Cosmetic; accepted in the check on purpose.
- The md-comments extension lists only comments attached to a highlight, so a whole-document point comment
  (`{>>...<<}` alone at the top) is read by Claude's protocol but does not appear in that extension's list.
- Suggestion authoring (`{++ ++}` etc.) is out of scope; they render and can be commented on.
- An edit on a very large file costs three parses of the new text (0.7 s at 250 KB). Parsing only the
  region around the edit would weaken the check; a worker-thread parallel parse would save a third.
- Folder mode: a freehand mark resizes by its bounding box (it stretches) and has no point editing; marks
  cannot be rotated; a comment's marks stay on one image. Keys that pick a tool do nothing while the comment
  box has focus (use the bar). Esc in an empty comment box discards the marks drawn for it, like the markdown
  page's empty composer.
- Dictation records on the machine running the server (always the local one, since it binds 127.0.0.1) and needs `parec`, so it works on Linux with PulseAudio or PipeWire, not on macOS or Windows as is.
  One dictation runs per server; a second document's server can dictate at the same time and both would share the microphone.

Source: [github.com/davidsvaughn/skills](https://github.com/davidsvaughn/skills), `skills/ann`.
