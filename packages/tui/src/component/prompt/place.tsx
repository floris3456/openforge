import type { RGBA } from "@opentui/core"
import { createMemo } from "solid-js"
import { useTheme } from "../../context/theme"
import { truncateFilePath } from "../../ui/file-path"
import { stringWidth } from "../../util/string-width"
import { clock, type Place } from "../place"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 8): the prompt bar names the folder the chat is
// inside, beside its agent and model, red with the time its machine went while the machine is down. The folder is cut
// from the left to leave the agent and model room.

/** `width`: the columns of the row it shares with the agent and model; it takes at most half. */
export function PromptPlace(props: { place: Place; colour?: RGBA; background: RGBA; width: number }) {
  const theme = useTheme()
  const label = createMemo(() => {
    const down = props.place.down === undefined ? "" : ` · unreachable since ${clock(props.place.down)}`
    const head = `⇄ ${props.place.machine}:`
    const room = Math.max(8, Math.floor(props.width / 2) - stringWidth(head) - stringWidth(down) - 2)
    return `${head}${truncateFilePath(props.place.folder, room)}${down}`
  })
  return (
    <text
      id="prompt.place"
      marginLeft="auto"
      flexShrink={0}
      wrapMode="none"
      bg={theme.decrease(props.background)}
      fg={props.place.down === undefined ? (props.colour ?? theme.text.base) : theme.text.feedback.error.base}
    >
      {` ${label()} `}
    </text>
  )
}
