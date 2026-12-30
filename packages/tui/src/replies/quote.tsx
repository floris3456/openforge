import type { SessionMessageUser } from "@opencode/client"
import { QuestionAnswer } from "@opencode/util/question-answer"
import { Show } from "solid-js"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { useNamedLine } from "../names/line"

/** openforge: over an answer the person gave on a question itself, that question; a click goes to it. */
export function AnsweredQuestion(props: { sessionID: string; message: SessionMessageUser }) {
  const theme = useTheme()
  const navigate = useRoute().navigate
  const named = useNamedLine()
  return (
    <Show when={QuestionAnswer.read(props.message.metadata)}>
      {(answers) => (
        <text
          fg={theme.text.muted}
          wrapMode="none"
          truncate
          onMouseUp={(event) => {
            const messageID = answers().message
            if (messageID === undefined) return
            event.stopPropagation()
            navigate({ type: "session", sessionID: props.sessionID, messageID })
          }}
        >
          {`↳ ${named(props.sessionID, answers().line)}`}
        </text>
      )}
    </Show>
  )
}
