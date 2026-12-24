import type { CliRenderer } from "@opentui/core"

// openforge (spec click-selection-into-composer, C3): tmux drops a passthrough (`ESC P tmux; … ESC \`) that it reads in
// the same turn of its loop as a frame's end (`?2026l`) or an alternate-screen switch before it: written in one go
// with a frame it never arrived, written just after one only now and then. So openforge's own writes that pass through
// tmux, the request for Shift with the mouse and the clipboard's copies, go out at the start of a frame, ahead of its
// output, once everything written before them is out and a quiet gap has passed. That frame waits for them.

/** The quiet gap after the earlier output: 5 ms was always enough in tmux 3.7c. */
export const GAP_MS = 10
/** The longest a frame waits for the earlier output to be written. */
const IDLE_LIMIT_MS = 200

export type PassthroughWriter = ReturnType<typeof createPassthroughWriter>

export function createPassthroughWriter(input: {
  readonly renderer: Pick<CliRenderer, "setFrameCallback" | "removeFrameCallback" | "requestRender" | "on" | "off">
  /** Resolves once everything the renderer queued is written to the terminal. */
  readonly idle: () => Promise<void>
}) {
  let queue: { readonly write: () => void; readonly done: () => void }[] = []
  // After the renderer's destroy no frame comes: writes go out at once.
  let ended = false

  const flush = () => {
    const due = queue
    queue = []
    due.forEach((entry) => {
      entry.write()
      entry.done()
    })
  }
  const frame = async () => {
    if (queue.length === 0) return
    await Promise.race([input.idle(), Bun.sleep(IDLE_LIMIT_MS)])
    await Bun.sleep(GAP_MS)
    flush()
  }
  // The terminal is restored after this, in a later microtask: what waits goes out ahead of it.
  const onDestroy = () => {
    if (queue.length > 0) Bun.sleepSync(GAP_MS)
    flush()
    ended = true
  }
  input.renderer.setFrameCallback(frame)
  input.renderer.on("destroy", onDestroy)

  return {
    /** Writes at the start of the next frame, apart from the output before it; resolves once written. */
    later(write: () => void): Promise<void> {
      if (ended) {
        write()
        return Promise.resolve()
      }
      const { promise, resolve } = Promise.withResolvers<void>()
      queue.push({ write, done: resolve })
      input.renderer.requestRender()
      return promise
    },
    /** Writes at once, after what waits and a quiet gap: on exit, where no frame comes. */
    now(write: () => void) {
      Bun.sleepSync(GAP_MS)
      flush()
      write()
    },
    dispose() {
      input.renderer.removeFrameCallback(frame)
      input.renderer.off("destroy", onDestroy)
      ended = true
      queue.forEach((entry) => entry.done())
      queue = []
    },
  }
}
