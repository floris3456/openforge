// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "The size it is made for" and "Other window
// sizes"): the review screen's rows and columns for the cells openforge has. Designed at 127 × 48 (the owner's 1280 ×
// 1065 window, 10 × 21 px cells, inside tmux); usable from 80 × 24; below it, only a line asking for a larger window.

export const MIN_WIDTH = 80
export const MIN_HEIGHT = 24
/** From this width a picture and its comparison stand side by side, the header's buttons with their words. */
export const BESIDE_WIDTH = 100
/** Below {@link BESIDE_WIDTH}, from this height a picture's comparison stacks under it; lower, one pane at a time. */
export const STACK_HEIGHT = 56
/** Rows of the header (2), the panes' labels (1), the strip (1), the line of keys (1) and the frame (3). */
export const CHROME = 8

export type Panes = "beside" | "stacked" | "one"

export interface Layout {
  /** Too small to review: only the line asking for a larger window shows. */
  readonly small: boolean
  /** Columns inside the frame. */
  readonly width: number
  /** How a picture and its comparison share the panes' room. */
  readonly panes: Panes
  /** The header's buttons as "✓ P" rather than "✓ Pass P". */
  readonly shortButtons: boolean
  /** Rows of the item's words (and its notes) under the panes. */
  readonly words: number
  /** Rows of the comment box, its frame included (from 3 it has one). */
  readonly comment: number
  /** Rows of the panes: a picture's, or a text's and a decision's. */
  readonly pane: number
}

export function reviewLayout(width: number, height: number): Layout {
  const small = width < MIN_WIDTH || height < MIN_HEIGHT
  const words = height >= 60 ? 8 : height >= 40 ? 6 : height >= 30 ? 4 : 3
  const comment = height >= 40 ? 4 : height >= 30 ? 3 : 2
  const inner = Math.max(0, width - 2)
  return {
    small,
    width: inner,
    panes: width >= BESIDE_WIDTH ? "beside" : height >= STACK_HEIGHT ? "stacked" : "one",
    shortButtons: width < BESIDE_WIDTH,
    words,
    comment,
    pane: Math.max(0, height - CHROME - words - comment),
  }
}

/** The columns of each of two panes side by side, a column between them. */
export function besideWidth(layout: Layout) {
  return Math.floor((layout.width - 1) / 2)
}
