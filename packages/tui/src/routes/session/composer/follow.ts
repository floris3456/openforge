import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect } from "solid-js"

/** openforge: keeps the row under the cursor in sight in a tab's list, also as the tab shows again. */
export function followCursor(input: {
  active: () => boolean
  selected: () => number | undefined
  scroll: () => ScrollBoxRenderable | undefined
}) {
  createEffect(() => {
    const index = input.selected()
    if (!input.active() || index === undefined) return
    const scroll = input.scroll()
    const row = scroll?.getChildren()[index]
    if (row) scroll?.scrollChildIntoView(row)
  })
}
