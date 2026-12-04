import type { StreamEvent } from "./daemon.js"

export type Redraw = {
  readonly cols: number
  readonly rows: number
  readonly tail: number
  readonly checkpoint: Uint8Array
}

/**
 * A terminal's events in their order, each `resized` event redrawn from a snapshot taken right after it.
 * Its own checkpoint leaves out the blank rows at the bottom of the screen, as a snapshot's did before `withBlankRows`:
 * a pane drawing it after a resize, with a history longer than the screen, drew everything lower and the output after
 * it overwrote its last line. With no output since the resize, the event carries the snapshot's checkpoint instead.
 * Otherwise the event stays as it came, every byte of output follows, and once that output reaches the snapshot's, a
 * second `resized` of the same size carries the snapshot's checkpoint, which a pane draws after a reset as it does any.
 * When the snapshot fails or has another size (a later resize follows), the event stays as it came.
 */
export function redrawn(
  onEvent: (event: StreamEvent) => void,
  redraw: (done: (fresh: Redraw | undefined) => void) => void,
) {
  const waiting: StreamEvent[] = []
  let busy = false
  let stopped = false
  let position = 0
  let pending: { readonly tail: number; readonly event: StreamEvent } | undefined
  const emit = (event: StreamEvent) => {
    if (event.type !== "output") {
      if (event.type === "resized" || event.type === "exited") pending = undefined
      return onEvent(event)
    }
    position = Math.max(position, event.end)
    if (!pending || event.end < pending.tail) return onEvent(event)
    const cut = Math.min(Math.max(0, pending.tail - event.start), event.data.length)
    if (cut > 0) onEvent({ ...event, end: event.start + cut, data: event.data.subarray(0, cut) })
    onEvent(pending.event)
    pending = undefined
    if (cut < event.data.length) onEvent({ ...event, start: event.start + cut, data: event.data.subarray(cut) })
  }
  const drain = () => {
    while (!busy && !stopped && waiting.length > 0) {
      const event = waiting.shift()!
      if (event.type !== "resized") {
        emit(event)
        continue
      }
      busy = true
      redraw((fresh) => {
        busy = false
        if (stopped) return
        if (!fresh || fresh.cols !== event.cols || fresh.rows !== event.rows || fresh.tail < position) emit(event)
        else if (fresh.tail === position) emit({ ...event, checkpoint: fresh.checkpoint })
        else {
          emit(event)
          pending = { tail: fresh.tail, event: { ...event, checkpoint: fresh.checkpoint } }
        }
        drain()
      })
    }
  }
  return {
    /** Where the attachment's output starts, its replay's end. */
    from: (offset: number) => {
      position = Math.max(position, offset)
    },
    push: (event: StreamEvent) => {
      if (stopped) return
      waiting.push(event)
      drain()
    },
    stop: () => {
      stopped = true
      waiting.length = 0
    },
  }
}
