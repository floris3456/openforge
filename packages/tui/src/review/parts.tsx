import type { PacerReviewAnswer, PacerReviewItem } from "@opencode/client"
import { TextAttributes, type Clock, type RGBA } from "@opentui/core"
import { createMemo, For, Index, Match, Show, Switch } from "solid-js"
import { useTheme } from "../context/theme"
import { useImageTerminal } from "../image/terminal"
import { coveredWords, type Covered } from "./asked"
import { BAR, figuresWidth, TILE, type Bar } from "./layout"
import { coverOf, type Point, type Stroke } from "./marks"
import { MarkedPicture } from "./picture"
import { FieldText, type Field } from "./field"
import { wrap } from "./markdown"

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
        <b style={{ fg: theme.text.base }}>{left().title}</b>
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
      <Index each={props.buttons}>
        {(button) => (
          <text
            wrapMode="none"
            flexShrink={0}
            marginLeft={1}
            selectable={false}
            fg={button().lit ? theme.background.base : props.colourOf(button().verdict)}
            bg={button().lit ? props.colourOf(button().verdict) : theme.background.raised.high}
            attributes={button().lit ? TextAttributes.BOLD : undefined}
            onMouseUp={() => props.onAnswer(button().verdict, button().choice)}
          >
            {` ${button().word} `}
          </text>
        )}
      </Index>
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

// Figures three rows tall, as the dashboard's large count: its first number bold, the round's lighter.
// prettier-ignore
const BOLD: Record<string, readonly [string, string, string]> = {
  "0": ["█▀█", "█ █", "▀▀▀"], "1": ["▀█ ", " █ ", "▀▀▀"], "2": ["▀▀█", "█▀▀", "▀▀▀"], "3": ["▀▀█", " ▀█", "▀▀▀"],
  "4": ["█ █", "▀▀█", "  ▀"], "5": ["█▀▀", "▀▀█", "▀▀▀"], "6": ["█▀▀", "█▀█", "▀▀▀"], "7": ["▀▀█", "  █", "  ▀"],
  "8": ["█▀█", "█▀█", "▀▀▀"], "9": ["█▀█", "▀▀█", "▀▀▀"],
}
// prettier-ignore
const THIN: Record<string, readonly [string, string, string]> = {
  "0": ["┏━┓", "┃ ┃", "┗━┛"], "1": ["╺┓ ", " ┃ ", "╺┻╸"], "2": ["╺━┓", "┏━┛", "┗━╸"], "3": ["╺━┓", "╺━┫", "╺━┛"],
  "4": ["╻ ╻", "┗━┫", "  ╹"], "5": ["┏━╸", "┗━┓", "╺━┛"], "6": ["┏━╸", "┣━┓", "┗━┛"], "7": ["╺━┓", "  ┃", "  ╹"],
  "8": ["┏━┓", "┣━┫", "┗━┛"], "9": ["┏━┓", "┗━┫", "╺━┛"],
}
const STROKE = ["  ╱", " ╱ ", "╱  "]

/** "2 / 12" in three rows of figures. */
export function figures(at: number, of: number) {
  const number = (n: number, digits: typeof BOLD, row: number) =>
    [...String(n)].map((digit) => digits[digit]![row]).join(" ")
  return [0, 1, 2].map((row) => `${number(at, BOLD, row)}${STROKE[row]}${number(of, THIN, row)}`)
}

/**
 * The words under the count, as the dashboard's: how many are answered and to go, before the first answer what the round
 * holds. Two lines of `width` columns at most, each part whole; where the kinds need more, how many are to go.
 */
export function countWords(items: readonly PacerReviewItem[], answered: number, width: number) {
  const left = items.length - answered
  const parts =
    answered > 0
      ? [`${answered} answered`, ...(left > 0 ? [`${left} to go`] : [])]
      : (["picture", "decision", "text"] as const).flatMap((kind) => {
          const count = items.filter((item) => item.kind === kind).length
          return count > 0 ? [`${count} ${kind}${count === 1 ? "" : "s"}`] : []
        })
  const lines = parts.reduce<string[]>((lines, part) => {
    const last = lines.at(-1)
    if (last === undefined || `${last} · ${part}`.length > width) return [...lines, part]
    return [...lines.slice(0, -1), `${last} · ${part}`]
  }, [])
  return lines.length <= 2 ? lines : [`${left} to go`]
}

/** The place of the item on show among the round's, large, and how far the round is. */
export function Count(props: {
  /** None while the item on show is no longer one of them. */
  readonly at: number | undefined
  readonly of: number
  readonly words: readonly string[]
  readonly place: Bar["count"]
}) {
  const theme = useTheme().surface("dialog")
  // Items that came while he looks can make it wider than its columns, which move for nothing: it is small then.
  const rows = () =>
    props.at === undefined || figuresWidth(props.at, props.of) > props.place.width
      ? ["", `${props.at ?? "–"} / ${props.of}`, ""]
      : figures(props.at, props.of)
  return (
    <box position="absolute" left={props.place.left} top={0} width={props.place.width} alignItems="center">
      <Index each={rows()}>
        {(row) => (
          <text fg={theme.text.base} wrapMode="none" height={1} selectable={false}>
            {row()}
          </text>
        )}
      </Index>
      <Index each={props.words}>
        {(line) => (
          <text fg={theme.text.base} wrapMode="none" height={1}>
            {line()}
          </text>
        )}
      </Index>
    </box>
  )
}

/** An answer as the strip shows it: ✓, ✕, –, or on a decision the option's digit. */
export type Mark = { readonly verdict: PacerReviewAnswer; readonly sign: string }

/** An item as the strip shows it: its number, its answers, its notes, and a picture's small copy. */
export type Tile = {
  readonly at: number
  /** One of the others, which don't need him: apart after his, and quieter. */
  readonly aside: boolean
  readonly item: PacerReviewItem
  readonly answer: Mark | undefined
  /** What its reviewer answered, an agent. */
  readonly judged: Mark | undefined
  readonly notes: number
  readonly thumb: Uint8Array | "failed" | undefined
}

const NONE: readonly never[] = []
/** The size of the plain picture that an item without one of its own has. */
const PLAIN = { width: 1, height: 1 }
/**
 * The dashboard's "?" of a decision and "¶" of a text, drawn into that picture in shares of a cell: as a character it
 * would cut the edge over it.
 */
const LETTER: Record<"decision" | "text", readonly (readonly Point[])[]> = {
  decision: [
    [[0.1, 0.4], [0.25, 0.28], [0.65, 0.28], [0.8, 0.4], [0.8, 0.5], [0.45, 0.62], [0.45, 0.68]],
    [[0.45, 0.86], [0.45, 0.88]],
  ],
  text: [
    [[1.3, 0.28], [0.4, 0.28], [0.15, 0.36], [0.15, 0.5], [0.4, 0.58], [0.8, 0.58]],
    [[0.8, 0.28], [0.8, 0.88]],
    [[1.3, 0.28], [1.3, 0.88]],
  ],
}

/** A review just ended: its title, what its pass covers, and the state it stays in when its end didn't move it. */
export type Ended = {
  readonly verdict: "pass" | "deny"
  readonly title: string
  readonly covered?: Covered
  readonly stays?: string
  /** Nobody hears of it until he sends it. */
  readonly held?: boolean
}

/** What is said of it, its title cut to what the way back leaves; without it where there is hardly room for either. */
export function endedWords(ended: Ended, width: number) {
  const word = `${ended.verdict === "pass" ? `Passed${coveredWords(ended.covered)}` : "Denied"}${heldBy(ended)}`
  const rest = `.${ended.stays ? ` Stays ${ended.stays}.` : ""} Ctrl+Z takes it back.`
  const room = width - word.length - namedBy(ended.covered).length - rest.length
  return room >= Math.min(8, ended.title.length)
    ? `${word}${namedBy(ended.covered)}${cut(ended.title, room)}${rest}`
    : cut(`${word}${UNDOES}`, width)
}

/** That it is held, after how a review ended: behind a part's words on its own, as they would read on. */
export const heldBy = ({ held, covered }: Pick<Ended, "held" | "covered">) =>
  held ? (namedBy(covered) === ": " ? ", held" : " · held") : ""

const UNDOES = ". Ctrl+Z undoes it."
/** What stands between how a review ended and its title: after a part's words a colon would read as theirs. */
export const namedBy = (covered: Covered | undefined) =>
  typeof covered === "object" && "part" in covered ? " · " : ": "

/** What is said of an outline an answer or a move dropped. */
export const droppedWords = (width: number) => {
  const words = "Outline dropped. Ctrl+Z brings it back."
  return words.length <= width ? words : cut("Dropped. Ctrl+Z undoes it.", width)
}
/** The columns the shortest words of both need. */
const saidLeast = (ended: Ended | undefined) =>
  Math.max(
    26 + (ended ? heldBy(ended).length : 0),
    ended?.verdict === "pass" ? 6 + coveredWords(ended.covered).length + heldBy(ended).length + UNDOES.length : 0,
  )
/** The columns below which a name, or the words beside it, say nothing. */
const ABOUT_LEAST = 10
/** Between why it needs him and what its reviewer answered. */
const BETWEEN = " · "

/**
 * The line over the small pictures: the item's name and who answered it, else who sent it, and at its end what there is
 * before and after those in view, an arrow each way. In their place a refusal, or what was dropped or ended.
 */
export function StripLine(props: {
  readonly place: Bar["row"]
  /** The columns up to the bar's end, which words too long for the line take: over the comment's title, until the next move. */
  readonly whole: number
  readonly name: string
  readonly about: string
  /** Why it needs him, before those words. */
  readonly needs?: string
  /** The answer alone in so many columns, for where who gave it has no room. */
  readonly brief: (width: number) => string
  /** The answer that the words beside the name tell. */
  readonly judged: PacerReviewAnswer | undefined
  /** Set while the words tell why the item isn't among the small pictures: the name gives way to them. */
  readonly held?: boolean
  readonly refusal?: string
  /** What a key of his just did, where nothing else shows it. */
  readonly told?: string
  /** What he wrote that isn't on the server (kept.ts), in so many columns; `refused` when the server didn't take it. */
  readonly kept?: { readonly line: (width: number) => string; readonly refused: boolean }
  readonly dropped: boolean
  readonly ended?: Ended
  /** Whether more of them stand before and after those in view. */
  readonly before: boolean
  readonly after: boolean
  readonly colourOf: (verdict: PacerReviewAnswer | null | undefined) => RGBA
}) {
  const theme = useTheme().surface("dialog")
  const over = () => {
    const words = props.refusal ?? props.told
    if (words !== undefined) return words.length > props.place.width
    if (props.dropped || props.ended !== undefined) return props.place.width < saidLeast(props.ended)
    // Without small pictures the line has no place of its own.
    return props.kept !== undefined && props.place.width === 0
  }
  const width = () => (over() ? props.whole : props.place.width)
  const said = () =>
    props.refusal !== undefined ||
    props.told !== undefined ||
    props.dropped ||
    props.ended !== undefined ||
    props.kept !== undefined
  const more = () => (said() ? "" : [props.before ? "‹" : "", props.after ? "›" : ""].filter(Boolean).join(" "))
  const room = () => width() - (more() ? more().length + 2 : 0)
  // The name gives way to why it needs him and to who answered it, which is told whole or by the answer alone; who only
  // sent it gives way to the name.
  const words = () => {
    const why = props.needs ? cut(props.needs, Math.max(0, room() - ABOUT_LEAST - 2)) : ""
    const space = room() - (why ? why.length + BETWEEN.length : 0)
    const whole = space - props.about.length - 2 >= ABOUT_LEAST
    const about = (props.judged || props.held) && !whole ? props.brief(space - props.name.length - 2) : props.about
    const least = Math.max(ABOUT_LEAST, props.judged || props.held ? space - about.length - 2 : space)
    const name = cut(props.name, why ? Math.min(least, room() - why.length - 2) : props.judged || props.held ? least : room())
    const left = space - name.length - 2
    return { name, why, about: left >= Math.min(ABOUT_LEAST, about.length) ? cut(about, left) : "" }
  }
  return (
    <box
      position="absolute"
      left={props.place.left}
      top={0}
      flexDirection="row"
      width={width()}
      height={1}
      zIndex={1}
      backgroundColor={over() ? theme.background.base : undefined}
    >
      <Switch
        fallback={
          <text wrapMode="none" height={1} flexGrow={1}>
            <b style={{ fg: theme.text.base }}>{words().name}</b>
            <Show when={words().why}>
              {(why) => <span style={{ fg: theme.text.base }}>{`  ${why()}${words().about ? BETWEEN : ""}`}</span>}
            </Show>
            <span style={{ fg: props.held ? theme.text.feedback.info.base : props.judged ? props.colourOf(props.judged) : theme.text.muted }}>{`${words().why ? "" : "  "}${words().about}`}</span>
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
        <Match when={props.told}>
          {(told) => (
            <text fg={theme.text.feedback.info.base} wrapMode="none" height={1} flexGrow={1}>
              {cut(told(), room())}
            </text>
          )}
        </Match>
        <Match when={props.dropped}>
          <text fg={theme.text.feedback.info.base} wrapMode="none" height={1} flexGrow={1}>
            {droppedWords(room())}
          </text>
        </Match>
        <Match when={props.ended}>
          {(ended) => (
            <text fg={props.colourOf(ended().verdict)} wrapMode="none" height={1} flexGrow={1}>
              {endedWords(ended(), room())}
            </text>
          )}
        </Match>
        <Match when={props.kept}>
          {(kept) => (
            <text
              fg={kept().refused ? theme.text.feedback.error.base : theme.text.feedback.info.base}
              wrapMode="none"
              height={1}
              flexGrow={1}
            >
              {kept().line(room())}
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

/**
 * The round's items as small pictures, in one row of places of one size, each filled by its picture. The number, his
 * answer and its reviewer's, softer, and the notes' count stand on it as on the dashboard. The one on show has a bright
 * edge: every picture leaves a few pixels clear, where the ground of its cells shows, so a step sends none of them again.
 * As the row moves on, a picture keeps its pixels in the terminal and only its cells go elsewhere; with `ahead`, those as
 * many places before and after the row are there too, unseen, so that none comes in empty.
 */
export function Strip(props: {
  readonly place: Bar["row"]
  /** The first item in view, and the one on show. */
  readonly first: number
  readonly index: number
  readonly tiles: readonly Tile[]
  readonly ahead: boolean
  readonly clock: Clock
  readonly colourOf: (verdict: PacerReviewAnswer | null | undefined) => RGBA
  readonly onItem: (at: number) => void
}) {
  const theme = useTheme().surface("dialog")
  const terminal = useImageTerminal()
  const edge = () => Math.max(2, Math.round(terminal.cell().width * 0.3))
  const room = () => ({
    width: TILE.width * terminal.cell().width - 2 * edge(),
    height: TILE.height * terminal.cell().height - 2 * edge(),
  })
  const numbers = createMemo(() => {
    const beside = props.ahead ? props.place.places : 0
    return props.tiles
      .slice(Math.max(0, props.first - beside), props.first + props.place.places + beside)
      .map((tile) => tile.item.n)
  })
  /** The column between his and the others, where both are in view. */
  const between = () => {
    const at = props.tiles.findIndex((tile) => tile.aside) - props.first
    return at > 0 && at < props.place.places ? at * (TILE.width + 1) - 1 : undefined
  }
  return (
    <box
      position="absolute"
      left={props.place.left}
      top={1}
      width={Math.max(0, props.place.places * (TILE.width + 1) - 1)}
      height={TILE.height}
    >
      <Show when={between()}>
        {(left) => (
          <box
            position="absolute"
            left={left()}
            top={0}
            width={1}
            height={TILE.height}
            border={["left"]}
            borderColor={theme.border.base}
          />
        )}
      </Show>
      <For each={numbers()}>
        {(n) => {
          // Each item keeps a drawing of its own, and what it had last until it goes: in 0.0.167 a place went from a
          // picture to a decision under its drawing, which asked for the size of no picture and ended the program.
          const tile = createMemo((was: Tile | undefined) => props.tiles.find((one) => one.item.n === n) ?? was)
          const file = () => tile()!.item.file
          const place = () => tile()!.at - props.first
          const size = () => ({ width: file()?.width ?? 1, height: file()?.height ?? 1 })
          const lit = () => tile()!.at === props.index
          const drawn = () =>
            tile()!.item.kind === "picture" && tile()!.thumb instanceof Uint8Array && file()?.width !== undefined
          const letter = createMemo((): readonly Stroke[] => {
            const kind = tile()!.item.kind
            const [red, green, blue] = theme.text.base.toInts()
            const cell = terminal.cell()
            return kind === "picture"
              ? NONE
              : LETTER[kind].map((points) => ({
                  points: points.map(([x, y]) => [(1 + x) * cell.width, y * cell.height] as const),
                  closed: false,
                  color: [red, green, blue] as const,
                }))
          })
          return (
            <box
              position="absolute"
              left={place() * (TILE.width + 1)}
              top={0}
              visible={place() >= 0 && place() < props.place.places}
              width={TILE.width}
              height={TILE.height}
              backgroundColor={lit() ? theme.text.base : theme.background.base}
              onMouseUp={() => props.onItem(tile()!.at)}
            >
              <MarkedPicture
                bytes={drawn() ? (tile()!.thumb as Uint8Array) : theme.background.raised.high}
                picture={drawn() ? size() : PLAIN}
                columns={TILE.width}
                rows={TILE.height}
                view={coverOf(drawn() ? size() : PLAIN, room())}
                strokes={letter()}
                edge={edge()}
                clock={props.clock}
              />
              <Show when={!drawn() && (tile()!.item.kind !== "picture" || tile()!.thumb === "failed")}>
                <text
                  position="absolute"
                  left={1}
                  top={1}
                  zIndex={1}
                  fg={theme.text.base}
                  bg={theme.background.raised.high}
                  wrapMode="none"
                  selectable={false}
                >
                  {cut(tile()!.item.name, TILE.width - 2)}
                </text>
              </Show>
              <text
                position="absolute"
                left={0}
                top={TILE.height - 1}
                zIndex={1}
                fg={lit() ? theme.background.base : tile()!.aside ? theme.text.muted : theme.text.base}
                bg={lit() ? theme.text.base : theme.background.base}
                attributes={TextAttributes.BOLD}
                wrapMode="none"
                selectable={false}
              >
                {n}
              </text>
              <box position="absolute" right={0} top={TILE.height - 1} zIndex={1} flexDirection="row">
                <Show when={tile()!.answer}>
                  {(mark) => (
                    <text
                      fg={theme.background.base}
                      bg={props.colourOf(mark().verdict)}
                      attributes={TextAttributes.BOLD}
                      wrapMode="none"
                      selectable={false}
                    >
                      {mark().sign}
                    </text>
                  )}
                </Show>
                <Show when={tile()!.judged}>
                  {(mark) => (
                    <text
                      fg={props.colourOf(mark().verdict)}
                      bg={theme.background.raised.high}
                      wrapMode="none"
                      selectable={false}
                    >
                      {mark().sign}
                    </text>
                  )}
                </Show>
              </box>
              <Show when={tile()!.notes > 0}>
                <text
                  position="absolute"
                  right={0}
                  top={0}
                  zIndex={1}
                  fg={theme.background.base}
                  bg={theme.text.feedback.info.base}
                  attributes={TextAttributes.BOLD}
                  wrapMode="none"
                  selectable={false}
                >
                  {tile()!.notes}
                </text>
              </Show>
            </box>
          )
        }}
      </For>
    </box>
  )
}

/** The items that don't need him: how many, the place of the one on show among them, what holds for all, and their key. */
export function Others(props: {
  readonly place: NonNullable<Bar["others"]>
  /** Set while one of them is on show. */
  readonly at: number | undefined
  readonly of: number
  readonly words: readonly string[]
  readonly onOpen: () => void
}) {
  const theme = useTheme().surface("dialog")
  const colour = () => (props.at === undefined ? theme.text.muted : theme.text.base)
  return (
    <box
      position="absolute"
      left={props.place.left}
      top={1}
      width={props.place.width}
      height={TILE.height}
      onMouseUp={() => props.onOpen()}
    >
      <text wrapMode="none" height={1} selectable={false}>
        <b style={{ fg: theme.text.base }}>{props.at === undefined ? props.of : `${props.at} / ${props.of}`}</b>
        {" "}
        <span style={{ fg: theme.text.base, bg: theme.background.raised.high }}>{" O "}</span>
      </text>
      <Index each={props.words}>
        {(line) => (
          <text fg={colour()} wrapMode="none" height={1} selectable={false}>
            {line()}
          </text>
        )}
      </Index>
    </box>
  )
}

/** The lines of a comment its box shows. */
const LINES = BAR - 3

export function Comment(props: {
  readonly place: Bar["comment"]
  /** The first of these that fits, else the last one cut. */
  readonly titles: readonly string[]
  readonly warn: boolean
  /** The key that opens it; none when nothing does. */
  readonly cap?: string
  readonly text: string
  readonly placeholder: string
  readonly open: boolean
  readonly onOpen: () => void
  readonly field: Field
}) {
  const theme = useTheme().surface("dialog")
  const cap = () => (props.open || !props.cap ? "" : ` ${props.cap} `)
  const title = () => {
    const room = props.place.width - (cap() ? cap().length + 1 : 0)
    return props.titles.find((one) => one.length <= room) ?? cut(props.titles.at(-1) ?? "", room)
  }
  const text = () => {
    const room = props.place.width - 2
    const lines = wrap(props.text || props.placeholder, room, "break")
    if (lines.length <= LINES) return lines.join("\n")
    return [...lines.slice(0, LINES - 1), cut(lines.slice(LINES - 1).join(" "), room)].join("\n")
  }
  return (
    <box position="absolute" left={props.place.left} top={0} width={props.place.width}>
      <text wrapMode="none" height={1}>
        <b style={{ fg: props.warn ? theme.text.feedback.warning.base : theme.text.base }}>{title()}</b>
        <Show when={cap()}>
          {" "}
          <span style={{ fg: theme.text.base, bg: theme.background.raised.high }}>{cap()}</span>
        </Show>
      </text>
      <box
        height={BAR - 1}
        border
        borderColor={props.open ? theme.text.formfield.focused : theme.border.base}
        onMouseUp={() => props.onOpen()}
      >
        <Show
          when={props.open}
          fallback={
            <text fg={props.text ? theme.text.base : theme.text.muted} wrapMode="none">
              {text()}
            </text>
          }
        >
          <FieldText field={props.field} height={LINES} />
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

