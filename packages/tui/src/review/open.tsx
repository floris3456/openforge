import type { DialogContext } from "../ui/dialog"
import { DialogReview } from "./screen"

/** Opens the review screen over the whole window (the workspace's spec `docs/specs/review-in-openforge.md`, section 1). */
export function openReview(
  dialog: DialogContext,
  input: {
    readonly sessionID: string
    readonly task: string
    readonly round?: number
    /** The item to open on, by the number people and agents know it by. */
    readonly item?: number
    /** Opened by a link in the chat: a review that isn't in this chat's list stands alone. */
    readonly linked?: boolean
    /** One that is held, as he left it when he ended it; `list` the held ones then. */
    readonly held?: boolean
    readonly list?: readonly string[]
  },
) {
  dialog.replace(() => <DialogReview {...input} />, undefined, { size: "full" })
  dialog.setCentered(true)
}
