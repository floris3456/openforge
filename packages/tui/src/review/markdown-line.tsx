import { For, Show } from "solid-js"
import { useTheme } from "../context/theme"
import type { Line, Look } from "./markdown"

/** A line's words within a text, in the colours the transcript gives Markdown; italics are a colour alone. */
export function MarkdownLine(props: { readonly line: Line }) {
  const theme = useTheme().surface("dialog")
  const colour = (looks: readonly Look[]) => {
    if (looks.includes("bullet")) return theme.markdown.listItem
    if (looks.includes("code")) return theme.markdown.code
    if (looks.includes("link")) return theme.markdown.linkText
    if (looks.includes("italic")) return theme.markdown.emphasis
    return looks.includes("bold") ? theme.markdown.strong : undefined
  }
  return (
    <Show when={props.line.runs} fallback={props.line.text}>
      {(runs) => (
        <For each={runs()}>
          {(run) => (
            <span
              style={{
                fg: colour(run.looks),
                bold: run.looks.includes("bold"),
                underline: run.looks.includes("link"),
                strikethrough: run.looks.includes("struck"),
              }}
            >
              {run.text}
            </span>
          )}
        </For>
      )}
    </Show>
  )
}
