import { Show } from "solid-js"
import { OpenLine } from "../component/open-line"
import { useOpenQuestions } from "./open"

/** openforge: the sidebar's Questions line: the questions that wait for the person; a click goes to the last. */
export function SidebarQuestions(props: { sessionID: string }) {
  const questions = useOpenQuestions(() => props.sessionID)
  return (
    <Show when={!questions.reading()}>
      <OpenLine
        name="Questions"
        open={questions.open()}
        last={questions.last()}
        note={questions.note()}
        onOpen={questions.show}
      />
    </Show>
  )
}
