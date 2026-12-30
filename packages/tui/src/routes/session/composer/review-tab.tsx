import { TextAttributes } from "@opentui/core"
import type { PacerReviewWaiting } from "@opencode/client"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, useContext } from "solid-js"
import { Keymap } from "../../../context/keymap"
import { useTheme, useThemes } from "../../../context/theme"
import { reviewText, useOpenLinked } from "../../../names/open"
import { openReview } from "../../../review/open"
import { lineOf, namesOf, QUESTION, SEPARATOR } from "../../../review/lines"
import { handedIn, useReview, type Review } from "../../../review/store"
import { passedOf, reasonsOf, waitingOf } from "../../../review/two"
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
type Part = keyof typeof PARTS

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
  const part = () => (parts().passed.length > 0 ? chosen() : "waiting")
  const entries = createMemo(() => parts()[part()].map((item) => ({ id: item.task.id, item })))
  const apart = () => parts().inTwo && parts().waiting.length + parts().passed.length > 0
  const switches = () => parts().passed.length > 0
  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: () => composer.active("review") && switches(),
    priority: 1,
    commands: [
      {
        id: "composer.review.part",
        title: "The other part of the reviews",
        group: "Composer",
        run: () => void setChosen(part() === "waiting" ? "passed" : "waiting"),
      },
    ],
  }))
  const other = () => (part() === "waiting" ? "passed" : "for you")

  function Head() {
    const session = useContext(sessionContext)
    const dimensions = useTerminalDimensions()
    const width = () => (session?.width ?? dimensions().width - 4) - COMPOSER_FRAME
    const shown = () => (["waiting", "passed"] as const).filter((one) => one === "waiting" || switches())
    const words = (size: 0 | 1) => shown().map((one) => ({ one, words: `${PARTS[one][size]} ${parts()[one].length}` }))
    const names = () => {
      const whole = words(0)
      return whole.reduce((sum, { words }) => sum + words.length + 2, 0) <= width() ? whole : words(1)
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
        <Show when={apart()}>
          <Head />
        </Show>
      }
      hints={switches() ? [{ label: other(), shortcut: shortcuts.get("composer.review.part") ?? "" }] : undefined}
      empty={
        props.review.unread(props.sessionID)
          ? "Reviews couldn't be read"
          : apart()
            ? "Nothing waits for you"
            : "No reviews waiting"
      }
      open={(entry) =>
        open(props.sessionID, reviewText(entry.id, { round: entry.item.round }), () =>
          openReview(dialog, { sessionID: props.sessionID, task: entry.id, list: entries().map((one) => one.id) }),
        )
      }
      help={(entry) => {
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
      {(entry, ink) => <Line item={entry.item} ink={ink} />}
    </ListTab>
  )
}
