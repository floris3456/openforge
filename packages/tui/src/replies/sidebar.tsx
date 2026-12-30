import { Show } from "solid-js"
import { OpenLine } from "../component/open-line"
import { reviewText, useOpenLinked } from "../names/open"
import { openReview } from "../review/open"
import { useDialog } from "../ui/dialog"
import { useOpenQuestions } from "./open"
import { openReplies } from "./show"

/**
 * openforge: the sidebar's Questions line: the questions that wait for the person; a click opens the last, a review's
 * where the setting `links.open` says.
 */
export function SidebarQuestions(props: { sessionID: string }) {
  const dialog = useDialog()
  const open = useOpenLinked()
  const questions = useOpenQuestions(() => props.sessionID)
  const openLast = () => {
    const last = questions.items()[0]
    const review = last?.review
    if (review)
      return open(props.sessionID, reviewText(review.task, { item: review.item }), () =>
        openReview(dialog, { sessionID: props.sessionID, task: review.task, item: review.item, linked: true }),
      )
    openReplies(dialog, { sessionID: props.sessionID, on: last?.id })
  }
  return (
    <Show when={!questions.reading()}>
      <OpenLine
        name="Questions"
        open={questions.open()}
        last={questions.last()}
        note={questions.note()}
        onOpen={openLast}
      />
    </Show>
  )
}
