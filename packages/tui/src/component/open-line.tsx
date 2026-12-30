import { createSignal } from "solid-js"
import { useTheme } from "../context/theme"
import { useAge } from "../util/age"

/** openforge: a line of the sidebar on what waits for the person: how many are open, and when the last came in. */
export function OpenLine(props: {
  name: string
  /** How many; undefined while that couldn't be read. */
  open: number | undefined
  last?: number
  /** Said after them, such as when a list that can't be read now is from. */
  note?: string
  onOpen: () => void
}) {
  const theme = useTheme()
  const age = useAge()
  const [hovered, setHovered] = createSignal(false)
  const opens = () => (props.open ?? 0) > 0
  const words = () =>
    props.open === undefined
      ? "couldn't be read"
      : [`${props.open} open`, opens() && props.last !== undefined ? age(props.last) : undefined, props.note]
          .filter(Boolean)
          .join(" · ")
  return (
    <box
      flexDirection="row"
      justifyContent="space-between"
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={() => {
        if (opens()) props.onOpen()
      }}
    >
      <text fg={theme.text.base} wrapMode="none" flexShrink={0}>
        <b>{props.name}</b>
      </text>
      <text fg={opens() && hovered() ? theme.text.base : theme.text.muted} wrapMode="none">
        {words()}
      </text>
    </box>
  )
}
