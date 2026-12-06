import { passthrough } from "./image/placeholder"
import type { PassthroughWriter } from "./passthrough-writer"
import { onSuspend } from "./util/renderer"

// openforge (spec click-selection-into-composer, C2): Ghostty keeps Shift with the mouse for its own selection unless
// the program asks for it with XTSHIFTESCAPE, and tmux passes that request on only wrapped in its passthrough. The
// setting is the terminal window's, shared by every tmux pane and window, so openforge holds it only while it has
// focus: it asks at start, on a focus-in (at once and again a little later: tmux drops one sent while it redraws for
// an attach), after a resume and, at most once a second, while the mouse moves with no button held, which mends a
// lost request before the next press. It gives Shift back on a focus-out, before it suspends and on exit.

const ASK = "\x1b[>1s"
const GIVE_BACK = "\x1b[>0s"
const AGAIN_MS = 300
const RESEND_MS = 1000

type Renderer = {
  on(event: "focus" | "blur" | "destroy", listener: () => void): unknown
  off(event: "focus" | "blur" | "destroy", listener: () => void): unknown
}

export function createMouseShift(input: {
  readonly renderer: Renderer
  readonly writer: Pick<PassthroughWriter, "later" | "now">
  /** Writes into the renderer's ordered output. */
  readonly write: (bytes: Uint8Array) => unknown
  /** openforge runs inside tmux (`TMUX` is set). */
  readonly tmux: boolean
  readonly againMs?: number
  readonly resendMs?: number
}) {
  let focused = true
  let suspended = false
  let ended = false
  // A request went out (or waits to) since the last give-back.
  let held = false
  let askedAt = -Infinity
  let again: ReturnType<typeof setTimeout> | undefined

  const bytes = (sequence: string) => Buffer.from(input.tmux ? passthrough(sequence) : sequence, "latin1")
  const ask = () => {
    if (!focused || suspended || ended) return
    held = true
    askedAt = performance.now()
    void input.writer.later(() => input.write(bytes(ASK)))
  }
  const giveBack = () => {
    if (!held) return Promise.resolve()
    held = false
    return input.writer.later(() => input.write(bytes(GIVE_BACK)))
  }
  const stop = () => {
    clearTimeout(again)
    again = undefined
  }
  const onFocus = () => {
    focused = true
    stop()
    ask()
    again = setTimeout(ask, input.againMs ?? AGAIN_MS)
  }
  const onBlur = () => {
    focused = false
    stop()
    void giveBack()
  }
  const onDestroy = () => {
    stop()
    ended = true
    if (!held) return
    held = false
    input.writer.now(() => input.write(bytes(GIVE_BACK)))
  }
  input.renderer.on("focus", onFocus)
  input.renderer.on("blur", onBlur)
  input.renderer.on("destroy", onDestroy)
  const offSuspend = onSuspend(input.renderer, {
    async before() {
      stop()
      suspended = true
      await giveBack()
    },
    after() {
      suspended = false
      ask()
    },
  })
  ask()

  return {
    /** The mouse moved with no button held. */
    move() {
      if (performance.now() - askedAt >= (input.resendMs ?? RESEND_MS)) ask()
    },
    /** Gives Shift back if held, at once: the renderer may be on its way out. */
    dispose() {
      stop()
      offSuspend()
      if (held && !ended) {
        held = false
        input.writer.now(() => input.write(bytes(GIVE_BACK)))
      }
      ended = true
      input.renderer.off("focus", onFocus)
      input.renderer.off("blur", onBlur)
      input.renderer.off("destroy", onDestroy)
    },
  }
}
