import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { tint } from "../theme/color"
import { useDialog, type DialogContext } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { useAge } from "../util/age"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { countWords, endWords, heldLine, reasonOf, type Held, type HeldReview, type Said } from "./held"
import { openReview } from "./open"
import type { Review } from "./store"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "Held reviews"): what shows of his held reviews,
// at his list and on an open review alike. The switch with how many are held and Send now, tinted while nobody hears of
// his reviews and in a warning's colour once one stayed after a sending; the held ones as a list; a held review's end
// with the way back to his reviews. Each names its key, which is the same everywhere.

export const KEYS = {
  hold: "pacer.review.hold",
  list: "pacer.review.held",
  send: "pacer.review.send",
  back: "pacer.review.take_back",
} as const

/** The share of a tint's colour on what is under it, as on the website. */
const TINT = 0.18

/** A command's key as the buttons name it: a letter as on the keyboard. */
function useKeys() {
  const shortcuts = Keymap.useShortcuts()
  return (id: string) => {
    const key = shortcuts.get(id)
    return key?.length === 1 ? key.toUpperCase() : key
  }
}

type Surface = { readonly surface?: "dialog" }
const useSurface = (props: Surface) => {
  const theme = useTheme()
  return props.surface ? theme.surface(props.surface) : theme
}

/** The columns of the switch, the count and Send now, in the website's words or its shorter ones. */
function segments(held: Held, key: (id: string) => string | undefined, short: boolean) {
  const word = (text: string, key: string | undefined) => ({
    text,
    key,
    width: text.length + (key ? key.length + 3 : 0),
  })
  const count = held.count()
  return [
    word(`${held.on() ? "━●" : "●━"} Hold${short ? "" : " reviews"}`, key(KEYS.hold)),
    ...(count
      ? [
          word(short ? `${count} held` : countWords(count), key(KEYS.list)),
          word(held.busy() ? "Sending…" : short ? "Send" : "Send now", key(KEYS.send)),
        ]
      : []),
  ]
}
const widthOf = (parts: ReturnType<typeof segments>) => parts.reduce((sum, part) => sum + part.width + 2, 0)
/** The columns the group takes in its whole words. */
export const useHoldWidth = (held: Held) => {
  const key = useKeys()
  return () => (held.offered() ? widthOf(segments(held, key, false)) : 0)
}

/** The switch, how many are held, and Send now, in `width` columns. */
export function HoldGroup(
  props: Surface & {
    readonly held: Held
    readonly width: number
    /** The held ones show now. */
    readonly listed?: boolean
    readonly onTurn: () => void
    readonly onList: () => void
    readonly onSend: () => void
  },
) {
  const theme = useSurface(props)
  const key = useKeys()
  const parts = createMemo(() => {
    const whole = segments(props.held, key, false)
    return widthOf(whole) <= props.width ? whole : segments(props.held, key, true)
  })
  const colour = () =>
    props.held.stayed() ? theme.text.feedback.warning.base : props.held.on() ? theme.text.feedback.info.base : undefined
  const under = () => (props.surface ? theme.background.base : theme.background.raised.base)
  const ground = () => (colour() ? tint(under(), colour()!, TINT) : under())
  const Cap = (cap: { readonly key: string | undefined }) => (
    <Show when={cap.key}>
      {" "}
      <span style={{ fg: theme.text.base, bg: theme.background.raised.high }}>{` ${cap.key} `}</span>
    </Show>
  )
  return (
    <box flexDirection="row" height={1} flexShrink={0} backgroundColor={ground()}>
      <text wrapMode="none" flexShrink={0} selectable={false} bg={ground()} onMouseUp={() => props.onTurn()}>
        {" "}
        <span style={{ fg: colour() ?? theme.text.muted }}>{parts()[0]!.text.slice(0, 2)}</span>
        <span style={{ fg: props.held.on() ? theme.text.base : theme.text.muted }}>{parts()[0]!.text.slice(2)}</span>
        <Cap key={parts()[0]!.key} />{" "}
      </text>
      <Show when={parts()[1]}>
        {(count) => (
          <text wrapMode="none" flexShrink={0} selectable={false} bg={ground()} onMouseUp={() => props.onList()}>
            {" "}
            <span style={{ fg: theme.text.base, attributes: props.listed ? TextAttributes.BOLD : undefined }}>
              {count().text}
            </span>
            <Cap key={count().key} />{" "}
          </text>
        )}
      </Show>
      <Show when={parts()[2]}>
        {(send) => (
          <text
            wrapMode="none"
            flexShrink={0}
            selectable={false}
            fg={theme.background.base}
            bg={theme.text.base}
            attributes={TextAttributes.BOLD}
            onMouseUp={() => props.onSend()}
          >
            {` ${send().text}${send().key ? ` ${send().key}` : ""} `}
          </text>
        )}
      </Show>
    </box>
  )
}

/** A held review's line after the row's own indent; `ink` the colours of a row under the cursor. */
export function HeldRow(
  props: Surface & {
    readonly review: HeldReview
    readonly age: string
    readonly width: number
    readonly lit: boolean
  },
) {
  const theme = useSurface(props)
  const line = createMemo(() => heldLine(props.review, props.age, props.width - 2))
  const soft = () => (props.lit ? theme.text.action.primary.focused : theme.text.muted)
  const passed = () => props.review.held.verdict === "pass"
  const coloured = (colour: typeof theme.text.base) => (props.lit ? theme.text.action.primary.focused : colour)
  return (
    <>
      <text wrapMode="none" flexGrow={1} selectable={false} attributes={props.lit ? TextAttributes.BOLD : undefined}>
        <span style={{ fg: coloured(passed() ? theme.text.feedback.success.base : theme.text.feedback.error.base) }}>
          {passed() ? "✓ " : "✕ "}
        </span>
        <span style={{ fg: coloured(theme.text.base) }}>{line().name}</span>
      </text>
      <text wrapMode="none" flexShrink={0} selectable={false} fg={soft()}>
        <Show when={line().why}>
          <span style={{ fg: coloured(theme.text.feedback.warning.base) }}>{line().why}</span>
          {" · "}
        </Show>
        {line().soft ? `${line().soft} · ` : ""}
        {line().age}
      </text>
    </>
  )
}

/** All of a held review in words, for its help. */
export function heldHelp(one: HeldReview, age: string) {
  return [
    `${endWords(one.held)}`,
    one.task.parent && `In ${one.task.parent.title}`,
    `Project: ${one.project.name}`,
    `Ended ${age} ago`,
  ]
    .filter(Boolean)
    .join("\n")
}

/** The held reviews over what shows, `rows` of them at most at once: Enter or a click opens one, Esc leaves them. */
function HeldList(props: {
  readonly held: Held
  readonly width: number
  readonly rows: number
  readonly onOpen: (one: HeldReview) => void
  readonly onClose: () => void
}) {
  const theme = useTheme().surface("dialog")
  const age = useAge()
  const [at, setAt] = createSignal(0)
  let scroll: ScrollBoxRenderable | undefined
  const items = props.held.items
  const index = () => Math.min(at(), Math.max(0, items().length - 1))
  const move = (by: number) => setAt((index() + by + items().length) % Math.max(1, items().length))
  createEffect(() => {
    const row = scroll?.getChildren()[index()]
    if (row) scroll?.scrollChildIntoView(row)
  })
  // Sent or taken back elsewhere, the last one leaves nothing to look at.
  createEffect(() => {
    if (props.held.count() === 0) props.onClose()
  })
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 5,
    commands: [
      { bind: "up", title: "Held review before", group: "Review", run: () => move(-1) },
      { bind: "down", title: "Next held review", group: "Review", run: () => move(1) },
      {
        bind: "return",
        title: "Open the held review",
        group: "Review",
        run: () => {
          const one = items()[index()]
          if (one) props.onOpen(one)
        },
      },
      { bind: "escape", title: "Leave the held reviews", group: "Review", run: () => props.onClose() },
    ],
  }))
  return (
    <box width={props.width} flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" paddingLeft={1} paddingRight={1} height={1}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" selectable={false}>
          {props.held.on() ? "Nobody hears of these until you send them." : "These are still held."}
        </text>
        <text fg={theme.text.muted} wrapMode="none" selectable={false} onMouseUp={() => props.onClose()}>
          esc
        </text>
      </box>
      <scrollbox
        height={Math.min(props.rows, Math.max(1, items().length))}
        scrollbarOptions={{ visible: false }}
        ref={(value: ScrollBoxRenderable) => (scroll = value)}
      >
        <For each={items()}>
          {(one, place) => (
            <box
              flexDirection="row"
              gap={2}
              height={1}
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={place() === index() ? theme.background.action.primary.focused : undefined}
              onMouseMove={() => setAt(place())}
              onMouseUp={() => props.onOpen(one)}
            >
              <HeldRow
                surface="dialog"
                review={one}
                age={age(one.held.at)}
                width={props.width - 2}
                lit={place() === index()}
              />
            </box>
          )}
        </For>
      </scrollbox>
    </box>
  )
}

/** Opens a held review, the others after it as they stand in the list. */
export const openHeld = (dialog: DialogContext, held: Held, sessionID: string, task: string) =>
  openReview(dialog, { sessionID, task, held: true, list: held.items().map((one) => one.task.id) })

/** The held reviews by themselves, where neither his list nor a review shows. */
function DialogHeld(props: { readonly held: Held; readonly sessionID: string }) {
  const dialog = useDialog()
  const dimensions = useTerminalDimensions()
  return (
    <box paddingLeft={1} paddingRight={1} paddingBottom={1}>
      <HeldList
        held={props.held}
        width={Math.min(86, dimensions().width - 4)}
        rows={Math.max(3, Math.floor(dimensions().height / 2))}
        onOpen={(one) => openHeld(dialog, props.held, props.sessionID, one.task.id)}
        onClose={() => dialog.clear()}
      />
    </box>
  )
}

/** The switch and Send now as done from a chat, what came of them as a message, with the way to see why one stayed. */
export function useHold(review: Review, sessionID: () => string, show?: () => boolean) {
  const toast = useToast()
  const dialog = useDialog()
  const see = () => {
    if (!show?.())
      dialog.replace(() => <DialogHeld held={review.held} sessionID={sessionID()} />, undefined, { size: "large" })
  }
  const say = (said: Said | undefined) => {
    if (!said) return
    toast.show({
      variant: said.as === "failed" ? "error" : said.as === "stayed" ? "warning" : "success",
      ...(said.text ? { title: said.title, message: said.text } : { message: said.title }),
      duration: 10_000,
      ...(said.as === "stayed" ? { action: { label: "See why", run: see } } : {}),
    })
  }
  return {
    see,
    say,
    turn: () => void review.held.turn().then(say),
    send: () => void review.held.send().then(say),
  }
}

/** What he can do with his held reviews from any chat, in the list of commands with their keys; the keys work at his list and on a review. */
export function HeldCommands(props: { readonly review: Review; readonly sessionID: string }) {
  const held = props.review.held
  const hold = useHold(props.review, () => props.sessionID)
  Keymap.createLayer(() => ({
    mode: "global",
    commands: [
      {
        id: KEYS.hold,
        bind: false as const,
        title: "Hold reviews",
        description: "On: nobody hears of your reviews until you send them",
        group: "CLIProxyPacer",
        palette: true as const,
        enabled: held.offered(),
        run: hold.turn,
      },
      {
        id: KEYS.list,
        bind: false as const,
        title: "Show the held reviews",
        description: "The reviews you ended that nobody heard of yet",
        group: "CLIProxyPacer",
        palette: true as const,
        enabled: held.count() > 0,
        run: hold.see,
      },
      {
        id: KEYS.send,
        bind: false as const,
        title: "Send the held reviews now",
        description: "Holding stays on",
        group: "CLIProxyPacer",
        palette: true as const,
        enabled: held.count() > 0,
        run: hold.send,
      },
    ],
  }))
  return null
}

/** Takes back all that is held of a review: it is open among his reviews again, his answers in it. */
export async function takeBackHeld(review: Review, dialog: DialogContext, sessionID: string, task: string) {
  await review.write(() => review.api().undo({ sessionID, task, held: true }))
  await review.refresh(sessionID)
  openReview(dialog, { sessionID, task })
}

/** The columns of a held review's end and its button, which the panel's frame line gives them. */
export const endWidth = (end: { readonly verdict: "pass" | "deny"; readonly why?: string } | undefined) =>
  end ? endWords(end).length + 2 + 1 + "Take back B".length + 2 : 0

/**
 * What an open review shows of it, in the panel's own frame lines, where it takes no row and covers nothing: over the
 * panel the end of a held review with Take back, under it the switch. The held ones open over the panel, above the
 * switch. A sending says what it did in the line over the small pictures, as a message would lie over the answer buttons.
 */
export function HeldOnReview(props: {
  readonly review: Review
  readonly sessionID: string
  /** The review on show, as the list has it. */
  readonly entry: string
  readonly end: { readonly verdict: "pass" | "deny"; readonly why?: string } | undefined
  /** The panel's first row, its rows, and its columns. */
  readonly top: number
  readonly rows: number
  readonly width: number
  /** The columns of the line over the small pictures. */
  readonly line: number
  /** Whether the keys are the screen's: no field is open. */
  readonly keys: boolean
  readonly listed: boolean
  readonly onList: (open: boolean) => void
  /** Leaves what is in hand, an open field with its words kept. */
  readonly leave: () => void
  readonly tell: (words: string) => void
  readonly refuse: (words: string) => void
}) {
  const theme = useTheme().surface("dialog")
  const dialog = useDialog()
  const key = useKeys()
  const held = props.review.held
  const hold = useHold(props.review, () => props.sessionID)
  let left = false
  onCleanup(() => (left = true))
  const say = (said: Said | undefined) => {
    if (left) return hold.say(said)
    if (!said) return
    const words = said.lines.find((line) => line.length <= props.line) ?? said.lines.at(-1)!
    return said.as === "failed" ? props.refuse(words) : props.tell(words)
  }
  const turn = () => void held.turn().then(say)
  const send = () => void held.send().then(say)
  const list = () => {
    if (held.count() === 0) return
    props.leave()
    props.onList(!props.listed)
  }
  const back = () => {
    if (!props.end) return
    props.leave()
    void takeBackHeld(props.review, dialog, props.sessionID, props.entry).catch((error: unknown) =>
      props.refuse(`Not taken back: ${reasonOf(error)}`),
    )
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: props.keys && held.offered(),
    priority: 1,
    commands: [
      { id: KEYS.hold, title: "Hold reviews", group: "Review", run: turn },
      { id: KEYS.list, title: "Show the held reviews", group: "Review", run: list },
      { id: KEYS.send, title: "Send the held reviews now", group: "Review", run: send },
    ],
  }))
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: props.keys && props.end !== undefined,
    priority: 1,
    commands: [{ id: KEYS.back, title: "Take the held review back", group: "Review", run: back }],
  }))
  const listWidth = () => Math.min(90, props.width - 4)
  const listRows = () => Math.max(1, props.rows - 6)
  return (
    <>
      <Show when={props.end}>
        {(end) => {
          const words = () => {
            const room = props.width - 4 - (endWidth(end()) - endWords(end()).length)
            const whole = endWords(end())
            return whole.length <= room ? whole : `${whole.slice(0, room - 1)}…`
          }
          const colour = () => (end().why ? theme.text.feedback.warning.base : theme.text.feedback.info.base)
          return (
            <box position="absolute" top={props.top} right={2} height={1} zIndex={2} flexDirection="row">
              <text
                wrapMode="none"
                selectable={false}
                fg={colour()}
                bg={tint(theme.background.base, colour(), TINT)}
                attributes={TextAttributes.BOLD}
              >
                {` ${words()} `}
              </text>
              <text
                wrapMode="none"
                marginLeft={1}
                selectable={false}
                fg={theme.text.base}
                bg={theme.background.raised.high}
                onMouseUp={back}
              >
                {` Take back${key(KEYS.back) ? ` ${key(KEYS.back)}` : ""} `}
              </text>
            </box>
          )
        }}
      </Show>
      <Show when={held.offered()}>
        <box position="absolute" top={props.top + props.rows - 1} right={2} height={1} zIndex={2}>
          <HoldGroup
            surface="dialog"
            held={held}
            width={props.width - 4}
            listed={props.listed}
            onTurn={turn}
            onList={list}
            onSend={send}
          />
        </box>
      </Show>
      <Show when={props.listed}>
        <box
          position="absolute"
          top={0}
          left={0}
          width="100%"
          height={props.top + props.rows - 1}
          zIndex={3}
          onMouseUp={() => props.onList(false)}
        />
        <box
          position="absolute"
          right={2}
          bottom={0}
          top={props.top + props.rows - 1 - Math.min(listRows(), Math.max(1, held.items().length)) - 3}
          width={listWidth()}
          height={Math.min(listRows(), Math.max(1, held.items().length)) + 3}
          zIndex={4}
          paddingTop={1}
          paddingBottom={1}
          backgroundColor={theme.background.raised.high}
        >
          <HeldList
            held={held}
            width={listWidth()}
            rows={listRows()}
            onOpen={(one) => openHeld(dialog, held, props.sessionID, one.task.id)}
            onClose={() => props.onList(false)}
          />
        </box>
      </Show>
    </>
  )
}
