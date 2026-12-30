import type { TextareaRenderable } from "@opentui/core"
import { onCleanup, onMount, Show, untrack } from "solid-js"
import { useTheme } from "../context/theme"

// openforge (the workspace's task xdsw2k3r4572): the field he writes in on the review screen. Each thing he can write has
// one of its own, filled and focused as it appears: no key of his comes before it is ready, or lands in another's.

/** The one field open at a time: `key` is what it edits, none while none is open, and `saved` what is kept of that. */
export function createField(key: () => string | undefined, saved: () => string) {
  let textarea: TextareaRenderable | undefined
  // What stood in it where it isn't drawn now: in a small window, or between two drawings of it.
  let hidden: { readonly key: string; readonly text: string } | undefined
  const standing = () => (hidden && hidden.key === key() ? hidden.text : saved())
  return {
    key,
    /** What stands in it now, his last key included. */
    text: () => untrack(() => textarea?.plainText ?? standing()),
    /** Takes back his last typing; whether there was any. */
    undo() {
      if (!textarea || textarea.plainText === untrack(saved)) return false
      textarea.undo()
      return true
    },
    /** What stood in it is kept or given up: opened again, it starts from what is saved. */
    left: () => void (hidden = undefined),
    /** Drawn for `mine`: what it starts from, and what to call as it goes. */
    drawn(mine: string, own: () => TextareaRenderable) {
      const start = untrack(standing)
      return {
        start,
        ready() {
          textarea = own()
          textarea.gotoBufferEnd()
        },
        gone() {
          if (textarea === own()) textarea = undefined
          if (own().isDestroyed) return
          const text = own().plainText
          own().blur()
          if (untrack(key) === mine) hidden = { key: mine, text }
        },
      }
    },
  }
}
export type Field = ReturnType<typeof createField>

export function FieldText(props: { readonly field: Field; readonly height: number }) {
  const theme = useTheme().surface("dialog")
  return (
    <Show when={props.field.key()} keyed>
      {(key) => {
        let own!: TextareaRenderable
        const drawn = props.field.drawn(key, () => own)
        onMount(drawn.ready)
        onCleanup(drawn.gone)
        return (
          <textarea
            ref={own}
            initialValue={drawn.start}
            focused
            height={props.height}
            wrapMode="word"
            textColor={theme.text.formfield.base}
            focusedTextColor={theme.text.formfield.base}
            cursorColor={theme.text.base}
          />
        )
      }}
    </Show>
  )
}
