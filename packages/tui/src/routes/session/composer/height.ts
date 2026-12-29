import { createMemo, on, type Accessor } from "solid-js"
import { useStorage } from "../../../context/storage"

// openforge (the workspace's spec `docs/specs/toolbar.md`): the toolbar opens as high as the message box was, with room for
// at least LEAST rows of a list, and stays so on every tab until it closes; a longer list scrolls within it.

/** The message box's rows with nothing typed: a chat that opens with its toolbar has drawn none yet. */
const EMPTY = 6
/** The toolbar's rows around a tab's list: the row over the tab bar, the tab bar and the hints. */
const FRAME = 3
/** The fewest rows a tab's list has. */
const LEAST = 5

/** The message box's height as last drawn, for every chat of this TUI: a chat opened from the toolbar keeps its height. */
export function useBoxHeight() {
  const [store, update] = useStorage().memory("composer-height", { initial: { rows: EMPTY } })
  return {
    rows: () => store.rows,
    /** Hidden, as while Find is open, it has none, and the last stays. */
    drawn(rows: number) {
      if (rows > 0 && rows !== store.rows) update((draft) => (draft.rows = rows))
    },
  }
}

/** The toolbar's rows, taken as it opens, and those of them a tab's list has. */
export function createToolbarHeight(open: Accessor<boolean>) {
  const box = useBoxHeight()
  const rows = createMemo(on(open, () => Math.max(box.rows(), LEAST + FRAME)))
  return { rows, list: () => rows() - FRAME }
}
