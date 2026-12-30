import { Keymap } from "../context/keymap"
import { useRoute } from "../context/route"
import { useDialog } from "../ui/dialog"
import { openReplies } from "./show"

/** openforge: Ctrl+X Shift+Q opens the Replies screen of the shown chat. Mounted once, in App. */
export function RepliesKeys() {
  const dialog = useDialog()
  const route = useRoute()
  const chat = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  Keymap.createLayer(() => ({
    mode: "global",
    commands: [
      {
        id: "replies.open",
        title: "Open questions, replies, decisions and memories",
        group: "Session",
        enabled: chat() !== undefined && dialog.stack.length === 0,
        run() {
          const sessionID = chat()
          if (sessionID) openReplies(dialog, { sessionID })
        },
      },
    ],
  }))
  return null
}
