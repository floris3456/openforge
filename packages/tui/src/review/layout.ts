import type { PacerReviewItem } from "@opencode/client"
import { stringWidth } from "../util/string-width"
import type { Size } from "./marks"
import { wordsSize, wrap, type Words } from "./words"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "The size it is made for", its second version,
// "Same layout as the dashboard", and its page `docs/reference/review-screen.md`): the review screen's rows and columns
// for the cells openforge has. The header's line, the framed panel of the picture beside its comparison (a text, a
// decision), the bar under it (the small pictures, the large count, the comment box) and the line of keys. All of it is
// reckoned once for a round, from the window and from what CLIProxyPacer says of the items, never from the item on show or
// from a file that has loaded, so that nothing moves or changes its size while he steps through them (task g3zmv46h3kwp).
// Designed at 127 × 48 (the owner's 1280 × 1065 window, 10 × 21 px cells, inside tmux); usable from 80 × 24; below it,
// only a line asking for a larger window.

export const MIN_WIDTH = 80
export const MIN_HEIGHT = 24
/** From this width a picture and its comparison stand side by side, the header's buttons with their words. */
export const BESIDE_WIDTH = 100
/** The bar's rows at least: the row's line of words and its places. */
export const BAR = 6
/** The smallest place of the row: its frame around a picture of 8 × 3 cells. */
export const TILE = { width: 10, height: 5 }
/** The panel's rows inside its frame at least: those it has in the smallest window. */
const PANEL_MIN = 13
/** The comment box's rows at least, its title included. */
const COMMENT = 6
/** The large count's rows with its words beside it, an empty one under it included. */
const COUNT_LINE = 4
/** The columns of a digit of its figures, the one between two included. */
const DIGIT = 4
/** The columns the row's words need beside an item's name: who sent it, and when. */
const SENT = 40
/**
 * The share of a round's pictures that the panel is high enough for: with 1 the highest one decides, and wide ones stand
 * over empty rows; with less, those above are fitted in, and F shows them large.
 */
export const SUITS = 0.5
/** The places of the row in view at least, where the window has the columns: they are as large as leaves so many. */
const PLACES = 4
/** The shape of a place, width by height: most pictures are wide. */
const SHAPE = 3 / 2
/** The rows a line of a text is taken for: how long it is isn't known before the text is read. One too long scrolls. */
const LINE_ROWS = 2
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
  /** A row between the panel and the bar where there is room, and the bar has no use for it. */
  readonly gap: number
  readonly bar: Bar
  /**
   * What the round says to the person, over its items: in the panel's upper frame line, where it takes no row, or where
   * it doesn't fit there, in rows of its own above the panel. Never cut.
   */
  readonly notice?: { readonly frame: string } | { readonly rows: readonly string[] }
}

export interface Bar {
  readonly rows: number
  /** The columns of its first line, the row's words: all of them, or in a low bar those left of the comment's title. */
  readonly line: number
  /** The row of small pictures: the size of each place, how many stand in view, and the columns they take. */
  readonly row: { readonly height: number; readonly width: number; readonly places: number; readonly columns: number }
  /**
   * The large count, right of the row or under it; `flat` has its words beside the figures, not under them. `figure` is
   * the room of the round's longest number, so that the words stay where they are from item 9 to 10.
   */
  readonly count: { readonly left: number; readonly top: number; readonly flat: boolean; readonly figure: number }
  /**
   * The comment: its box's columns and rows, under a line for its title. In a low bar that line is the row's too: the
   * title stands `indent` columns further right than the box, so that the row's words have room.
   */
  readonly comment: {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
    readonly indent: number
  }
}

export type LayoutInput = {
  readonly notice?: string
  readonly items?: readonly PacerReviewItem[]
  /** A cell's pixels. */
  readonly cell?: Size
  /** The words over an item's pane. */
  readonly words?: (item: PacerReviewItem, pane: "result" | "compare") => Words | undefined
  /** Nothing is handed in: there is no row and no count, and the comment box has the bar to itself. */
  readonly empty?: boolean
  /** One pane over the whole width and every row (F). */
  readonly single?: boolean
  /** How large a share of the pictures the panel suits; `SUITS` unless told. */
  readonly suits?: number
}

/**
 * The layout of a round in a window of `width` × `height` cells; the screen is the full dialog's, two columns and a row
 * less.
 */
export function reviewLayout(width: number, height: number, input: LayoutInput = {}): Layout {
  const { items = [], cell = { width: 10, height: 21 } } = input
  const small = width < MIN_WIDTH || height < MIN_HEIGHT
  const columns = width - 2
  const rows = height - 1
  const said = input.notice === undefined ? undefined : noticeIn(input.notice, columns)
  const above = said && "rows" in said ? said.rows.length : 0
  // Its rows take the empty one's place first.
  const gap = rows >= 40 && above === 0 ? 1 : 0
  const most = Math.max(3, rows - 1 - above - gap - BAR - 1)
  const words = most - 2 < WORDS_FULL_ROWS ? 1 : 4
  const inner = Math.max(0, columns - 2)
  const beside = width >= BESIDE_WIDTH
  const half = Math.floor((inner - 1) / 2)
  /** The rows an item needs inside the frame, as far as what is said of its files tells. */
  const need = (item: PacerReviewItem) => {
    if (item.kind === "decision") return decisionRows(item, inner)
    const both = beside && item.compare !== undefined
    const wide = both ? half : inner
    const panes = (["result", "compare"] as const).flatMap((pane) => {
      const file = pane === "result" ? item.file : item.compare
      const over = input.words?.(item, pane)
      return file ? [{ file, over: over ? wordsSize(over, wide, words).height : 0 }] : []
    })
    // Two pictures side by side start on one row, under the longer words.
    const longest = Math.max(0, ...panes.flatMap(({ file, over }) => (file.mime.startsWith("text/") ? [] : [over])))
    const known = panes.flatMap(({ file, over }) => {
      // An empty row between its words and its lines.
      if (file.mime.startsWith("text/")) return file.lines === undefined ? [] : [over + 1 + file.lines * LINE_ROWS]
      if (!file.width || !file.height) return []
      const scale = Math.min(1, (wide * cell.width) / file.width)
      return [(both ? longest : over) + Math.ceil((file.height * scale) / cell.height)]
    })
    return known.length > 0 ? Math.max(...known) : undefined
  }
  const pictures = items.filter((item) => item.kind === "picture")
  const needs = (pictures.length > 0 ? pictures : items).flatMap((item) => need(item) ?? []).sort((a, b) => a - b)
  // A round without a picture has no less than half of the window: its few lines don't stand over an endless comment box.
  const least = pictures.length > 0 ? PANEL_MIN + 2 : Math.round(rows / 2)
  const suited = needs[Math.max(0, Math.ceil(needs.length * (input.suits ?? SUITS)) - 1)]
  const panel = suited === undefined || input.single ? most : Math.min(most, Math.max(least, suited + 2))
  const spare = panel < most
  const bar = barIn(
    { width: columns, height: BAR + (spare ? gap + most - panel : 0) },
    width >= 160 ? 52 : beside ? 40 : 28,
    items,
    cell,
  )
  return {
    small,
    width: columns,
    beside,
    shortButtons: !beside,
    panel,
    inner: { width: inner, height: panel - 2 },
    words,
    gap: spare ? 0 : gap,
    bar: input.empty
      ? { ...bar, line: columns, comment: { left: 0, top: 1, width: columns, height: bar.rows - 2, indent: 0 } }
      : bar,
    ...(said ? { notice: said } : {}),
  }
}

/** The rows a decision takes: its question, the agent's words and each option, an empty row before each. */
function decisionRows(item: PacerReviewItem, width: number) {
  const parts = [item.question ?? item.name, ...(item.comment ? [item.comment] : []), ...(item.options ?? [])]
  // An option's mark, number and "(recommended)" stand on its line too.
  return parts.reduce((sum, part) => sum + 1 + wrap(part, Math.max(8, width - 24)).length, 0)
}

/** The digits of a round's numbers: two at least, so that a tenth item handed in while he looks moves nothing. */
const digitsOf = (items: readonly PacerReviewItem[]) =>
  Math.max(2, String(items.length).length, ...items.map((item) => String(item.n).length))

/** The widest the count gets in a round: the same through all its items and answers, so that nothing beside it moves. */
export function countWidth(items: readonly PacerReviewItem[]) {
  const n = "9".repeat(digitsOf(items))
  return Math.max(`item ${n} · ${n} of ${n}`.length, `${n} answered · ${n} to go`.length)
}

/** Where the comment box and the count stand by the row: under it, beside it one over the other, or beside it in a line. */
type Way = { readonly way: "under" | "over" | "line"; readonly columns: number; readonly rows: number }

/**
 * The bar in `room`: the row's places, of one size whatever the items are and however many, as large as leaves `PLACES`
 * of them in view; the comment box, `least` columns wide or more, and the count take what the row leaves.
 */
function barIn(room: Size, least: number, items: readonly PacerReviewItem[], cell: Size): Bar {
  const count = countWidth(items) + 1
  const figure = digitsOf(items) * DIGIT
  const under = room.height - 1
  const ways: readonly Way[] = [
    ...(under >= TILE.height + COMMENT ? [{ way: "under" as const, columns: room.width, rows: under - COMMENT }] : []),
    under >= COUNT_LINE + COMMENT
      ? { way: "over", columns: room.width - 1 - Math.max(least, figure + 1 + count), rows: under }
      : { way: "line", columns: room.width - 1 - count - least, rows: under },
  ]
  const { way, height, places, width } = ways
    .flatMap((one) =>
      Array.from({ length: Math.max(1, one.rows - TILE.height + 1) }, (_, more) => {
        const height = TILE.height + more
        const width = Math.max(TILE.width, Math.round(((height - 2) * cell.height * SHAPE) / cell.width) + 2)
        const places = Math.max(1, Math.floor((one.columns + 1) / (width + 1)))
        // Over the whole width they take all of it; beside the comment box that has what they leave.
        return { ...one, height, places, width: one.way === "under" ? Math.floor((one.columns + 1) / places) - 1 : width }
      }),
    )
    .reduce((a, b) => {
      if (Math.min(PLACES, a.places) !== Math.min(PLACES, b.places)) return a.places > b.places ? a : b
      return b.height > a.height || (b.height === a.height && b.places > a.places) ? b : a
    })
  const shown = Math.min(places, items.length)
  const columns = Math.max(0, shown * (width + 1) - 1)
  const left = columns > 0 ? columns + 1 : 0
  const bar = { rows: room.height, row: { height, width, places: shown, columns }, line: room.width }
  if (way === "over")
    return {
      ...bar,
      count: { left, top: 1, flat: true, figure },
      comment: { left, top: 1 + COUNT_LINE, width: room.width - left, height: under - COUNT_LINE - 1, indent: 0 },
    }
  if (way === "under") {
    // A column in, as the frames over it are drawn: its figures would look cut at the edge.
    const counted = { left: 1, top: 2 + height, flat: true, figure }
    const beside = 1 + figure + 1 + count + 1
    // Few items: the box right of them over the bar's whole height, the count under them.
    if (room.width - Math.max(left, beside) >= least) {
      const from = Math.max(left, beside)
      return {
        ...bar,
        count: counted,
        comment: { left: from, top: 1, width: room.width - from, height: under - 1, indent: 0 },
      }
    }
    if (left + count <= room.width)
      return {
        ...bar,
        count: { left, top: 1, flat: false, figure },
        comment: { left: 0, top: 1 + height, width: room.width, height: under - height - 1, indent: 0 },
      }
    return {
      ...bar,
      count: counted,
      comment: { left: beside, top: 1 + height, width: room.width - beside, height: under - height - 1, indent: 0 },
    }
  }
  const wide = room.width - left - count
  const named = Math.max(0, ...items.map((item) => stringWidth(item.name)))
  const line = Math.min(room.width - least - 1, Math.max(left + count, named + SENT) - 1)
  return {
    ...bar,
    // Three columns between the row's words, which end in how many follow, and the comment's title.
    line: line - 2,
    count: { left, top: 1, flat: false, figure },
    comment: { left: room.width - wide, top: 0, width: wide, height: under, indent: line + 1 - (room.width - wide) },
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
