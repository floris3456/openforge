import { createSignal, Show } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DialogPrompt } from "../ui/dialog-prompt"
import { errorMessage } from "../util/error"

// openforge (spec pictures-files): Settings › Service › "Keep subagents' pictures". Typed and sent whole with Enter, never
// stepped through: each value is in force at once, and what a lower one on the way removes doesn't come back.

/** The number of days a person typed, or why it is none. */
export function pictureDays(input: string): number | string {
  const text = input.trim()
  const days = Number(text)
  if (/^\d+$/.test(text) && Number.isSafeInteger(days) && days > 0) return days
  return `Type a whole number of days, 1 or more${text === "" ? "" : `; "${text}" isn't one`}`
}

export function DialogPictureDays(props: { value: number; usual: number; onClose: () => void }) {
  const client = useClient()
  const theme = useTheme().surface("dialog")
  const [problem, setProblem] = createSignal<string>()
  return (
    <DialogPrompt
      title="Keep subagents' pictures"
      value={String(props.value)}
      placeholder="Days"
      description={() => (
        <box>
          <text fg={theme.text.muted} wrapMode="word">
            {`Days after a subagent's chat last changed. Now ${props.value}, usually ${props.usual}. A lower number removes the pictures of older chats at once, and they don't come back.`}
          </text>
          <Show when={problem()}>
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {problem()}
            </text>
          </Show>
        </box>
      )}
      onCancel={props.onClose}
      onConfirm={(input) => {
        const days = pictureDays(input)
        if (typeof days === "string") return setProblem(days)
        client.api.experimental.config
          .update({ media: { subagent_picture_days: days } })
          .then(props.onClose, (error) => setProblem(errorMessage(error)))
      }}
    />
  )
}
