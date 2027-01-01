import { NativeError, NativeStatus, RendererControlState, type CliRenderer, type KeyEvent } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createSignal, onCleanup } from "solid-js"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "Held reviews"): a key that does something only when
// it is pressed once more, as what it does can't be taken back. The first press asks, in words that say what the second
// will do; any other key drops that and does what it always does.

/** What openforge asks of a terminal that speaks the kitty keyboard protocol (`useKittyKeyboard` in `app.tsx`). */
const PLAIN = 0b00101
/** What tells a key that repeats, as it is held down, from one pressed again. */
export const REPEATS = {
  /** Of every key but Enter, Tab and Backspace. */
  letters: 0b00010,
  /** Of those too: every key comes as a code then, with the text it types. */
  all: 0b11010,
} as const

const asked = new WeakMap<CliRenderer, readonly number[]>()

function setKeys(renderer: CliRenderer) {
  if (renderer.isDestroyed || renderer.controlState === RendererControlState.EXPLICIT_SUSPENDED) return
  try {
    renderer.enableKittyKeyboard((asked.get(renderer) ?? []).reduce((all, flags) => all | flags, PLAIN))
  } catch (error) {
    if (!(error instanceof NativeError) || error.status !== NativeStatus.OutputBackpressure) throw error
    setTimeout(() => setKeys(renderer), 100)
  }
}

/** Has the terminal say which keys repeat while `when` holds; one that can't goes on as it was. */
export function useRepeats(when: () => boolean, flags: number) {
  const renderer = useRenderer()
  createEffect(() => {
    if (!when()) return
    asked.set(renderer, [...(asked.get(renderer) ?? []), flags])
    setKeys(renderer)
    onCleanup(() => {
      const all = asked.get(renderer)!
      asked.set(renderer, all.toSpliced(all.indexOf(flags), 1))
      setKeys(renderer)
    })
  })
}

/** What was asked to be pressed again, while `holds` says that the second press would still do it. */
export function createAgain<What extends string>(holds: (what: What) => boolean) {
  const renderer = useRenderer()
  const [what, setWhat] = createSignal<What>()
  const drop = () => void setWhat(undefined)
  /** What the key before the one that is handled now asked. */
  let before: What | undefined
  let pressed: KeyEvent | undefined
  const key = (event: KeyEvent) => {
    pressed = event
    if (event.repeated) return
    before = what()
    drop()
  }
  renderer.keyInput.prependListener("keypress", key)
  onCleanup(() => renderer.keyInput.off("keypress", key))
  createEffect(() => {
    const now = what()
    if (now !== undefined && !holds(now)) drop()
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
     * Whether this press is the second one; the first asks, and a key held down counts as neither. What runs without its
     * key, as from the list of commands, needs no second one: `event` is none of a key then.
     */
    press(next: What, event: KeyEvent | undefined) {
      if (event === undefined || event !== pressed) return true
      if (event.repeated) return false
      if (before === next) return true
      setWhat(() => next)
      return false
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
