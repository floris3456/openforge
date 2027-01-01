import { TextAttributes, type KeyEvent } from "@opentui/core"
import type { PacerReviewWaiting } from "@opencode/client"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, useContext } from "solid-js"
import { Keymap } from "../../../context/keymap"
import { useTheme, useThemes } from "../../../context/theme"
import { reviewText, useOpenLinked } from "../../../names/open"
import { goesOut, type Act, type HeldReview } from "../../../review/held"
import { heldHelp, HeldRow, HoldGroup, KEYS, openHeld, useHold, useHoldWidth } from "../../../review/held-view"
import { openReview } from "../../../review/open"
import { lineOf, namesOf, QUESTION, SEPARATOR } from "../../../review/lines"
import { handedIn, useReview, type Review } from "../../../review/store"
import { passedOf, reasonsOf, waitingOf } from "../../../review/two"
import { createAgain, REPEATS, useRepeats } from "../../../ui/again"
import { useDialog } from "../../../ui/dialog"
import { useAge } from "../../../util/age"
import { useTerminalDimensions } from "../../../util/terminal-dimensions"
import { context as sessionContext } from "../render-context"
import { COMPOSER_FRAME } from "./bar"
import { clock } from "../../../component/place"
import { REPLY_COLOURS } from "../reply-header"
import { useComposerTab } from "./context"
import { ListTab, rowWeight, type RowInk } from "./list-tab"

type Item = PacerReviewWaiting["items"][number]
/** The two parts' names, whole and for a narrow line. */
const PARTS = { waiting: ["Waiting for you", "For you"], passed: ["Passed by the reviewer", "Passed"] } as const
type Part = keyof typeof PARTS | "held"
/** A review of his list, or one that is held. */
type Entry = { readonly id: string } & ({ readonly item: Item } | { readonly held: HeldReview })

/** openforge: what waits for the person's review in this chat's project, while CLIProxyPacer serves reviews. */
export function ReviewTab(props: { sessionID: string }) {
  const review = useReview()
  return (
    <Show when={review?.on() && review}>{(review) => <Reviews review={review()} sessionID={props.sessionID} />}</Show>
  )
}

function Reviews(props: { review: Review; sessionID: string }) {
  const composer = useComposerTab()
  const dialog = useDialog()
  const open = useOpenLinked()
  const { mode } = useThemes()
  const theme = useTheme()
  const shortcuts = Keymap.useShortcuts()
  const age = useAge(() => composer.active("review"))
  createEffect(() => {
    if (composer.active("review")) onCleanup(props.review.watch(props.sessionID))
  })
  const held = () => props.review.waiting(props.sessionID)
  const parts = createMemo(() => {
    const list = held()?.list
    return { inTwo: list?.inTwo === true, waiting: list ? waitingOf(list) : [], passed: list ? passedOf(list) : [] }
  })
  // In two parts what needs him shows first, each time the toolbar opens; the other is its number until he asks for it.
  const [chosen, setChosen] = createSignal<Part>("waiting")
  createEffect(() => {
    if (!composer.active("review")) setChosen("waiting")
  })
  const holds = props.review.held
  const shown = () =>
    (["waiting", "passed", "held"] as const).filter(
      (one) => one === "waiting" || (one === "held" ? holds.count() : parts().passed.length) > 0,
    )
  // Known as it is: a switch turned or a review more held draws no row anew, which a click then would miss.
  const part = createMemo(() => (shown().includes(chosen()) ? chosen() : "waiting"))
  const entries = createMemo((): readonly Entry[] => {
    const one = part()
    if (one === "held") return holds.items().map((held) => ({ id: held.task.id, held }))
    return parts()[one].map((item) => ({ id: item.task.id, item }))
  })
  const apart = () => parts().inTwo && parts().waiting.length + parts().passed.length > 0
  const switches = () => shown().length > 1
  const next = () => shown()[(shown().indexOf(part()) + 1) % shown().length]!
  const hold = useHold(
    props.review,
    () => props.sessionID,
    () => {
      if (!composer.active("review")) return false
      setChosen("held")
      return true
    },
  )
  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: () => composer.active("review") && switches(),
    priority: 1,
    commands: [
      {
        id: "composer.review.part",
        title: "The next part of the reviews",
        group: "Composer",
        run: () => void setChosen(next()),
      },
    ],
  }))
  const list = () => {
    if (holds.count() > 0) setChosen(part() === "held" ? "waiting" : "held")
  }
  const holding = () => composer.active("review") && holds.offered()
  const again = createAgain<Act>((act) => holding() && goesOut(holds, act) !== undefined)
  useRepeats(holding, REPEATS.letters)
  // A key that would send asks to be pressed again.
  const byKey = (act: Act, run: () => void) => (_: string | undefined, event: KeyEvent | undefined) => {
    if (goesOut(holds, act) === undefined || again.press(act, event)) run()
  }
  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: holding,
    priority: 1,
    commands: [
      { id: KEYS.hold, title: "Hold reviews", group: "Composer", run: byKey("hold", hold.turn) },
      { id: KEYS.list, title: "Show the held reviews", group: "Composer", run: list },
      { id: KEYS.send, title: "Send the held reviews now", group: "Composer", run: byKey("send", hold.send) },
    ],
  }))
  const other = () => ({ waiting: "for you", passed: "passed", held: "held" })[next()]

  function Head() {
    const session = useContext(sessionContext)
    const dimensions = useTerminalDimensions()
    const holdWidth = useHoldWidth(holds)
    const width = () => (session?.width ?? dimensions().width - 4) - COMPOSER_FRAME
    const words = (size: 0 | 1) =>
      shown().flatMap((one) =>
        one !== "held" && (apart() || switches()) ? [{ one, words: `${PARTS[one][size]} ${parts()[one].length}` }] : [],
      )
    const columns = (words: readonly { readonly words: string }[]) =>
      words.reduce((sum, { words }) => sum + words.length + 2, 0)
    const names = () => {
      const whole = words(0)
      return columns(whole) + holdWidth() <= width() ? whole : words(1)
    }
    return (
      <box flexDirection="row" gap={2} paddingLeft={1} height={1} flexShrink={0}>
        <For each={names()}>
          {({ one, words }) => (
            <text
              fg={part() === one ? theme.text.base : theme.text.muted}
              attributes={part() === one ? TextAttributes.BOLD : undefined}
              wrapMode="none"
              flexShrink={0}
              onMouseUp={() => setChosen(one)}
            >
              {words}
            </text>
          )}
        </For>
        <Show when={holds.offered()}>
          <box flexGrow={1} />
          <HoldGroup
            held={holds}
            width={width() - columns(names()) - 1}
            listed={part() === "held"}
            again={again.what()}
            onTurn={hold.turn}
            onList={list}
            onSend={hold.send}
          />
        </Show>
      </box>
    )
  }

  function Line(row: { item: Item; ink: RowInk }) {
    const line = createMemo(() => lineOf(row.item, age(handedIn(row.item)), row.ink.width(), parts().inTwo))
    return (
      <>
        <box flexGrow={1} minWidth={0} flexDirection="row">
          <text fg={held()?.failed ? row.ink.soft() : row.ink.fg()} attributes={rowWeight(row.ink)} wrapMode="none">
            {line().name}
            <span style={{ fg: row.ink.soft() }}>{line().soft}</span>
          </text>
        </box>
        <text fg={row.ink.soft()} wrapMode="none" flexShrink={0}>
          {line().chat ? line().chat + SEPARATOR : ""}
          <Show when={line().label}>
            {(label) => (
              <span
                style={{
                  fg: row.ink.active() || label() !== QUESTION ? row.ink.fg() : REPLY_COLOURS[mode()].question,
                  attributes: label() === QUESTION ? TextAttributes.BOLD : undefined,
                }}
              >
                {label()}
              </span>
            )}
          </Show>
          {line().label ? SEPARATOR : ""}
          {line().tail.trimStart()}
        </text>
      </>
    )
  }

  return (
    <ListTab
      tab="review"
      label="Review"
      command="review"
      entries={entries()}
      head={
        <Show when={apart() || holds.offered()}>
          <Head />
        </Show>
      }
      hints={switches() ? [{ label: other(), shortcut: shortcuts.get("composer.review.part") ?? "" }] : undefined}
      empty={
        props.review.unread(props.sessionID)
          ? "Reviews couldn't be read"
          : apart() || switches()
            ? "Nothing waits for you"
            : "No reviews waiting"
      }
      open={(entry) =>
        open(props.sessionID, reviewText(entry.id, { round: ("held" in entry ? entry.held : entry.item).round }), () =>
          "held" in entry
            ? openHeld(dialog, holds, props.sessionID, entry.id)
            : openReview(dialog, { sessionID: props.sessionID, task: entry.id, list: entries().map((one) => one.id) }),
        )
      }
      help={(entry) => {
        if ("held" in entry)
          return { title: namesOf(entry.held).name, help: heldHelp(entry.held, age(entry.held.held.at)) }
        const names = namesOf(entry.item)
        return {
          title: names.name,
          help: [
            names.task ? `In ${names.task}` : names.steps,
            entry.item.chat && `From ${entry.item.chat.title}`,
            entry.item.waiting === 0 ? "A note to read" : `${entry.item.waiting} to judge`,
            ...(parts().inTwo ? reasonsOf(entry.item).map(({ words, items }) => `${words}: ${items}`) : []),
            `Came in ${age(handedIn(entry.item))} ago`,
            held()?.failed ? `As of ${clock(held()!.asOf)}` : undefined,
          ]
            .filter(Boolean)
            .join("\n"),
        }
      }}
    >
      {(entry, ink) =>
        "held" in entry ? (
          <HeldRow review={entry.held} age={age(entry.held.held.at)} width={ink.width()} lit={ink.active()} />
        ) : (
          <Line item={entry.item} ink={ink} />
        )
      }
    </ListTab>
  )
}
