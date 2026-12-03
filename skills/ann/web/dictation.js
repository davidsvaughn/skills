// Live dictation into the comment box, shared by the markdown page (app.js) and the image page (images.js). The
// server records the microphone and streams it to AssemblyAI; the transcript so far arrives as `dictation` events and
// replaces what this dictation inserted at the caret.
//
// annDictation(o) wires one comment box. o: {textEl, micEl, hintEl, post(path, body), layout(), showError(msg),
// hideError(), connected(), client(), info() -> {available, reason}, composerOpen()}. It returns {active, render,
// toggle, stop, cancel, end, onEvent, keydown(e) -> consumed?, input()}.
'use strict'

function annDictation(o) {
  const {textEl, micEl, hintEl} = o
  const HINT = hintEl.textContent
  const MIC_HINT = {
    connecting: (stop) => `Listening (connecting) · ${stop}`,
    recording: (stop) => `Listening · ${stop}`,
    finishing: () => 'Finishing the last words…',
  }
  let dict = null // {phase, ptt, original, before, after, rendered, inserted, detached} while dictating

  // Hold Space in the comment box to dictate, release to stop; a tap types a space. The space is typed when the key
  // comes up, or as soon as another key goes down first, so fast typing keeps its order. Holding Space no longer
  // repeats spaces.
  const HOLD_MS = 300
  let space = null // {timer, held} while Space is down in the comment box

  function typeSpace() {
    // insertText keeps the textarea's own undo history; setRangeText is the fallback.
    if (!document.execCommand('insertText', false, ' ')) {
      textEl.setRangeText(' ', textEl.selectionStart, textEl.selectionEnd, 'end')
      textEl.dispatchEvent(new Event('input'))
    }
  }

  function spaceUp(type = true) {
    const s = space
    space = null
    if (!s) return
    clearTimeout(s.timer)
    if (!s.held) {
      if (type) typeSpace()
    } else if (dict?.ptt) stop()
  }
  document.addEventListener('keyup', (e) => e.key === ' ' && spaceUp())
  window.addEventListener('blur', () => spaceUp(false))

  function render() {
    const d = dict
    const info = o.info()
    micEl.disabled = !o.connected() || (!d && !info.available)
    micEl.dataset.state = d ? d.phase : 'idle'
    micEl.setAttribute('aria-pressed', d ? 'true' : 'false')
    micEl.title = d ? 'Stop dictation' : info.available ? 'Dictate: hold Space in the box, or Alt+S / click to toggle' : info.reason || 'Dictation is unavailable.'
    const stopHow = d?.ptt ? 'release Space to stop' : 'Alt+S stops · Esc cancels'
    hintEl.textContent = d ? MIC_HINT[d.phase]?.(stopHow) || HINT : info.available && o.connected() ? `${HINT} · hold Space to dictate` : HINT
    hintEl.classList.toggle('live', !!d)
  }

  async function toggle(ptt = false) {
    if (dict) return stop()
    if (!o.connected() || !o.composerOpen()) return
    const info = o.info()
    if (!info.available) return o.showError(info.reason || 'Dictation is unavailable.')
    const v = textEl.value
    const [a, b] = [textEl.selectionStart, textEl.selectionEnd]
    dict = {phase: 'connecting', ptt, original: v, before: v.slice(0, a), after: v.slice(b), rendered: v, inserted: false, detached: false}
    o.hideError()
    render()
    textEl.focus()
    try {
      const r = await o.post('api/dictate', {client: o.client(), action: 'start'})
      if (!r.ok) end(r.error || `Error ${r.status}`)
    } catch (e) {
      end(`Could not reach the server: ${e.message}`)
    }
  }

  function stop() {
    const d = dict
    if (!d || d.phase === 'finishing') return
    d.phase = 'finishing'
    render()
    o.post('api/dictate', {client: o.client(), action: 'stop'}).catch(() => end('Could not reach the server; the text so far is kept.'))
  }

  // Esc: stop without waiting for the last words and put back the text from before, unless it was edited since.
  function cancel() {
    const d = dict
    if (!d) return
    if (textEl.value === d.rendered) textEl.value = d.original
    dict = null
    render()
    o.post('api/dictate', {client: o.client(), action: 'cancel'}).catch(() => {})
    o.layout()
  }

  function end(msg) {
    dict = null
    render()
    if (msg) o.showError(msg)
    else o.hideError() // e.g. an Enter refused while the last words were arriving
  }

  function onEvent(e) {
    const d = dict
    if (!d) return // cancelled here, or a late event
    if (e.text && !d.detached) {
      const sep1 = d.before && !/\s$/.test(d.before) ? ' ' : ''
      const sep2 = d.after && !/^\s/.test(d.after) ? ' ' : ''
      const v = d.before + sep1 + e.text + sep2 + d.after
      if (v !== textEl.value) {
        textEl.value = v
        const caret = (d.before + sep1 + e.text).length
        textEl.setSelectionRange(caret, caret)
        textEl.dispatchEvent(new Event('ann-dictated'))
        o.layout()
        // Typing scrolls to the caret by itself; text set from code does not, so keep the box's end in view.
        const below = textEl.getBoundingClientRect().bottom + 16 - window.innerHeight
        if (below > 0) window.scrollBy(0, below)
      }
      d.rendered = v
      d.inserted = true
    }
    if (e.phase === 'done') end(d.detached ? 'Dictation stopped when you edited the text; your edits are kept.' : null)
    else if (e.phase === 'error') end(`${e.error} The text so far is kept.`)
    else {
      if (d.phase !== 'finishing') d.phase = e.phase // a stop asked for here outranks progress already in flight
      render()
    }
  }

  // The comment box's keydown, first: Space taps and holds. True when the key was taken.
  function keydown(e) {
    const plainSpace = e.key === ' ' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !e.isComposing
    if (plainSpace && (space || dict?.ptt)) {
      e.preventDefault() // key repeat while held, or a press while the last words of a hold are still arriving
      return true
    }
    if (plainSpace && !dict && o.connected() && o.info().available) {
      e.preventDefault()
      space = {held: false, timer: setTimeout(() => ((space.held = true), toggle(true)), HOLD_MS)}
      return true
    }
    if (space && !space.held) spaceUp() // the next key went down before Space came up: it was a tap
    return false
  }

  // The comment box's input: typing wins, so stop listening rather than overwrite the edit with the next transcript.
  function input() {
    const d = dict
    if (d && !d.detached && textEl.value !== d.rendered) {
      d.detached = true
      stop()
    }
  }

  return {
    get active() {
      return dict
    },
    render,
    toggle,
    stop,
    cancel,
    end,
    onEvent,
    keydown,
    input,
  }
}
