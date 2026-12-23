import { stringWidth } from "../util/string-width"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "The size it is made for", and its second
// version, "Same layout as the dashboard"): the review screen's rows and columns for the cells openforge has. As on
// the dashboard: the header's line, the framed panel of the picture beside its comparison (a text, a decision), the
// bar under it (the large count, the strip of items, the comment box) and the line of keys. Designed at 127 × 48 (the
// owner's 1280 × 1065 window, 10 × 21 px cells, inside tmux); usable from 80 × 24; below it, only a line asking for a
// larger window.

export const MIN_WIDTH = 80
export const MIN_HEIGHT = 24
/** From this width a picture and its comparison stand side by side, the header's buttons with their words. */
export const BESIDE_WIDTH = 100
/** The bar's rows: the strip's line of words and its tiles (a framed small picture of 3 rows). */
export const BAR = 6
/** A tile of the strip: its frame around a picture of 8 × 3 cells. */
export const TILE = { width: 10, height: 5 }

export interface Layout {
  /** Too small to review: only the line asking for a larger window shows. */
  readonly small: boolean
  /** Columns of the screen. */
  readonly width: number
  /** Whether a picture and its comparison stand side by side; otherwise F shows one, then the other. */
  readonly beside: boolean
  /** The header's buttons as "Pass" rather than "Pass P" and its places cut first. */
  readonly shortButtons: boolean
  /** Rows of the panel, its frame included. */
  readonly panel: number
  /** Rows and columns inside the panel's frame. */
  readonly inner: { readonly width: number; readonly height: number }
  /** A row between the panel and the bar, where there is room. */
  readonly gap: number
  /** Columns of the comment box in the bar. */
  readonly comment: number
  /**
   * What the round says to the person, over its items: in the panel's upper frame line, where it takes no row, or where
   * it doesn't fit there, in rows of its own above the panel. Never cut.
   */
  readonly notice?: { readonly frame: string } | { readonly rows: readonly string[] }
}

/**
 * The layout in a window of `width` × `height` cells, for a round that says `notice`; the screen is the full dialog's,
 * two columns and a row less.
 */
export function reviewLayout(width: number, height: number, notice?: string): Layout {
  const small = width < MIN_WIDTH || height < MIN_HEIGHT
  const columns = width - 2
  const rows = height - 1
  const said = notice === undefined ? undefined : noticeIn(notice, columns)
  const above = said && "rows" in said ? said.rows.length : 0
  // Its rows take the empty one's place first.
  const gap = rows >= 40 && above === 0 ? 1 : 0
  const panel = Math.max(3, rows - 1 - above - gap - BAR - 1)
  return {
    small,
    width: columns,
    beside: width >= BESIDE_WIDTH,
    shortButtons: width < BESIDE_WIDTH,
    panel,
    inner: { width: Math.max(0, columns - 2), height: panel - 2 },
    gap,
    comment: width >= 160 ? 52 : width >= BESIDE_WIDTH ? 40 : 28,
    ...(said ? { notice: said } : {}),
  }
}

/** `notice` in a panel of `columns`: in its frame line with a space, a dash and a corner on each side, else wrapped. */
function noticeIn(notice: string, columns: number): Layout["notice"] {
  const words = notice.split(/\s+/).filter((word) => word !== "")
  if (words.length === 0) return
  const line = words.join(" ")
  if (stringWidth(line) <= columns - 6) return { frame: ` ${line} ` }
  // A word wider than a row goes on in the next.
  const pieces = words.flatMap((word) =>
    [...word].reduce<string[]>((parts, char) => {
      const last = parts.at(-1)
      if (last === undefined || stringWidth(last + char) > columns) return [...parts, char]
      return [...parts.slice(0, -1), last + char]
    }, []),
  )
  return {
    rows: pieces.reduce<string[]>((lines, word) => {
      const last = lines.at(-1)
      if (last === undefined || stringWidth(`${last} ${word}`) > columns) return [...lines, word]
      return [...lines.slice(0, -1), `${last} ${word}`]
    }, []),
  }
}

/** The columns of each of two panes side by side in the panel, a line between them. */
export function besideWidth(layout: Layout) {
  return Math.floor((layout.inner.width - 1) / 2)
}
