import type { SessionMessageUser } from "@opencode/client"
import { QuestionAnswer } from "@opencode/util/question-answer"
import { Show } from "solid-js"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { useNamedLine } from "../names/line"

/** openforge: over a message of the person's, the question it answers or the reply it is about; a click goes to that. */
export function LinkedLine(props: { sessionID: string; message: SessionMessageUser }) {
  const theme = useTheme()
  const navigate = useRoute().navigate
  const named = useNamedLine()
  return (
    <Show when={QuestionAnswer.read(props.message.metadata) ?? QuestionAnswer.about(props.message.metadata)}>
      {(linked) => (
        <text
          fg={theme.text.muted}
          wrapMode="none"
          truncate
          onMouseUp={(event) => {
            const messageID = linked().message
            if (messageID === undefined) return
            event.stopPropagation()
            navigate({ type: "session", sessionID: props.sessionID, messageID })
          }}
        >
          {`↳ ${named(props.sessionID, linked().line)}`}
        </text>
      )}
    </Show>
  )
}
