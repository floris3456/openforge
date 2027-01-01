import { stringWidth } from "../util/string-width"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "The size it is made for", its second version,
// "Same layout as the dashboard", and its page `docs/reference/review-screen.md`): the review screen's rows and columns
// for the cells openforge has. The header's line, the framed panel of the picture beside its comparison (a text, a
// decision), the bar under it and the line of keys. The bar looks as the dashboard's (task 9z7bppq68wdy): the large
// count, the row of small pictures under the item's name, the comment box; it has the same few rows in every window, and
// the panel all others. All of it is reckoned once for a round, from the window and from how many items it has, so that
// nothing moves or changes its size while he steps through them (task g3zmv46h3kwp).
// Designed at 127 × 48 (the owner's 1280 × 1065 window, 10 × 21 px cells, inside tmux); usable from 80 × 24; below it,
// only a line asking for a larger window.

export const MIN_WIDTH = 80
export const MIN_HEIGHT = 24
/** From this width a picture and its comparison stand side by side, the header's buttons with their words. */
export const BESIDE_WIDTH = 100
/** The bar's rows: the count's figures over its two lines of words. */
export const BAR = 5
/** A small picture's cells, a column between two: about the dashboard's 76 × 52 px. */
export const TILE = { width: 8, height: 3 }
/** The share of the columns the comment box has, as on the dashboard. */
const COMMENT = 2 / 5
/** The columns the count's words need: "12 answered", "2 decisions". */
const COUNT_WORDS = 11
/** The columns of the others' block: "321 / 321  O" over "the reviewer". */
const OTHERS = 12
/** Below this many rows a pane's words keep one line, so a picture keeps its room. */
const WORDS_FULL_ROWS = 20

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
  /** Lines of an agent's words over a pane at most. */
  readonly words: number
  readonly bar: Bar
  /**
   * What the round says to the person, over its items: in the panel's upper frame line, where it takes no row, or where
   * it doesn't fit there, in rows of its own above the panel. Never cut.
   */
  readonly notice?: { readonly frame: string } | { readonly rows: readonly string[] }
}

/** Where the bar's three parts stand, from left to right, each from its first row on. */
export interface Bar {
  /** The large count, in the middle of its columns: those its widest form in the round takes. */
  readonly count: { readonly left: number; readonly width: number }
  /** The small pictures in view under a line of words `width` columns wide. */
  readonly row: { readonly left: number; readonly width: number; readonly places: number }
  /** After them, under the same line, the number of the others where only some items need him. */
  readonly others?: { readonly left: number; readonly width: number }
  readonly comment: { readonly left: number; readonly width: number }
}

/**
 * The layout of a round of `count` items in a window of `width` × `height` cells; the screen is the full dialog's, two
 * columns and a row less. Without `count` nothing is handed in: the comment box has the bar to itself. With `others`, the
 * row holds `count` items that need him and at times as many others after them. `end`: the columns of the panel's upper
 * frame line that the end of a held review has.
 */
export function reviewLayout(
  width: number,
  height: number,
  input: { readonly notice?: string; readonly count?: number; readonly others?: number; readonly end?: number } = {},
): Layout {
  const columns = width - 2
  const said = input.notice === undefined ? undefined : noticeIn(input.notice, columns, input.end)
  const above = said && "rows" in said ? said.rows.length : 0
  // The header's row and the line of keys.
  const panel = Math.max(3, height - 1 - 1 - above - BAR - 1)
  return {
    small: width < MIN_WIDTH || height < MIN_HEIGHT,
    width: columns,
    beside: width >= BESIDE_WIDTH,
    shortButtons: width < BESIDE_WIDTH,
    panel,
    inner: { width: Math.max(0, columns - 2), height: panel - 2 },
    words: panel - 2 < WORDS_FULL_ROWS ? 1 : 4,
    bar: barIn(columns, input.count, input.others),
    ...(said ? { notice: said } : {}),
  }
}

/** The columns of the count's figures: three a digit and one between two, the stroke between its numbers three. */
export const figuresWidth = (at: number, of: number) => 4 * (String(at).length + String(of).length) + 1

function barIn(columns: number, count: number | undefined, others = 0): Bar {
  if (count === undefined)
    return { count: { left: 0, width: 0 }, row: { left: 0, width: 0, places: 0 }, comment: { left: 0, width: columns } }
  // A column in: figures at the window's edge look cut.
  const counted = { left: 1, width: Math.max(COUNT_WORDS, figuresWidth(count, count)) }
  const comment = Math.round(columns * COMMENT)
  const left = counted.left + counted.width + 1
  const width = columns - comment - 2 - left
  const room = others > 0 ? width - OTHERS - 1 : width
  return {
    count: counted,
    row: { left, width, places: Math.min(count + others, Math.max(1, Math.floor((room + 1) / (TILE.width + 1)))) },
    ...(others > 0 ? { others: { left: left + width - OTHERS, width: OTHERS } } : {}),
    comment: { left: columns - comment, width: comment },
  }
}

/**
 * The first item in view of a row of `places` once the item at `index` of `count` is on show, `first` being it before:
 * the row moves as little as keeps the mark off its first and last place, where the round's own ends don't stand. So →
 * moves the mark to the last place but one and from there the row under it, and ← does the same on the other side. Of
 * two places the mark keeps the first, so that the next item is always in view; a single one shows the item itself.
 */
export function rowFrom(first: number, index: number, places: number, count: number) {
  const low = index - Math.max(0, places - 2)
  const high = Math.max(low, index - 1)
  return Math.max(0, Math.min(count - places, Math.max(low, Math.min(high, first))))
}

/** `notice` in a panel of `columns`: in its frame line with a space, a dash and a corner on each side, else wrapped. */
function noticeIn(notice: string, columns: number, end = 0): Layout["notice"] {
  const words = notice.split(/\s+/).filter((word) => word !== "")
  if (words.length === 0) return
  const line = words.join(" ")
  if (stringWidth(line) <= columns - 6 - end) return { frame: ` ${line} ` }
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
