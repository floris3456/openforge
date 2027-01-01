import type { KeyEvent, TimerHandle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createSignal, onCleanup } from "solid-js"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "Held reviews"): a key that does something only when
// it is pressed once more, as what it does can't be taken back. The first press asks, in words that say what the second
// will do; any other key drops that and does what it always does.

/**
 * How long no key may come after the second press before it counts. A key held down comes again within it, and most
 * terminals, tmux among them, don't tell that from a press: 40 ms apart by KDE's defaults, after 600 ms.
 */
const QUIET_MS = 150

/** What was asked to be pressed again, while `holds` says that the second press would still do it. */
export function createAgain<What extends string>(holds: (what: What) => boolean) {
  const renderer = useRenderer()
  const [what, setWhat] = createSignal<What>()
  let waiting: TimerHandle | undefined
  const drop = () => {
    if (waiting !== undefined) renderer.clock.clearTimeout(waiting)
    waiting = undefined
    setWhat(undefined)
  }
  /** Whether the keys come too fast for presses: until it has been quiet, none of them counts. */
  let running = false
  let last: { readonly at: number; readonly letter: boolean } | undefined
  /** The key that is handled now: what the one before it had asked, whether it came within the quiet, and in a word. */
  let now:
    | {
        readonly event: KeyEvent
        readonly asked?: What
        readonly waited: boolean
        readonly soon: boolean
        readonly word: boolean
      }
    | undefined
  const key = (event: KeyEvent) => {
    const at = renderer.clock.now()
    const letter = event.name.length === 1
    const soon = last !== undefined && at - last.at < QUIET_MS
    now = { event, asked: what(), waited: waiting !== undefined, soon, word: soon && letter && last!.letter }
    last = { at, letter }
    drop()
  }
  renderer.keyInput.prependListener("keypress", key)
  onCleanup(() => {
    renderer.keyInput.off("keypress", key)
    drop()
  })
  createEffect(() => {
    const asked = what()
    if (asked !== undefined && !holds(asked)) drop()
  })
  // A click does what it always does, and drops it then.
  createEffect(() => {
    if (what() === undefined) return
    renderer.root.onMouseUp = drop
    onCleanup(() => (renderer.root.onMouseUp = undefined))
  })
  return {
    what,
    drop,
    /**
     * Asks for `next` to be pressed again, or does it once that was and no key followed. What runs without its key, as
     * from the list of commands, is done at once: `event` is none of a key then.
     */
    press(next: What, event: KeyEvent | undefined, act: () => void) {
      if (event === undefined || event !== now?.event) return act()
      const first = now.asked !== next
      // A letter right after another is part of a word he types, whose next one may be the same.
      running = first ? now.word : now.soon && (running || now.waited)
      setWhat(() => next)
      if (first || running) return
      waiting = renderer.clock.setTimeout(() => {
        drop()
        act()
      }, QUIET_MS)
    },
  }
}

const words = new Map<string, () => string | undefined>()

/** Has the list of commands ask for Enter once more before it runs `id`, while `says` has words for what that would do. */
export function askAgain(id: string, says: () => string | undefined) {
  words.set(id, says)
  onCleanup(() => {
    if (words.get(id) === says) words.delete(id)
  })
}
export const againWords = (id: string) => words.get(id)?.()
