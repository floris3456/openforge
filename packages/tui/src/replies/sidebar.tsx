import { createEffect, createMemo } from "solid-js"
import { OpenLine } from "../component/open-line"
import { useData } from "../context/data"
import { useRoute } from "../context/route"
import { useReplyChat } from "../routes/session/reply-label"
import { openQuestions } from "./list"

/** openforge: the sidebar's Questions line: the open questions of the main chat this chat belongs to; a click goes to the last. */
export function SidebarQuestions(props: { sessionID: string }) {
  const data = useData()
  const navigate = useRoute().navigate
  const root = createMemo(() => data.session.root(props.sessionID))
  const chat = useReplyChat(root)
  createEffect(() => {
    // A subagent's chat opened by itself: its main chat's messages were never read.
    if (root() !== props.sessionID && data.session.message.list(root()).length === 0)
      void data.session.message.sync(root()).catch(() => undefined)
  })
  const questions = createMemo(() => openQuestions(data.session.message.list(root()), chat()))
  return (
    <OpenLine
      name="Questions"
      open={questions().length}
      last={questions()[0]?.at}
      onOpen={() => navigate({ type: "session", sessionID: root(), messageID: questions()[0]!.id })}
    />
  )
}
