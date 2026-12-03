---
name: ann
description: Annotate a markdown document in the browser with CriticMarkup comments that land in the .md file, or a folder of images (screenshots) with pins, regions and comments that land in the folder's annotations.md. Use when the user wants to annotate, comment on or review a markdown doc, a Claude response or a set of screenshots in the browser - /ann alone saves the previous response to .notes/drafts/ and opens it, /ann <question> answers in a file and opens it, /ann <path or doc name> opens that file, /ann <folder of images> opens the folder.
argument-hint: "[path/to/doc.md | folder/of/images | question]"
---

# /ann - annotate markdown or images in the browser

Timestamp for a new file: !`date +%Y%m%d-%H%M%S`
Date for the header: !`date '+%Y-%m-%d %H:%M'`
Session id: ${CLAUDE_SESSION_ID}
(If the lines above show a command or a variable name instead of values, this harness does not fill
them in: run `date +%Y%m%d-%H%M%S` and `date '+%Y-%m-%d %H:%M'` yourself, and leave the session id empty.)

Arguments: the text the user typed after the skill name, which the harness appends after these
instructions (Claude Code as `ARGUMENTS: ...`, pi/OMP as `User: ...`); none appended means no arguments.
Paths in this file are relative to this skill's directory, which is stated where the skill was loaded.

## Decide the mode

1. **No arguments:** write your *previous* chat response, the last full assistant message before this
   command, to a new file **verbatim**. Do not summarize, tidy, reorder, shorten, renumber, or add line
   numbers or section numbers. Keep every heading, table, list, code block and link exactly as written,
   including any closing question or offer. Then open that file.
2. **The arguments name a markdown file:** an existing path, or a name that matches exactly one tracked
   file (`git ls-files '*.md' | grep -i <name>`). Open that file. A vague name with several matches: list
   them and ask which one; do not open any.
3. **The arguments name a directory containing images** (`.png`, `.jpg`, `.gif`, `.webp`): open that
   directory, as below (`open <dir>`). Do not create a file; comments go to `<dir>/annotations.md`.
4. **Anything else** is a question or request: write your full answer to a new file instead of to chat, in
   the form you would have used in chat (plain markdown, no line numbers). Then open that file.

## New files (modes 1 and 4)

- Directory: `.notes/drafts/` in the current working directory. Create it if missing. Keep it out of git:
  if `git check-ignore -q .notes/x` fails, tell the user once that `.notes/` belongs in their global
  gitignore (`~/.gitignore` or `core.excludesFile`), and do not add the file to git.
- Name: `<timestamp>-<slug>.md`, where `<slug>` is 2-5 lowercase hyphenated words naming the topic.
- Content: this header, then the body, nothing else:

```
---
date: <date for the header>
session: <session id>
kind: captured-response | file-answer
prompt: <the user message this body answers, trimmed to one line - for a bare /ann, the message that preceded your previous response; for /ann <question>, the question>
---
```

## Open the file

```
node scripts/ann.mjs open <file>
node scripts/ann.mjs open <directory of images>
```

It starts a local server for that file (or reuses a running one), opens the default browser on a
tokenised `127.0.0.1` URL and prints `url:`, `file:` and `log:`. Reply in chat with one line: the URL
and the file path. Then stop. Do not wait, poll, or watch the file: comments are saved into the `.md`
file as they are made, and the user comes back in the terminal with "address the annotations in
<path>". Handle that as `references/criticmarkup.md` says (inventory every
annotation, work out each one's scope, act on its intent, reply in chat, never edit or remove the
annotations); read it then if it is not already in context. For a folder the user says "address the
annotations in <folder>": handle that as `references/image-annotations.md` says (every comment, the crop
of every mark, act, reply in chat, never edit the file). The page reloads itself whenever the file
changes, including when you edit it.

If the command fails with "Dependencies are missing", run `npm ci` in the skill directory once (Node 20 or later).
`ann.mjs list` shows running servers, `ann.mjs stop <file>` stops one; they exit by themselves 30
minutes after the last tab closes. Details, internals and verification: `README.md` next to this file.
