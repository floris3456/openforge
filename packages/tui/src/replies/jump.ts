import { createEffect, untrack, type Accessor } from "solid-js"
import { useData } from "../context/data"
import { useRoute } from "../context/route"

/**
 * openforge: moves a chat opened at a reply (`messageID` of its route) to it once its messages are there, older ones
 * loaded until they reach back to it.
 */
export function useReplyJump(input: {
  sessionID: string
  ready: Accessor<boolean>
  jump: (messageID: string) => void
}) {
  const data = useData()
  const route = useRoute()
  const done = () => route.navigate({ type: "session", sessionID: input.sessionID })
  createEffect(() => {
    if (route.data.type !== "session" || route.data.sessionID !== input.sessionID) return
    const messageID = route.data.messageID
    if (messageID === undefined || !input.ready()) return
    const messages = data.session.message
    const held = messages.list(input.sessionID).some((message) => message.id === messageID)
    if (!held && messages.more(input.sessionID)) {
      if (!messages.loading(input.sessionID)) void messages.loadMore(input.sessionID).catch(done)
      return
    }
    untrack(() => {
      done()
      if (held) input.jump(messageID)
    })
  })
}
