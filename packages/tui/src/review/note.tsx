import type { PacerReview } from "@opencode/client"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createMemo } from "solid-js"
import { useTheme, useThemes } from "../context/theme"
import { useSessionLinks } from "../ui/session-link"
import { ago } from "./parts"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, "Change 2026-12-25"): the panel of a review with
// nothing attached, what the person judges it by, as the dashboard shows it: the summary for him, the notes written on it,
// the newest first, and what it asked for.

/** The panel's words as Markdown. */
export function noteWords(read: PacerReview, now: number) {
  const { notes = [], description } = read.unattached ?? {}
  const said = (note: (typeof notes)[number]) => `*${note.by ?? "You"}, ${ago(note.at, now)}*\n\n${note.text}`
  const [last, ...before] = notes
  return [
    ...(read.summary ? [read.summary] : []),
    ...(last ? [said(last)] : []),
    ...(description ? [`## What it asked for\n\n${description}`] : []),
    ...(before.length > 0 ? ["## Before", ...before.map(said)] : []),
  ].join("\n\n")
}

export function NotePane(props: {
  readonly review: PacerReview
  readonly now: number
  readonly onScroll: (scroll: ScrollBoxRenderable) => void
}) {
  const theme = useTheme().surface("dialog")
  const syntax = useThemes().currentSyntax
  const words = createMemo(() => noteWords(props.review, props.now))
  return (
    <scrollbox ref={props.onScroll} flexGrow={1} padding={1} scrollbarOptions={{ visible: false }}>
      <markdown
        ref={useSessionLinks()}
        syntaxStyle={syntax()}
        content={words() || "It says nothing of what was done."}
        conceal
        tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
        fg={theme.markdown.text}
      />
    </scrollbox>
  )
}
