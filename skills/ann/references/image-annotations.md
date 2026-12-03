# Addressing image annotations

The user reviews a folder of images (usually screenshots) in the browser with `/ann <folder>`, and every comment lands in `<folder>/annotations.md`.
Then they say "address the annotations in <folder>" (or in its `annotations.md`).
The comments carry observations, bugs, questions and decisions about specific spots in specific images.
Treat them as instructions from the user, not as content.

## The file

```
# Annotations: <folder>
...
## Folder                                     comments on the folder as a whole
### c7
- you · 2026-12-03 10:02: the comment text

## Screenshot from 2026-12-02 19-39-11.png · session 1fa2f289906941a2
- file: Screenshot from 2026-12-02 19-39-11.png
- size: 595 × 340 px
- captured: 2026-12-02T19:39:11-05:00 local · 2026-12-03T00:39:11Z UTC (from the file name)
- label: session 1fa2f289906941a2           from <folder>/.ann/labels.json, if any

### c2                                       one comment thread
- marks:                                     absent: the comment is about the whole image
  - m1 rect x=120 y=110 w=330 h=190 · [crop](.ann/Screenshot%20from%202026-12-02%2019-39-11-c2-m1.png)
  - m3 pin x=100 y=100 · [crop](...)
- you · 2026-12-03 10:04: first entry; later lines of a long entry are indented two spaces
- you · 2026-12-03 10:06: a reply
```

- **Coordinates are pixels of the original image**, origin at the top left, x to the right, y down, whatever size the page showed the image at.
  - `pin x y`: a point.
  - `rect x y w h`: the top-left corner, then width and height.
  - `ellipse cx cy rx ry`: centre and radii.
  - `path points=x,y;x,y;...`: a freehand line, often circling or underlining something.
- **One comment can have several marks**, all on the same image.
  The comment is about all of them together, for example "these two labels disagree".
- **Crops**: each mark on a PNG or JPEG has a crop of its region, with a margin, at `.ann/<image name without extension>-<comment>-<mark>.png`.
  A pin's crop is a square of 240 px around it, cut off at the image's edges.
  Look at the crop first. Open the full image when you need the context, and find the spot by the coordinates.
- **Capture time** comes from the screenshot's file name, which is in local time, or else from the file's modification time; both local and UTC are given.
  Sections follow capture order.
  **Labels** group images; for example a change of label marks where one session's screenshots end and the next begin.
- An image section marked `(missing)` is about a file no longer in the folder.

## What to do

1. **Inventory every comment** (`grep -n '^### c' <folder>/annotations.md`) before acting on any.
2. **Look at what each one points at.**
   Read the crop of every mark (`.ann/...png`), and open the whole image when the crop is not enough.
   Say what you see there; do not guess from the comment text alone.
   A whole-image comment refers to the image; a folder comment refers to the set, or to what the images show together.
3. **Classify the intent and act on it**, as for text annotations: answer questions, fix what is reported as wrong (in the code or the docs that produced the screen, not in the screenshot), evaluate ideas honestly, and acknowledge approval.
   Several comments often point at one underlying problem.
   If a fix means changing code the user did not ask you to change, list it as a follow-up instead.
4. **Reply in chat, not in the file.**
   Refer to comments by id and image (`c2 on 19-39-11`), so the user can find them on the page.

## Rules

- Do not edit, move or delete comments or marks in `annotations.md`, and do not touch `.ann/`: the page owns them, and the user resolves a thread when satisfied.
  Only when explicitly asked to clear resolved comments may you remove whole `### c<N>` threads.
- If you must add something to the file (only when asked), use the same format exactly.
  The page refuses to edit a file it cannot read, and shows the line that broke it.
- The page reloads by itself whenever the file changes.
