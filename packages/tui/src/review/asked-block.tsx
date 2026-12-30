import { TextAttributes, type RGBA } from "@opentui/core"
import { Index, Show } from "solid-js"
import { useTheme } from "../context/theme"
import { LABEL, type Asked } from "./asked"
import { MarkdownLine } from "./markdown-line"
import { onWords, type Opened } from "./panes"

/** What to judge of the item on show, on a ground of its own: `rows` high in the panel, and over what lies under it once opened. */
export function AskedBlock(props: {
  readonly asked: Asked
  readonly rows: number
  readonly width: number
  readonly opened: Opened
}) {
  const theme = useTheme().surface("dialog")
  // Always a filled one, so that the block is known by it: each look a ground of its own.
  const chip = (): RGBA =>
    ({
      everything: theme.text.base,
      part: theme.text.feedback.warning.base,
      none: theme.text.muted,
      passed: theme.text.feedback.success.base,
    })[props.asked.look]
  const fg = () => (props.asked.look === "none" ? theme.text.muted : theme.text.base)
  return (
    <box height={props.rows} width={props.width} flexShrink={0} zIndex={1}>
      <box
        position="absolute"
        left={0}
        top={0}
        width={props.width}
        backgroundColor={theme.background.raised.high}
        {...(props.asked.longer ? onWords(props.opened) : {})}
      >
        <Index each={props.asked.lines}>
          {(line, at) => (
            <box flexDirection="row" height={1} flexShrink={0}>
              <text
                flexShrink={0}
                width={at === 0 ? Math.max(LABEL, props.asked.label.length + 3) : LABEL}
                wrapMode="none"
                selectable={false}
              >
                <Show when={at === 0}>
                  <span
                    style={{
                      fg: theme.background.base,
                      bg: chip(),
                      attributes: props.asked.look === "none" ? undefined : TextAttributes.BOLD,
                    }}
                  >
                    {` ${props.asked.label} `}
                  </span>
                </Show>
              </text>
              <text fg={fg()} wrapMode="none" selectable={false}>
                <MarkdownLine line={line()} />
                <Show when={line().soft}>{(soft) => <span style={{ fg: theme.text.muted }}>{soft()}</span>}</Show>
              </text>
            </box>
          )}
        </Index>
      </box>
    </box>
  )
}
