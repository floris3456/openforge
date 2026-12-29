import type { DialogContext } from "../ui/dialog"
import { DialogReplies } from "./screen"

/** Opens the Replies screen over the whole window (the workspace's spec `docs/specs/questions.md`). */
export function openReplies(
  dialog: DialogContext,
  input: {
    readonly sessionID: string
    /** The question's id or the reply's message to open on; else the newest question, or without one the last reply. */
    readonly on?: string
  },
) {
  dialog.replace(() => <DialogReplies {...input} />, undefined, { size: "full" })
  dialog.setCentered(true)
}
