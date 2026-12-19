import type { DialogContext } from "../ui/dialog"
import { DialogReview } from "./screen"

/** Opens the review screen over the whole window (the workspace's spec `docs/specs/review-in-openforge.md`, section 1). */
export function openReview(
  dialog: DialogContext,
  input: {
    readonly sessionID: string
    readonly task: string
    readonly round?: number
    readonly list?: readonly string[]
  },
) {
  dialog.replace(() => <DialogReview {...input} />, undefined, { size: "full" })
  dialog.setCentered(true)
}
