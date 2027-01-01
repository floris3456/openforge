import { createEffect, on, onCleanup, Show } from "solid-js"
import { OpenLine } from "../component/open-line"
import { clock } from "../component/place"
import { Keymap } from "../context/keymap"
import { useRoute } from "../context/route"
import { reviewText, useOpenLinked } from "../names/open"
import { useDialog } from "../ui/dialog"
import { HeldCommands } from "./held-view"
import { openReview } from "./open"
import { handedIn, useReview, type Review } from "./store"
import { waitingOf } from "./two"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 3): the sidebar's Review line, under the
// usage bars: how many tasks and steps of the chat's project wait for the person's review, and when the last came in. A
// click opens that one, as Ctrl+X Shift+R does; the toolbar's Review tab lists them all.
// While CLIProxyPacer doesn't answer, the last count with its time, or that it couldn't be read.

/** Opens the newest review that waits, with the others after it, where the setting `links.open` says. */
function useOpenNewest() {
  const dialog = useDialog()
  const open = useOpenLinked()
  return (review: Review, sessionID: string) => {
    const held = review.waiting(sessionID)
    const items = held ? waitingOf(held.list) : []
    const list = items.map((item) => item.task.id)
    if (items[0])
      open(sessionID, reviewText(items[0].task.id, { round: items[0].round }), () =>
        openReview(dialog, { sessionID, task: list[0]!, list }),
      )
  }
}

export function SidebarReview(props: { sessionID: string }) {
  const review = useReview()
  return <Show when={review?.on() && review}>{(review) => <Line review={review()} sessionID={props.sessionID} />}</Show>
}

function Line(props: { review: Review; sessionID: string }) {
  const openNewest = useOpenNewest()
  createEffect(() => onCleanup(props.review.watch(props.sessionID)))
  const held = () => props.review.waiting(props.sessionID)
  const items = () => held() && waitingOf(held()!.list)
  const newest = () => items()?.[0]
  return (
    <Show when={held() || props.review.unread(props.sessionID)}>
      <OpenLine
        name="Review"
        open={items()?.length}
        last={newest() && handedIn(newest()!)}
        note={held()?.failed ? `as of ${clock(held()!.asOf)}` : undefined}
        onOpen={() => openNewest(props.review, props.sessionID)}
      />
    </Show>
  )
}

/**
 * Ctrl+X Shift+R: opens the newest review waiting for the shown chat's tree, while CLIProxyPacer serves reviews and
 * nothing else is open over the chat. Mounted once, in App.
 */
export function ReviewKeys() {
  const review = useReview()
  const dialog = useDialog()
  const openNewest = useOpenNewest()
  const route = useRoute()
  const chat = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  // The shown chat's list is read whether its sidebar shows or not, so the key always has it.
  createEffect(
    on([chat, () => review?.on()], ([sessionID, on]) => {
      if (!review || !on || !sessionID) return
      onCleanup(review.watch(sessionID))
    }),
  )
  Keymap.createLayer(() => ({
    mode: "global",
    commands: [
      {
        id: "pacer.review.open",
        title: "Open this chat's newest review",
        group: "CLIProxyPacer",
        enabled: review?.on() === true && chat() !== undefined && dialog.stack.length === 0,
        run() {
          const sessionID = chat()
          if (review && sessionID) openNewest(review, sessionID)
        },
      },
    ],
  }))
  return <Show when={review && chat()}>{(sessionID) => <HeldCommands review={review!} sessionID={sessionID()} />}</Show>
}
