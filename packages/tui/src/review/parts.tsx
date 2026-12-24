import type { PacerReviewAnswer, PacerReviewItem } from "@opencode/client"
import { TextAttributes, type Clock, type RGBA, type TextareaRenderable } from "@opentui/core"
import { createMemo, For, Index, Match, Show, Switch } from "solid-js"
import { useTheme } from "../context/theme"
import { useImageTerminal } from "../image/terminal"
import { linesFrom, type Bar } from "./layout"
import { viewOf, type Size } from "./marks"
import { MarkedPicture } from "./picture"
import { wrap } from "./words"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, second version, "Same layout as the dashboard"):
// the review screen's header, the bar under the panel (the large count, the strip of items, the comment box) and the
// line of keys, each part as the dashboard's.

/** A header button: its words, the answer it gives (a decision's option with it), and whether it is the one given. */
export type Button = { word: string; verdict: PacerReviewAnswer; choice?: number; lit: boolean }

/** Text cut to `width` columns with "…". */
export function cut(text: string, width: number) {
  if (width <= 0) return ""
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`
}

export function Header(props: {
  readonly width: number
  readonly counter: string
  readonly title: string
  /** A step's task. */
  readonly parent?: string
  readonly project: string
  readonly goal?: string
  /** Who passed or denied the item before the person, in words. */
  readonly judged?: string
  readonly buttons: readonly Button[]
  readonly colourOf: (verdict: PacerReviewAnswer) => RGBA
  readonly onAnswer: (verdict: PacerReviewAnswer, choice?: number) => void
  readonly onClose: () => void
}) {
  const theme = useTheme().surface("dialog")
  const buttonsWidth = () => props.buttons.reduce((sum, button) => sum + button.word.length + 3, 0) + 3
  // What fits left of the buttons, dropped in order: who answered before, the project, then the goal, a step's task and
  // the title cut.
  const left = createMemo(() => {
    const room = props.width - buttonsWidth() - 1
    const parts = {
      counter: props.counter,
      title: props.title,
      parent: props.parent,
      project: props.project as string | undefined,
      goal: props.goal,
      judged: props.judged,
    }
    const width = () =>
      parts.counter.length +
      2 +
      parts.title.length +
      2 +
      (parts.parent ? parts.parent.length + 5 : 0) +
      (parts.project ? parts.project.length + 4 : 0) +
      (parts.goal ? parts.goal.length + 6 : 0) +
      (parts.judged ? parts.judged.length + 2 : 0)
    if (width() > room) parts.judged = undefined
    if (width() > room && parts.goal) parts.goal = cut(parts.goal, Math.max(8, parts.goal.length - (width() - room)))
    if (width() > room) parts.project = undefined
    if (width() > room && parts.goal) parts.goal = undefined
    if (width() > room && parts.parent)
      parts.parent = cut(parts.parent, Math.max(8, parts.parent.length - (width() - room)))
    if (width() > room) parts.parent = undefined
    if (width() > room) parts.title = cut(parts.title, Math.max(8, parts.title.length - (width() - room)))
    return parts
  })
  return (
    <box flexDirection="row" height={1} flexShrink={0}>
      <text wrapMode="none" flexGrow={1} selectable={false}>
        <span style={{ fg: theme.text.muted }}>{left().counter}</span>
        {"  "}
        <span style={{ fg: theme.text.base, attributes: TextAttributes.BOLD }}>{left().title}</span>
        <Show when={left().parent}>
          <span style={{ fg: theme.text.muted }}>{`  in ${left().parent}`}</span>
        </Show>
        <Show when={left().project}>
          <span style={{ fg: theme.text.muted }}>{`  ● ${left().project}`}</span>
        </Show>
        <Show when={left().goal}>
          {"  "}
          <span style={{ fg: theme.text.base, bg: theme.background.raised.high }}>{` ◌ ${left().goal} `}</span>
        </Show>
        <Show when={left().judged}>
          <span style={{ fg: theme.text.muted }}>{`  ${left().judged}`}</span>
        </Show>
      </text>
      <For each={props.buttons}>
        {(button) => (
          <text
            wrapMode="none"
            flexShrink={0}
            marginLeft={1}
            selectable={false}
            fg={button.lit ? theme.background.base : props.colourOf(button.verdict)}
            bg={button.lit ? props.colourOf(button.verdict) : theme.background.raised.high}
            attributes={button.lit ? TextAttributes.BOLD : undefined}
            onMouseUp={() => props.onAnswer(button.verdict, button.choice)}
          >
            {` ${button.word} `}
          </text>
        )}
      </For>
      <text
        wrapMode="none"
        flexShrink={0}
        marginLeft={1}
        selectable={false}
        fg={theme.text.muted}
        bg={theme.background.raised.high}
        onMouseUp={() => props.onClose()}
      >
        {" ✕ "}
      </text>
    </box>
  )
}

// Figures three rows tall, as the dashboard's large count.
// prettier-ignore
const FIGURES: Record<string, readonly [string, string, string]> = {
  "0": ["█▀█", "█ █", "▀▀▀"], "1": ["▀█ ", " █ ", "▀▀▀"], "2": ["▀▀█", "█▀▀", "▀▀▀"], "3": ["▀▀█", " ▀█", "▀▀▀"],
  "4": ["█ █", "▀▀█", "  ▀"], "5": ["█▀▀", "▀▀█", "▀▀▀"], "6": ["█▀▀", "█▀█", "▀▀▀"], "7": ["▀▀█", "  █", "  ▀"],
  "8": ["█▀█", "█▀█", "▀▀▀"], "9": ["█▀█", "▀▀█", "▀▀▀"], "/": ["  ╱", " ╱ ", "╱  "],
}

/** `text` (digits and "/") in figures three rows tall, a column between them. */
export function figures(text: string) {
  return [0, 1, 2].map((row) =>
    [...text].map((char) => FIGURES[char]?.[row] ?? "   ").join(" "),
  )
}

// The item on show by the board's number, as the strip and the comment box name it, with its place among the round's
// items beside: "item 5 · 2 of 4" (the owner, reviewing the live test: one numbering everywhere).
// `answered` is left out for a closed round, which has nothing to answer.
const countLines = (n: number, at: number, of: number, answered: number | undefined) => [
  `item ${n} · ${at} of ${of}`,
  answered === undefined ? "closed" : `${answered} answered · ${of - answered} to go`,
]

export function Count(props: {
  readonly n: number
  readonly at: number
  readonly of: number
  readonly answered: number | undefined
  readonly place: Bar["count"]
}) {
  const theme = useTheme().surface("dialog")
  const rows = () => figures(String(props.n))
  return (
    <box
      position="absolute"
      left={props.place.left}
      top={props.place.top}
      flexDirection={props.place.flat ? "row" : "column"}
      gap={props.place.flat ? 2 : 0}
    >
      <box flexShrink={0}>
        <Index each={rows()}>
          {(row) => (
            <text fg={theme.text.base} wrapMode="none" selectable={false}>
              {row()}
            </text>
          )}
        </Index>
      </box>
      <box flexShrink={0}>
        <Index each={countLines(props.n, props.at, props.of, props.answered)}>
          {(line) => (
            <text fg={theme.text.muted} wrapMode="none">
              {line()}
            </text>
          )}
        </Index>
      </box>
    </box>
  )
}

/** An item as the strip shows it: its number, its answer, its notes, and a picture's small copy. */
export type Tile = {
  readonly at: number
  readonly item: PacerReviewItem
  readonly verdict: PacerReviewAnswer | null | undefined
  readonly notes: number
  readonly thumb: Uint8Array | "failed" | undefined
}

const NONE: readonly never[] = []

/** A review just ended: its title, and the state it stays in when its end didn't move it. */
export type Ended = { readonly verdict: "pass" | "deny"; readonly title: string; readonly stays?: string }

/** What is said of it, its title cut to what the way back leaves; without it where there is hardly room for either. */
export function endedWords(ended: Ended, width: number) {
  const word = ended.verdict === "pass" ? "Passed" : "Denied"
  const rest = `.${ended.stays ? ` Stays ${ended.stays}.` : ""} Ctrl+Z takes it back.`
  const room = width - word.length - 2 - rest.length
  return room >= Math.min(8, ended.title.length)
    ? `${word}: ${cut(ended.title, room)}${rest}`
    : cut(`${word}. Ctrl+Z undoes it.`, width)
}

/** What is said of an outline an answer or a move dropped. */
export const droppedWords = (width: number) => {
  const words = "Outline dropped. Ctrl+Z brings it back."
  return words.length <= width ? words : cut("Dropped. Ctrl+Z undoes it.", width)
}

/** The line over the small pictures: the item's name and who sent it; in its place a refusal, or what was dropped or
 *  ended. At its end how many small pictures there are before and after those in view. */
export function StripLine(props: {
  readonly width: number
  /** The bar's columns, which a refusal too long for the line takes: over the comment's title, until the next move. */
  readonly whole: number
  readonly name: string
  readonly about: string
  readonly refusal?: string
  readonly dropped: boolean
  readonly ended?: Ended
  readonly before: number
  readonly after: number
  readonly colourOf: (verdict: PacerReviewAnswer | null | undefined) => RGBA
}) {
  const theme = useTheme().surface("dialog")
  const more = () => [props.before ? `‹ ${props.before}` : "", props.after ? `${props.after} ›` : ""].filter(Boolean).join("  ")
  const over = () => (props.refusal?.length ?? 0) > props.width
  const width = () => (over() ? props.whole : props.width)
  const room = () => width() - (more() ? more().length + 2 : 0)
  return (
    <box
      flexDirection="row"
      width={width()}
      height={1}
      flexShrink={0}
      zIndex={1}
      backgroundColor={over() ? theme.background.base : undefined}
    >
      <Switch
        fallback={
          <text wrapMode="none" height={1} flexGrow={1}>
            <span style={{ fg: theme.text.base, attributes: TextAttributes.BOLD }}>{cut(props.name, room())}</span>
            <span style={{ fg: theme.text.muted }}>{`  ${cut(props.about, room() - props.name.length - 2)}`}</span>
          </text>
        }
      >
        <Match when={props.refusal}>
          {(refusal) => (
            <text fg={theme.text.feedback.error.base} wrapMode="none" height={1} flexGrow={1}>
              {cut(refusal(), room())}
            </text>
          )}
        </Match>
        <Match when={props.dropped}>
          <text fg={theme.text.feedback.info.base} wrapMode="none" height={1} flexGrow={1}>
            {droppedWords(room() - 1)}
          </text>
        </Match>
        <Match when={props.ended}>
          {(ended) => (
            <text fg={props.colourOf(ended().verdict)} wrapMode="none" height={1} flexGrow={1}>
              {endedWords(ended(), room() - 1)}
            </text>
          )}
        </Match>
      </Switch>
      <text fg={theme.text.muted} wrapMode="none" height={1} flexShrink={0} selectable={false}>
        {more()}
      </text>
    </box>
  )
}

/** The round's items as small pictures, in the lines the layout gives them, from the left edge on. */
export function Strip(props: {
  readonly bar: Bar
  readonly index: number
  readonly tiles: readonly Tile[]
  readonly clock: Clock
  readonly colourOf: (verdict: PacerReviewAnswer | null | undefined) => RGBA
  readonly sign: (verdict: PacerReviewAnswer | null | undefined) => string
  readonly onItem: (at: number) => void
}) {
  const theme = useTheme().surface("dialog")
  const inner = (at: number) => ({ columns: props.bar.tiles.widths[at]! - 2, rows: props.bar.tiles.height - 2 })
  const lines = createMemo(() => {
    const from = linesFrom(props.bar.tiles, props.index)
    return props.bar.tiles.lines.slice(from, from + props.bar.tiles.shown)
  })
  return (
    <box position="absolute" left={0} top={1} width={props.bar.tiles.width}>
      <Index each={lines()}>
        {(line) => (
          <box flexDirection="row" height={props.bar.tiles.height} gap={1} flexShrink={0}>
            <Index each={line().flatMap((at) => props.tiles[at] ?? [])}>
              {(tile) => (
                <box
                  width={inner(tile().at).columns + 2}
                  height={props.bar.tiles.height}
                  flexShrink={0}
                  border
                  borderColor={tile().at === props.index ? theme.text.base : theme.border.base}
                  titleColor={tile().at === props.index ? theme.text.base : theme.text.muted}
                  title={`${tile().item.n}${props.sign(tile().verdict)}${tile().notes ? ` ✎${tile().notes}` : ""}`}
                  titleAlignment="left"
                  onMouseUp={() => props.onItem(tile().at)}
                >
                  <Show
                    when={tile().item.kind === "picture" && tile().thumb instanceof Uint8Array && tile().item.file?.width}
                    fallback={
                      <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                        {tile().item.kind === "decision" ? "?" : tile().item.kind === "text" ? "¶" : "…"}
                        {"\n"}
                        {wrap(tile().item.name, inner(tile().at).columns)
                          .slice(0, inner(tile().at).rows - 1)
                          .join("\n")}
                      </text>
                    }
                  >
                    <SmallPicture
                      tile={tile()}
                      columns={inner(tile().at).columns}
                      rows={inner(tile().at).rows}
                      clock={props.clock}
                    />
                  </Show>
                </box>
              )}
            </Index>
          </box>
        )}
      </Index>
    </box>
  )
}

/** A picture in its place of the strip. A step can put a decision there, which has no file, and the picture may be drawn
 *  once more before it goes: so it keeps the size and bytes it had last. Read off the decision, they ended the program. */
function SmallPicture(props: {
  readonly tile: Tile
  readonly columns: number
  readonly rows: number
  readonly clock: Clock
}) {
  const terminal = useImageTerminal()
  const size = createMemo<Size>(
    (was) => {
      const { width, height } = props.tile.item.file ?? {}
      return width && height ? { width, height } : was
    },
    { width: 1, height: 1 },
  )
  const bytes = createMemo<Uint8Array>(
    (was) => (props.tile.thumb instanceof Uint8Array ? props.tile.thumb : was),
    new Uint8Array(),
  )
  return (
    <MarkedPicture
      bytes={bytes()}
      picture={size()}
      columns={props.columns}
      rows={props.rows}
      view={viewOf(
        size(),
        { width: props.columns * terminal.cell().width, height: props.rows * terminal.cell().height },
        1,
        { x: 0.5, y: 0.5 },
      )}
      strokes={NONE}
      clock={props.clock}
    />
  )
}

export function Comment(props: {
  readonly place: Bar["comment"]
  readonly title: string
  readonly warn: boolean
  /** The key that opens it; none when nothing does. */
  readonly cap?: string
  readonly text: string
  readonly placeholder: string
  readonly open: boolean
  readonly onOpen: () => void
  readonly onTextarea: (textarea: TextareaRenderable) => void
}) {
  const theme = useTheme().surface("dialog")
  return (
    <box position="absolute" left={props.place.left} top={props.place.top} width={props.place.width}>
      <text wrapMode="none" height={1} marginLeft={props.place.indent}>
        <span style={{ fg: props.warn ? theme.text.feedback.warning.base : theme.text.base, attributes: TextAttributes.BOLD }}>
          {cut(props.title, props.place.width - props.place.indent - (props.cap?.length ?? 0) - 4)}
        </span>
        <Show when={!props.open && props.cap}>
          {" "}
          <span style={{ fg: theme.text.base, bg: theme.background.raised.high }}>{` ${props.cap} `}</span>
        </Show>
      </text>
      <box
        height={props.place.height}
        border
        borderColor={props.open ? theme.text.formfield.focused : theme.border.base}
        onMouseUp={() => props.onOpen()}
      >
        <Show
          when={props.open}
          fallback={
            <text fg={props.text ? theme.text.base : theme.text.muted} wrapMode="word">
              {props.text || props.placeholder}
            </text>
          }
        >
          <textarea
            ref={props.onTextarea}
            height={props.place.height - 2}
            wrapMode="word"
            textColor={theme.text.formfield.base}
            focusedTextColor={theme.text.formfield.base}
            cursorColor={theme.text.base}
          />
        </Show>
      </box>
    </box>
  )
}

/** A key on the line of keys: its caps, what it does now, and what a click on it does. */
export type Key = { readonly keys: readonly string[]; readonly words: string; readonly run?: () => void }

/** The keys that fit `width` columns in their order, those that don't left out, the last (leaving) always kept. */
export function fitKeys(keys: readonly Key[], width: number) {
  const size = (key: Key) => key.keys.reduce((sum, cap) => sum + cap.length + 3, 0) + key.words.length + 2
  const last = keys.at(-1)
  const kept: Key[] = []
  let used = last ? size(last) : 0
  for (const key of keys.slice(0, -1)) {
    if (used + size(key) > width) continue
    kept.push(key)
    used += size(key)
  }
  return last ? [...kept, last] : kept
}

export function KeysLine(props: { readonly width: number; readonly keys: readonly Key[]; readonly said?: string }) {
  const theme = useTheme().surface("dialog")
  return (
    <box flexDirection="row" height={1} flexShrink={0}>
      <Show
        when={props.said}
        fallback={
          <For each={fitKeys(props.keys, props.width)}>
            {(key) => (
              <text wrapMode="none" flexShrink={0} selectable={false} onMouseUp={() => key.run?.()}>
                <For each={key.keys}>
                  {(cap) => (
                    <>
                      <span style={{ fg: theme.text.base, bg: theme.background.raised.high }}>{` ${cap} `}</span>{" "}
                    </>
                  )}
                </For>
                <span style={{ fg: theme.text.muted }}>{key.words}</span>
                {"  "}
              </text>
            )}
          </For>
        }
      >
        {(said) => (
          <text fg={theme.text.base} wrapMode="none">
            {cut(said(), props.width)}
          </text>
        )}
      </Show>
    </box>
  )
}

export function ago(at: number, now: number) {
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.round(hours / 24)} days ago`
}
