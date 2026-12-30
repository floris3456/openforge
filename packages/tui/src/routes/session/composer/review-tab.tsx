import { TextAttributes } from "@opentui/core"
import { createEffect, createMemo, onCleanup, Show } from "solid-js"
import { useThemes } from "../../../context/theme"
import { reviewText, useOpenLinked } from "../../../names/open"
import { openReview } from "../../../review/open"
import { lineOf, namesOf, SEPARATOR } from "../../../review/lines"
import { handedIn, useReview, type Review } from "../../../review/store"
import { useDialog } from "../../../ui/dialog"
import { useAge } from "../../../util/age"
import { clock } from "../../../component/place"
import { REPLY_COLOURS } from "../reply-header"
import { useComposerTab } from "./context"
import { ListTab, rowWeight } from "./list-tab"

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
  const age = useAge(() => composer.active("review"))
  createEffect(() => {
    if (composer.active("review")) onCleanup(props.review.watch(props.sessionID))
  })
  const held = () => props.review.waiting(props.sessionID)
  const entries = createMemo(() => (held()?.list.items ?? []).map((item) => ({ id: item.task.id, item })))
  return (
    <ListTab
      tab="review"
      label="Review"
      command="review"
      entries={entries()}
      empty={props.review.unread(props.sessionID) ? "Reviews couldn't be read" : "No reviews waiting"}
      open={(entry) =>
        open(props.sessionID, reviewText(entry.id, { round: entry.item.round }), () =>
          openReview(dialog, {
            sessionID: props.sessionID,
            task: entry.id,
            list: entries().map((one) => one.id),
          }),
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
            `Came in ${age(handedIn(entry.item))} ago`,
            held()?.failed ? `As of ${clock(held()!.asOf)}` : undefined,
          ]
            .filter(Boolean)
            .join("\n"),
        }
      }}
    >
      {(entry, ink) => {
        const line = createMemo(() => lineOf(entry.item, age(handedIn(entry.item)), ink.width()))
        return (
          <>
            <box flexGrow={1} minWidth={0} flexDirection="row">
              <text fg={held()?.failed ? ink.soft() : ink.fg()} attributes={rowWeight(ink)} wrapMode="none">
                {line().name}
                <span style={{ fg: ink.soft() }}>{line().soft}</span>
              </text>
            </box>
            <text fg={ink.soft()} wrapMode="none" flexShrink={0}>
              {line().chat ? line().chat + SEPARATOR : ""}
              <Show when={line().label}>
                {(label) => (
                  <span
                    style={{
                      fg: ink.active() ? ink.fg() : REPLY_COLOURS[mode()].question,
                      attributes: TextAttributes.BOLD,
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
      }}
    </ListTab>
  )
}
