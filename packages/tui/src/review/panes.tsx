import type { PacerReviewFile, PacerReviewItem } from "@opencode/client"
import {
  TextAttributes,
  type BoxRenderable,
  type Clock,
  type MouseEvent,
  type RGBA,
  type ScrollBoxRenderable,
  type TextareaRenderable,
} from "@opentui/core"
import { createEffect, createMemo, For, Index, Show } from "solid-js"
import { useTheme } from "../context/theme"
import { useImageTerminal } from "../image/terminal"
import { stringWidth } from "../util/string-width"
import { markBox, placeLabels, wholeLabel } from "./labels"
import { cellOf, shapePoints, toRoom, viewOf, type Point, type Rgb, type Shape, type Stroke, type View } from "./marks"
import { MarkdownLine } from "./markdown-line"
import { firstWords } from "./notes"
import { MarkedPicture } from "./picture"
import {
  decisionView,
  textColumns,
  textLines,
  wordsLines,
  titleWords,
  wordsLonger,
  wordsSize,
  wordsWhole,
  type DecisionRow,
  type Words,
} from "./words"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version): the panel's panes. A picture
// with its marks drawn into it and their numbered labels over it; a text by its numbered lines, its notes' lines
// barred and tinted with their labels at the right; a decision's question and options. Each says what the mouse did
// in its own terms (a cell of the picture's room, a line of the text); the screen decides what that means.

/** A note as a pane draws it. */
export type PaneMark = {
  readonly id: string
  readonly number: number
  readonly text: string
  /** Another author's, by name; drawn in its own colour. */
  readonly by?: string
  /** Selected: drawn lit. */
  readonly lit: boolean
}

export type MouseKind = "down" | "drag" | "up" | "right" | "wheel-up" | "wheel-down" | "move" | "out"

const rgb = (color: RGBA): Rgb => {
  const [r, g, b] = color.toInts()
  return [r, g, b]
}

function useColours() {
  const theme = useTheme().surface("dialog")
  return {
    theme,
    mark: (mark: { by?: string; lit: boolean }) =>
      mark.lit ? theme.text.base : mark.by ? theme.text.muted : theme.text.formfield.selected,
  }
}

export function PicturePane(props: {
  readonly file: PacerReviewFile
  readonly bytes: Uint8Array | "failed" | undefined
  readonly columns: number
  readonly rows: number
  readonly zoom: number
  readonly place: { readonly x: number; readonly y: number }
  readonly clock: Clock
  readonly marks: readonly (PaneMark & { readonly shape: Shape })[]
  /** What is being drawn: a box, or an outline's points (its first lit once a click there closes it). */
  readonly draft?: {
    readonly shape?: Shape
    readonly points?: readonly Point[]
    readonly closing?: boolean
    /** N's grid: the box cut in thirds, each numbered. */
    readonly grid?: boolean
  }
  readonly labels: boolean
  readonly words?: Words
  /** Lines of them at most. */
  readonly most: number
  readonly opened: Opened
  /** Rows of the words over both of two pictures side by side: each starts under the longer ones. */
  readonly clear: number
  readonly editing?: string
  readonly hovered?: string
  readonly menu?: { readonly id: string; readonly at: Point }
  readonly onTextarea: (textarea: TextareaRenderable) => void
  readonly onMouse: (kind: MouseKind, cell: Point, view: View) => void
  readonly onLabel: (id: string, kind: "click" | "right" | "over" | "out") => void
  readonly onMenu: () => void
  readonly onView: (view: View) => void
  readonly onSend?: (size: { width: number; height: number }) => void
}) {
  const colours = useColours()
  const theme = colours.theme
  const terminal = useImageTerminal()
  let root: BoxRenderable | undefined
  const picture = () => ({ width: props.file.width ?? 1, height: props.file.height ?? 1 })
  const covered = () => props.words && wordsSize(props.words, props.columns, props.most)
  const view = createMemo(() => {
    const cell = terminal.cell()
    return viewOf(
      picture(),
      { width: props.columns * cell.width, height: props.rows * cell.height },
      props.zoom,
      props.place,
      props.clear * cell.height,
    )
  })
  createEffect(() => props.onView(view()))

  // Equal strokes are the same drawing: a pane whose marks didn't change doesn't go to the terminal again.
  const strokes = createMemo(
    (): Stroke[] => {
      const current = view()
      const drawn = props.marks.map((mark) => ({
        points: shapePoints(current, mark.shape),
        closed: true,
        color: rgb(colours.mark(mark)),
      }))
      const draft = props.draft
      if (!draft) return drawn
      const white = rgb(theme.text.base)
      if (draft.shape && draft.grid) {
        const box = draft.shape
        const thirds = [1, 2].flatMap((part) => {
          const x = box.x + (box.w * part) / 3
          const y = box.y + (box.h * part) / 3
          return [
            { points: [toRoom(current, x, box.y), toRoom(current, x, box.y + box.h)], closed: false, color: white },
            { points: [toRoom(current, box.x, y), toRoom(current, box.x + box.w, y)], closed: false, color: white },
          ]
        })
        return [...drawn, { points: shapePoints(current, box), closed: true, color: white }, ...thirds]
      }
      if (draft.shape) return [...drawn, { points: shapePoints(current, draft.shape), closed: true, color: white }]
      if (!draft.points) return drawn
      return [
        ...drawn,
        {
          points: draft.points.map(([x, y]) => toRoom(current, x, y)),
          closed: false,
          color: white,
          dots: draft.closing ? "first" : "points",
        },
      ]
    },
    undefined,
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  )

  const local = (event: MouseEvent): Point => [event.x - (root?.screenX ?? 0), event.y - (root?.screenY ?? 0)]
  const mouse = (kind: MouseKind) => (event: MouseEvent) => props.onMouse(kind, local(event), view())

  // Each label placed near its mark (above, else below, else beside), avoiding neighbours, its own mark, and the words
  // over the pane; places depend only on the marks, the picture and the pane, never on selection or hover.
  const labels = createMemo(() => {
    if (!props.labels || props.columns <= 0 || props.rows <= 0) return []
    const cell = terminal.cell()
    const current = view()
    const maxWidth = Math.min(32, props.columns < 4 ? props.columns : Math.max(3, props.columns - 1))
    const byId = new Map<
      string,
      {
        readonly mark: PaneMark & { readonly shape: Shape }
        readonly words: string
        readonly badge: string
        readonly fullText: string
        readonly fullWidth: number
      }
    >()
    const inputs = props.marks.map((mark) => {
      const box = markBox(current, cell, mark.shape)
      const anchorPoint = mark.shape.points
        ? mark.shape.points.reduce((best, point) => (point[1] < best[1] ? point : best))
        : ([mark.shape.x, mark.shape.y] as const)
      const [anchor] = cellOf(current, cell, anchorPoint)
      const words = `${mark.number}${mark.by ? ` ${mark.by}` : ""}${mark.text.trim() ? ` · ${mark.text}` : ""}`
      const badge = ` ${mark.number} `
      const fullText = ` ${firstWords(words, maxWidth - 2)} `
      const fullWidth = Math.max(1, Math.min(props.columns, stringWidth(fullText)))
      const minWidth = Math.min(fullWidth, stringWidth(badge))
      byId.set(mark.id, { mark, words, badge, fullText, fullWidth })
      return { id: mark.id, box, anchor, width: fullWidth, minWidth }
    })
    const under = covered()
    const obstacle = under ? { left: 0, top: 0, width: under.width, height: under.height } : undefined
    return placeLabels(inputs, { columns: props.columns, rows: props.rows }, obstacle).map((placed) => {
      const info = byId.get(placed.id)!
      const text =
        placed.width >= info.fullWidth
          ? info.fullText
          : placed.width <= info.badge.length
            ? info.badge.slice(0, placed.width)
            : ` ${firstWords(info.words, placed.width - 2)} `
      return { mark: info.mark, placed, text, fullText: info.fullText, fullWidth: info.fullWidth }
    })
  })

  // N's grid: each third's digit at its middle.
  const digits = createMemo(() => {
    const draft = props.draft
    if (!draft?.grid || !draft.shape) return []
    const box = draft.shape
    const cell = terminal.cell()
    return Array.from({ length: 9 }, (_, at) => {
      const [column, row] = cellOf(view(), cell, [
        box.x + (box.w * ((at % 3) + 0.5)) / 3,
        box.y + (box.h * (Math.floor(at / 3) + 0.5)) / 3,
      ])
      return { digit: String(at + 1), left: Math.max(0, Math.min(props.columns - 3, column - 1)), top: row }
    }).filter((one) => one.top >= 0 && one.top < props.rows)
  })

  // A note's words open in a box under its mark, inside the pane.
  const box = createMemo(() => {
    const id = props.editing
    const mark = props.marks.find((one) => one.id === id)
    if (!mark) return
    const cell = terminal.cell()
    const [column, row] = cellOf(view(), cell, [mark.shape.x, mark.shape.y + mark.shape.h])
    const width = Math.min(40, props.columns)
    const height = 5
    return {
      mark,
      width,
      height,
      left: Math.max(0, Math.min(props.columns - width, column)),
      top: Math.max(0, Math.min(props.rows - height, row + 1)),
    }
  })

  return (
    <box
      ref={(value: BoxRenderable) => (root = value)}
      width={props.columns}
      height={props.rows}
      flexShrink={0}
      onMouseDown={(event: MouseEvent) => mouse(event.button === 2 ? "right" : "down")(event)}
      onMouseDrag={mouse("drag")}
      onMouseUp={(event: MouseEvent) => {
        if (event.button === 0) mouse("up")(event)
      }}
      onMouseMove={mouse("move")}
      onMouseOut={mouse("out")}
      onMouseScroll={(event: MouseEvent) => mouse(event.scroll?.direction === "up" ? "wheel-up" : "wheel-down")(event)}
    >
      <Show
        when={props.bytes instanceof Uint8Array && props.file.width && props.file.height}
        fallback={
          <box flexGrow={1} alignItems="center" justifyContent="center">
            <text fg={props.bytes === "failed" ? theme.text.feedback.error.base : theme.text.muted}>
              {props.bytes === "failed" ? "No preview" : "Loading…"}
            </text>
          </box>
        }
      >
        <MarkedPicture
          bytes={props.bytes as Uint8Array}
          picture={picture()}
          columns={props.columns}
          rows={props.rows}
          view={view()}
          strokes={strokes()}
          clock={props.clock}
          onSend={props.onSend}
        />
      </Show>
      <For each={labels()}>
        {(label) => {
          const hovered = () => props.hovered === label.mark.id
          const active = () => label.mark.lit || hovered()
          const place = () => (active() ? wholeLabel(label.placed, label.fullWidth, props.columns) : label.placed)
          return (
            <box
              position="absolute"
              left={place().left}
              top={place().top}
              height={1}
              zIndex={hovered() ? 4 : label.mark.lit ? 3 : 2}
              backgroundColor={colours.mark(label.mark)}
              onMouseDown={(event: MouseEvent) => {
                event.stopPropagation()
                props.onLabel(label.mark.id, event.button === 2 ? "right" : "click")
              }}
              onMouseOver={() => props.onLabel(label.mark.id, "over")}
              onMouseOut={() => props.onLabel(label.mark.id, "out")}
            >
              <text fg={theme.background.base} wrapMode="none" selectable={false}>
                {active() ? label.fullText : label.text}
              </text>
            </box>
          )
        }}
      </For>
      <For each={digits()}>
        {(one) => (
          <box position="absolute" left={one.left} top={one.top} height={1} zIndex={2}>
            <text fg={theme.background.base} bg={theme.text.base} wrapMode="none" selectable={false}>
              {` ${one.digit} `}
            </text>
          </box>
        )}
      </For>
      <Show when={props.words}>
        {(words) => (
          <WordsOver words={words()} width={props.columns} most={props.most} rows={props.rows} opened={props.opened} />
        )}
      </Show>
      <Show when={box()}>
        {(open) => (
          <box
            position="absolute"
            left={open().left}
            top={open().top}
            width={open().width}
            height={open().height}
            zIndex={6}
            border
            borderColor={theme.text.formfield.focused}
            backgroundColor={theme.background.base}
            title={` Note ${open().mark.number} `}
            onMouseDown={(event: MouseEvent) => event.stopPropagation()}
          >
            <textarea
              ref={props.onTextarea}
              height={open().height - 2}
              wrapMode="word"
              textColor={theme.text.formfield.base}
              focusedTextColor={theme.text.formfield.base}
              cursorColor={theme.text.base}
            />
          </box>
        )}
      </Show>
      <Show when={props.menu}>
        {(menu) => (
          <box
            position="absolute"
            left={Math.max(0, Math.min(props.columns - 14, menu().at[0]))}
            top={Math.max(0, Math.min(props.rows - 1, menu().at[1]))}
            height={1}
            zIndex={7}
            backgroundColor={theme.background.raised.high}
            onMouseDown={(event: MouseEvent) => {
              event.stopPropagation()
              props.onMenu()
            }}
          >
            <text fg={theme.text.base} wrapMode="none" selectable={false}>
              {" Delete  "}
              <span style={{ fg: theme.text.muted }}>Del </span>
            </text>
          </box>
        )}
      </Show>
    </box>
  )
}

/** The words longer than their few lines, opened or not: W and a click on them open them all and close them again. */
export type Opened = {
  readonly open: boolean
  /** How many lines down the opened words are, where they are longer than the pane. */
  readonly from: number
  readonly toggle: () => void
  readonly scroll: (lines: number) => void
}

/** What the pointer does on words that can be opened, and nothing of it on what lies under them. */
export const onWords = (opened: Opened) => ({
  onMouseDown: (event: MouseEvent) => event.stopPropagation(),
  onMouseUp: (event: MouseEvent) => {
    event.stopPropagation()
    if (event.button === 0) opened.toggle()
  },
  onMouseScroll: (event: MouseEvent) => {
    if (!opened.open) return
    event.stopPropagation()
    opened.scroll(event.scroll?.direction === "up" ? -1 : 1)
  },
})

/**
 * A pane's name and the agent's words on it, over its top left on the panel's own background: their first lines, or all
 * of them once opened, over as much of the pane as they need. Nothing under them moves.
 */
export function WordsOver(props: {
  readonly words: Words
  readonly width: number
  readonly most: number
  readonly rows: number
  readonly opened: Opened
}) {
  const theme = useTheme().surface("dialog")
  const longer = createMemo(() => wordsLonger(props.words, props.width, props.most))
  const lines = () =>
    longer() && props.opened.open
      ? wordsWhole(props.words, props.width, props.rows - 1, props.opened.from).lines
      : wordsLines(props.words, props.width, props.most)
  return (
    <box
      position="absolute"
      left={0}
      top={0}
      width={longer() && props.opened.open ? props.width : undefined}
      zIndex={5}
      backgroundColor={theme.background.base}
      paddingRight={1}
      {...(longer() ? onWords(props.opened) : {})}
    >
      <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" selectable={false}>
        {titleWords(props.words, props.width)}
        <Show when={props.words.key}>
          {(key) => <span style={{ fg: theme.text.base, bg: theme.background.raised.high }}>{` ${key()} `}</span>}
        </Show>
      </text>
      <Index each={lines()}>
        {(line) => (
          <text fg={theme.text.base} wrapMode="none" selectable={false}>
            <MarkdownLine line={line()} />
          </text>
        )}
      </Index>
    </box>
  )
}

export type LineMark = PaneMark & { readonly line: number; readonly to: number }

export function TextPane(props: {
  readonly text: string | undefined
  readonly failed: boolean
  readonly columns: number
  readonly rows: number
  readonly marks: readonly LineMark[]
  readonly draft?: { readonly from: number; readonly to: number }
  readonly labels: boolean
  readonly words?: Words
  /** Lines of them at most. */
  readonly most: number
  readonly opened: Opened
  readonly editing?: string
  readonly onTextarea: (textarea: TextareaRenderable) => void
  /** A line pressed, dragged over, released or right-clicked (1-based); `moved` once the pointer moved since its press. */
  readonly onLine: (kind: "down" | "over" | "up" | "right", line: number, moved: boolean) => void
  readonly onLabel: (id: string, kind: "click" | "right" | "over" | "out") => void
  readonly onScroll: (scroll: ScrollBoxRenderable) => void
}) {
  const colours = useColours()
  const theme = colours.theme
  const lines = createMemo(() => textLines(props.text ?? ""))
  const gutter = () => textColumns(props.columns, lines().length).gutter
  const labelWidth = () => textColumns(props.columns, lines().length).labels
  let moved = false
  // The pressed line takes the pointer while it is down (OpenTUI's capture): the line under it is found by its row.
  const rows: BoxRenderable[] = []
  const lineAt = (y: number) => {
    const at = rows.findIndex((row) => row && !row.isDestroyed && y >= row.screenY && y < row.screenY + row.height)
    return at === -1 ? undefined : at
  }
  const markOf = (line: number) =>
    props.marks.find((mark) => line >= mark.line && line <= mark.to && mark.lit) ??
    props.marks.find((mark) => line >= mark.line && line <= mark.to)
  const inDraft = (line: number) =>
    props.draft !== undefined &&
    line >= Math.min(props.draft.from, props.draft.to) &&
    line <= Math.max(props.draft.from, props.draft.to)
  const style = (line: string) =>
    /^#{1,6}\s/.test(line)
      ? { fg: theme.markdown.heading, attributes: TextAttributes.BOLD }
      : { fg: theme.markdown.text, attributes: undefined }

  return (
    <box width={props.columns} height={props.rows} flexShrink={0}>
      <Show
        when={props.text !== undefined}
        fallback={
          <text fg={props.failed ? theme.text.feedback.error.base : theme.text.muted}>
            {props.failed ? "No preview" : "Loading…"}
          </text>
        }
      >
        <Show when={props.words}>
          {(words) => (
            <box flexShrink={0} paddingBottom={1}>
              <WordsOver
                words={words()}
                width={props.columns}
                most={props.most}
                rows={props.rows}
                opened={props.opened}
              />
              <box height={wordsSize(words(), props.columns, props.most).height} />
            </box>
          )}
        </Show>
        <scrollbox ref={props.onScroll} flexGrow={1} scrollbarOptions={{ visible: false }}>
          <For each={lines()}>
            {(text, at) => {
              const line = () => at() + 1
              const mark = () => markOf(line())
              const starting = () => props.labels && props.marks.filter((one) => one.line === line())
              const editing = () => props.marks.find((one) => one.id === props.editing && one.to === line())
              return (
                <box>
                  <box
                    ref={(row: BoxRenderable) => (rows[line()] = row)}
                    flexDirection="row"
                    backgroundColor={inDraft(line()) || mark() ? theme.background.raised.high : undefined}
                    onMouseDown={(event: MouseEvent) => {
                      moved = false
                      props.onLine(event.button === 2 ? "right" : "down", line(), false)
                    }}
                    onMouseDrag={(event: MouseEvent) => {
                      moved = true
                      props.onLine("over", lineAt(event.y) ?? line(), true)
                    }}
                    onMouseUp={(event: MouseEvent) => {
                      if (event.button === 0) props.onLine("up", lineAt(event.y) ?? line(), moved)
                    }}
                  >
                    <text fg={theme.text.muted} width={gutter()} flexShrink={0} wrapMode="none" selectable={false}>
                      {String(line()).padStart(gutter() - 1)}
                    </text>
                    <text
                      width={1}
                      flexShrink={0}
                      wrapMode="none"
                      selectable={false}
                      bg={inDraft(line()) ? theme.text.base : mark() ? colours.mark(mark()!) : undefined}
                    >
                      {" "}
                    </text>
                    <text width={1} flexShrink={0} wrapMode="none" selectable={false}>
                      {" "}
                    </text>
                    <text
                      flexGrow={1}
                      wrapMode="word"
                      selectable={false}
                      fg={style(text).fg}
                      attributes={style(text).attributes}
                    >
                      {text || " "}
                    </text>
                    <Show when={labelWidth() > 0}>
                      <box width={labelWidth()} flexShrink={0} paddingLeft={2}>
                        <For each={starting() || []}>
                          {(one) => (
                            <box
                              height={1}
                              backgroundColor={colours.mark(one)}
                              onMouseDown={(event: MouseEvent) => {
                                event.stopPropagation()
                                props.onLabel(one.id, event.button === 2 ? "right" : "click")
                              }}
                              onMouseOver={() => props.onLabel(one.id, "over")}
                              onMouseOut={() => props.onLabel(one.id, "out")}
                            >
                              <text fg={theme.background.base} wrapMode="none" selectable={false}>
                                {` ${firstWords(`${one.number}${one.by ? ` ${one.by}` : ""}${one.text.trim() ? ` · ${one.text}` : ""}`, labelWidth() - 4)} `}
                              </text>
                            </box>
                          )}
                        </For>
                      </box>
                    </Show>
                  </box>
                  <Show when={editing()}>
                    {(open) => (
                      <box
                        marginLeft={gutter() + 2}
                        width={Math.min(48, props.columns - gutter() - 2)}
                        height={5}
                        border
                        borderColor={theme.text.formfield.focused}
                        title={` Note ${open().number} `}
                      >
                        <textarea
                          ref={props.onTextarea}
                          height={3}
                          wrapMode="word"
                          textColor={theme.text.formfield.base}
                          focusedTextColor={theme.text.formfield.base}
                          cursorColor={theme.text.base}
                        />
                      </box>
                    )}
                  </Show>
                </box>
              )
            }}
          </For>
        </scrollbox>
      </Show>
    </box>
  )
}

export function DecisionPane(props: {
  readonly item: PacerReviewItem
  readonly columns: number
  readonly rows: number
  /** Its words where they are longer than the pane: how far down they are, and a click on them shows the next ones. */
  readonly opened: Opened
  readonly chosen: number | undefined
  /** An option clicked: the option taken, as its number key takes it. */
  readonly onChoose: (option: number) => void
}) {
  const theme = useTheme().surface("dialog")
  const view = createMemo(() =>
    decisionView(props.item, {
      width: props.columns,
      rows: props.rows,
      from: props.opened.from,
      chosen: props.chosen,
    }),
  )
  const colour = (row: DecisionRow) =>
    row.kind === "words" || row.kind === "more"
      ? theme.text.muted
      : row.kind === "option" && row.option === props.chosen
        ? theme.text.feedback.success.base
        : theme.text.base
  return (
    <box
      width={props.columns}
      height={props.rows}
      flexShrink={0}
      paddingLeft={1}
      onMouseScroll={(event: MouseEvent) => props.opened.scroll(event.scroll?.direction === "up" ? -1 : 1)}
    >
      <Index each={view().rows}>
        {(row) => (
          <text
            fg={colour(row())}
            attributes={row().kind === "question" ? TextAttributes.BOLD : undefined}
            wrapMode="none"
            selectable={false}
            onMouseUp={() => {
              const { kind, option } = row()
              if (option !== undefined) return props.onChoose(option)
              if (view().last > 0 && (kind === "words" || kind === "more")) props.opened.toggle()
            }}
          >
            <MarkdownLine line={row().text ? row() : { text: " " }} />
          </text>
        )}
      </Index>
    </box>
  )
}
