import type { PacerReviewFile, PacerReviewItem } from "@opencode/client"
import { stringWidth } from "../util/string-width"
import type { Size } from "./marks"
import { textRows, wordsSize, wrap, type Words } from "./words"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "The size it is made for", its second version,
// "Same layout as the dashboard", and "No wasted space"): the review screen's rows and columns for the cells openforge
// has. The header's line, the framed panel of the picture beside its comparison (a text, a decision), the bar under it
// (the small pictures, the large count, the comment box) and the line of keys. The panel takes the rows that the item of
// the round needs that needs most, so that stepping through the items moves nothing, but for items far higher than the
// usual ones, which have a height of their own; the rows it leaves go to the small pictures first, then to the comment
// box. Designed at 127 × 48 (the owner's 1280 × 1065 window, 10 × 21 px cells, inside tmux); usable from 80 × 24; below
// it, only a line asking for a larger window.

export const MIN_WIDTH = 80
export const MIN_HEIGHT = 24
/** From this width a picture and its comparison stand side by side, the header's buttons with their words. */
export const BESIDE_WIDTH = 100
/** The bar's rows at least: the strip's line of words and its tiles. */
export const BAR = 6
/** The smallest tile of the strip: its frame around a picture of 8 × 3 cells. */
export const TILE = { width: 10, height: 5 }
/** The panel's rows inside its frame at least: those it has in the smallest window. */
const PANEL_MIN = 13
/** The comment box's rows at least, its title included. */
const COMMENT = 6
/** The large count's rows with its words beside it, an empty one under it included. */
const COUNT_LINE = 4
/** The columns of a digit of its figures, the one between two included. */
const DIGIT = 4
/** The columns the strip's words need beside an item's name: who sent it, and when. */
const SENT = 40
/** What one more small picture in view is worth in cells drawn, where all don't fit. */
const SEEN = 60
/**
 * From how much more than the lowest picture of its round an item has a height of its own: past it, the panel as high as
 * that item would leave the lower one more than a quarter of it empty. The usual shapes with an agent's one line of words
 * or four stay within it, so that the panel keeps still among them; an upright 3:4 beside a 3:2 needs over 1.5 times.
 */
const FAR = 4 / 3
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
  /** The columns of its first line, the strip's words: all of them, or in a low bar those left of the comment's title. */
  readonly line: number
  /** The small pictures: their rows, their columns by item, the items of each line, and how many lines show. */
  readonly tiles: {
    readonly height: number
    readonly widths: readonly number[]
    readonly lines: readonly (readonly number[])[]
    readonly shown: number
    /** Columns they take. */
    readonly width: number
  }
  /** The large count, right of the small pictures; `flat` has its words beside the figures, not under them. */
  readonly count: { readonly left: number; readonly top: number; readonly flat: boolean }
  /**
   * The comment: its box's columns and rows, under a line for its title. In a low bar that line is the strip's too: the
   * title stands `indent` columns further right than the box, so that the strip's words have room.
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
  /** A text's lines, once it is read; until then the number of them it is said to have stands for them. */
  readonly text?: (file: PacerReviewFile) => readonly string[] | undefined
  /** One pane at a time over the whole width (F). */
  readonly single?: boolean
  /** Zoomed in: the panel takes every row, as what shows is a part of the picture. */
  readonly zoomed?: boolean
}

/** The layout for the item at `index` of the round; see `reviewLayouts`. */
export const reviewLayout = (width: number, height: number, input: LayoutInput = {}, index = 0) =>
  reviewLayouts(width, height, input)(index)

/**
 * The layouts of a round in a window of `width` × `height` cells, by the item on show; the screen is the full dialog's,
 * two columns and a row less. Items of one height get the very same layout.
 */
export function reviewLayouts(width: number, height: number, input: LayoutInput = {}): (index: number) => Layout {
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
  const needs = items.map((item) => {
    if (item.kind === "decision") return decisionRows(item, inner)
    const both = beside && !input.single && item.compare !== undefined
    const wide = both ? half : inner
    const panes = (["result", "compare"] as const).flatMap((pane) => {
      const file = pane === "result" ? item.file : item.compare
      const over = input.words?.(item, pane)
      return file ? [{ file, over: over ? wordsSize(over, wide, words).height : 0 }] : []
    })
    // Two pictures side by side start on one row, under the longer words.
    const longest = Math.max(0, ...panes.flatMap(({ file, over }) => (file.mime.startsWith("text/") ? [] : [over])))
    return Math.max(
      0,
      ...panes.map(({ file, over }) => {
        if (file.mime.startsWith("text/")) {
          const lines = input.text?.(file)
          // An empty row between its words and its lines.
          return over + 1 + (lines ? textRows(lines, wide, most) : (file.lines ?? Infinity))
        }
        if (!file.width || !file.height) return 0
        const scale = Math.min(1, (wide * cell.width) / file.width)
        return (both ? longest : over) + Math.ceil((file.height * scale) / cell.height)
      }),
    )
  })
  // A round without a picture has no less than half of the window: its few lines don't stand over an endless comment box.
  const least = items.some((item) => item.kind === "picture") ? PANEL_MIN + 2 : Math.round(rows / 2)
  const panels =
    items.length > 0 && !input.zoomed
      ? heights(
          needs.map((need) => Math.min(most, Math.max(least, need + 2))),
          items.map((item) => item.kind === "picture"),
        )
      : [most]
  const made = new Map<number, Layout>()
  return (index) => {
    const panel = panels[index] ?? panels[0]!
    const layout = made.get(panel) ?? layoutOf(panel)
    made.set(panel, layout)
    return layout
  }

  function layoutOf(panel: number): Layout {
    const spare = panel < most
    return {
      small,
      width: columns,
      beside,
      shortButtons: !beside,
      panel,
      inner: { width: inner, height: panel - 2 },
      words,
      gap: spare ? 0 : gap,
      bar: barIn(
        { width: columns, height: BAR + (spare ? gap + most - panel : 0) },
        width >= 160 ? 52 : beside ? 40 : 28,
        items,
        cell,
      ),
      ...(said ? { notice: said } : {}),
    }
  }
}

/**
 * The panel's rows for each item. The usual ones, up to `FAR` over the lowest picture, share the largest need among
 * them, as does what needs less; those above share theirs in the same way.
 */
function heights(needs: readonly number[], pictures: readonly boolean[]) {
  const drawn = needs.filter((_, at) => pictures[at])
  const tops = (lowest: number): readonly number[] => {
    const top = Math.max(...needs.filter((need) => need <= lowest * FAR))
    const above = needs.filter((need) => need > top)
    return above.length === 0 ? [top] : [top, ...tops(Math.min(...above))]
  }
  const shared = tops(Math.min(...(drawn.length > 0 ? drawn : needs)))
  return needs.map((need) => shared.find((top) => need <= top)!)
}

/** The rows a decision takes: its question, the agent's words and each option, an empty row before each. */
function decisionRows(item: PacerReviewItem, width: number) {
  const parts = [item.question ?? item.name, ...(item.comment ? [item.comment] : []), ...(item.options ?? [])]
  // An option's mark, number and "(recommended)" stand on its line too.
  return parts.reduce((sum, part) => sum + 1 + wrap(part, Math.max(8, width - 24)).length, 0)
}

/** The widest the count gets in a round: the same through all its items and answers, so that nothing beside it moves. */
export function countWidth(items: readonly PacerReviewItem[]) {
  const of = items.length
  const words = [...items.map((item) => `item ${item.n} · ${of} of ${of}`), `${of} answered · ${of} to go`]
  return Math.max(...words.map((line) => line.length))
}

/** An item's shape in the strip, width by height: its picture's, and a page's for a text or a decision. */
const shapeOf = (item: PacerReviewItem) =>
  item.kind === "picture" && item.file?.width && item.file.height ? item.file.width / item.file.height : 3 / 4

/**
 * The bar in `room`: the small pictures as large as they get with all of them in view, or with many of them where all
 * don't fit, in the place that leaves little of the bar empty. The comment box, `least` columns wide or more, takes what
 * they leave.
 */
function barIn(room: Size, least: number, items: readonly PacerReviewItem[], cell: Size): Bar {
  const count = countWidth(items) + 1
  const figure = String(Math.max(0, ...items.map((item) => item.n))).length * DIGIT
  const under = room.height - 1
  // A small picture stays small beside the large one: a third of the columns at most, no higher than its shape then is.
  const third = Math.floor((room.width - 1) / 3)
  // Without a picture a tile holds only words: no higher than they are, and as wide as makes them a few rows.
  const words = items.some((item) => item.kind === "picture")
    ? undefined
    : wordsTiles(items, Math.max(TILE.width, third))
  const widest = (height: number) => Math.max(0, ...items.map((item) => tileWidth(item, height, cell)))
  // The count and the comment box right of the strip, the box under the count, or in a low bar beside it; the count
  // under the strip and the box right of both; or the box below both, over the whole width.
  const places = [
    ...(under >= COUNT_LINE + COMMENT
      ? [{ place: "right" as const, columns: room.width - 1 - Math.max(least, figure + 1 + count), rows: under }]
      : [{ place: "beside" as const, columns: room.width - 1 - count - least, rows: under }]),
    ...(under >= TILE.height + COUNT_LINE
      ? [{ place: "left" as const, columns: room.width - 2 - least, rows: under - COUNT_LINE }]
      : []),
    ...(under >= TILE.height + COMMENT
      ? [{ place: "below" as const, columns: room.width - 1 - count, rows: under - COMMENT }]
      : []),
  ]
  // Under tiles as low as words the box takes the whole width where it can, so that no corner stays empty.
  const below = places.filter((one) => one.place === "below")
  const tried = (words && below.length > 0 ? below : places).flatMap(({ place, columns, rows }) =>
    Array.from({ length: Math.floor(rows / TILE.height) }, (_, at) => at + 1).flatMap((most) =>
      (words
        ? words.map((tile) =>
            tilesIn(
              items.map(() => tile.width),
              Math.min(tile.height, Math.floor(rows / most)),
              columns,
            ),
          )
        : [
            // Each height the lines can have, and the smallest tiles, of one width as they always were.
            ...Array.from({ length: Math.floor(rows / most) - TILE.height + 1 }, (_, more) => TILE.height + more)
              .filter((height) => height === TILE.height || widest(height) <= third)
              .map((height) => linesOf(items, height, columns, cell)),
            linesOf(items, TILE.height, columns),
          ]
      ).map((tiles) => {
        const shown = Math.min(most, tiles.lines.length)
        const seen = tiles.lines.slice(0, shown)
        const width = Math.max(0, ...tiles.lines.map((line) => lineWidth(line, tiles.widths)))
        const drawn = seen.flat().reduce((sum, item) => sum + (tiles.widths[item]! - 2) * (tiles.height - 2), 0)
        const ragged = seen.reduce((sum, line) => sum + (width - lineWidth(line, tiles.widths)) * tiles.height, 0)
        const under = width * (rows - shown * tiles.height)
        const beside =
          (place === "left" ? Math.max(0, figure + 1 + count - width) : columns - width) * shown * tiles.height
        const empty = place === "below" ? beside : place === "left" ? under + beside : under
        return {
          place,
          tiles: { ...tiles, shown, width },
          all: seen.length === tiles.lines.length,
          // Words fill no tile however large it is: the first that shows as many items is the best.
          worth: SEEN * seen.flat().length + (words ? 0 : 1.5 * drawn - ragged - empty),
        }
      }),
    ),
  )
  const best = tried.reduce((a, b) => (a.all !== b.all ? (a.all ? a : b) : b.worth > a.worth ? b : a))
  const { place, tiles } = best
  const left = tiles.width > 0 ? tiles.width + 1 : 0
  const bar = { rows: room.height, tiles, line: room.width }
  if (place === "right")
    return {
      ...bar,
      count: { left, top: 1, flat: true },
      comment: { left, top: 1 + COUNT_LINE, width: room.width - left, height: under - COUNT_LINE - 1, indent: 0 },
    }
  const drawn = tiles.shown * tiles.height
  if (place === "left") {
    const beside = Math.max(tiles.width, 1 + figure + 1 + count) + 1
    return {
      ...bar,
      // A column in, as the frames over it are drawn: its figures would look cut at the edge.
      count: { left: 1, top: 2 + drawn, flat: true },
      comment: { left: beside, top: 1, width: room.width - beside, height: under - 1, indent: 0 },
    }
  }
  if (place === "below")
    return {
      ...bar,
      count: { left, top: 1, flat: false },
      comment: { left: 0, top: 1 + drawn, width: room.width, height: under - drawn - 1, indent: 0 },
    }
  const width = room.width - left - count
  const named = Math.max(0, ...items.map((item) => stringWidth(item.name)))
  const line = Math.min(room.width - least - 1, Math.max(left + count, named + SENT) - 1)
  return {
    ...bar,
    line,
    count: { left, top: 1, flat: false },
    comment: { left: room.width - width, top: 0, width, height: under, indent: line + 1 - (room.width - width) },
  }
}

const lineWidth = (line: readonly number[], widths: readonly number[]) =>
  line.reduce((sum, item) => sum + widths[item]! + 1, -1)

/** The columns of an item's tile `height` rows high, its frame included. */
const tileWidth = (item: PacerReviewItem, height: number, cell: Size) =>
  Math.round(((height - 2) * cell.height * shapeOf(item)) / cell.width) + 2

/**
 * The items' tiles `height` rows high in lines of at most `columns`, each as wide as its shape asks; without `cell`, all
 * of the smallest one's width.
 */
const linesOf = (items: readonly PacerReviewItem[], height: number, columns: number, cell?: Size) =>
  tilesIn(
    items.map((item) => (cell ? Math.max(TILE.width, Math.min(columns, tileWidth(item, height, cell))) : TILE.width)),
    height,
    columns,
  )

/**
 * The tiles for words alone, a sign over an item's name, the best first: the narrowest that has every name in three
 * rows, or where more of them are to be in view in five or eight; `most` columns wide where a name is longer.
 */
function wordsTiles(items: readonly PacerReviewItem[], most: number): readonly Size[] {
  const rowsAt = (width: number) => Math.max(0, ...items.map((item) => wrap(item.name, width - 2).length))
  const widths = Array.from({ length: most - TILE.width + 1 }, (_, more) => TILE.width + more)
  return [3, 5, 8].map((rows) => {
    const width = widths.find((width) => rowsAt(width) <= rows) ?? most
    return { width, height: Math.max(TILE.height, 3 + rowsAt(width)) }
  })
}

function tilesIn(widths: readonly number[], height: number, columns: number) {
  // In as few lines as they need, and those as even as they get: no single one on a line of its own beside a hole.
  const even = (lines: readonly (readonly number[])[]): readonly (readonly number[])[] => {
    const widest = Math.max(0, ...lines.map((line) => lineWidth(line, widths)))
    const narrower = inLines(widths, widest - 1)
    // A tile alone on its line can't get narrower.
    const stuck = narrower.some((line) => lineWidth(line, widths) >= widest)
    return lines.length < 2 || narrower.length > lines.length || stuck ? lines : even(narrower)
  }
  return { height, widths, lines: even(inLines(widths, columns)) }
}

/** Tiles of `widths` in order, each line filled up to `columns` before the next. */
const inLines = (widths: readonly number[], columns: number) =>
  widths.reduce<number[][]>((lines, width, item) => {
    const last = lines.at(-1)
    if (last && lineWidth(last, widths) + 1 + width <= columns) last.push(item)
    else lines.push([item])
    return lines
  }, [])

/** The strip's lines in view, by their first: the one of the item on show among them, others before it and after. */
export function linesFrom(tiles: Bar["tiles"], index: number) {
  const on = tiles.lines.findIndex((line) => line.includes(index))
  return Math.max(0, Math.min(tiles.lines.length - tiles.shown, on - Math.floor((tiles.shown - 1) / 2)))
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
