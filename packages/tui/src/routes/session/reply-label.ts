import { TextAttributes, type MarkdownInlineHook, type MarkdownRenderable, type RGBA } from "@opentui/core"
import type { SessionMessageAssistant, SessionMessageAssistantText } from "@opencode/client"
import type { PersonReply } from "@opencode/schema/person-reply"
import { rgbToOklch, type ResolvedThemeTokens } from "@opencode/theme/tui"
import { ReplyHeader } from "@opencode/util/reply-header"
import { createEffect, createMemo, on, type Accessor } from "solid-js"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"

// openforge (the workspace's spec `docs/specs/replies-to-person.md`): a reply without the header its first line opens
// with, and its label in its kind's colour: a top-level chat's for the person, a subagent's for its parent. Behind
// `replies_to_person`.

/** The chat a reply stands in. */
export type ReplyChat = { readonly top: boolean }

// Marks the label's paragraph for the inline hook, which draws the label without it.
const MARK = "\u2060"
// A first line that makes a block of its own, such as a heading or a list: the label then stands above it.
const BLOCK = /^( {4}|\t|#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|~~~|\||<|\$\$|([-*_] ?){3,}$)/m

/** The chat for {@link replyShown}; undefined while the flag is off, when a reply shows as it was written. */
export function useReplyChat(sessionID: Accessor<string>) {
  const data = useData()
  return createMemo((): ReplyChat | undefined => {
    const session = data.session.get(sessionID())
    if (!session) return undefined
    // Before the flags are read a header may already be there to see: it is dropped until they say otherwise.
    const flags = data.location.flags.list(session.location)
    if (flags && flags.replies_to_person !== true) return undefined
    return { top: session.parentID === undefined }
  })
}

/** One text of a reply as it shows. Only the reply's first text with words can open with a header. */
export function replyShown(
  message: SessionMessageAssistant,
  part: SessionMessageAssistantText,
  chat: ReplyChat | undefined,
): { readonly label?: PersonReply.Kind; readonly text: string } {
  const first = message.content.find((item) => item.type === "text" && item.text.trim() !== "")
  if (!chat || first !== part) return { text: part.text.trim() }
  return ReplyHeader.shown(part.text, { top: chat.top, writing: message.time.completed === undefined })
}

/** The Markdown of a text as it shows, its label in front of the line. */
export function replyContent(shown: ReturnType<typeof replyShown>) {
  if (!shown.label) return shown.text
  const label = `${MARK}${ReplyHeader.LABELS[shown.label]}`
  if (!shown.text) return label
  return `${label}${BLOCK.test(shown.text.split("\n", 1)[0]!) ? "\n\n" : " "}${shown.text}`
}

type LabelTheme = Pick<ResolvedThemeTokens, "categorical"> & {
  readonly text: { readonly feedback: ResolvedThemeTokens["text"]["feedback"] }
}

/** A kind's colour by its meaning; a question's is the theme's categorical colour whose hue is furthest from the other four. */
export function replyColour(theme: LabelTheme, kind: PersonReply.Kind): RGBA {
  const feedback = theme.text.feedback
  if (kind === "done") return feedback.success.base
  if (kind === "look") return feedback.info.base
  if (kind === "decision") return feedback.warning.base
  if (kind === "blocked") return feedback.error.base
  const hue = (colour: RGBA) => rgbToOklch(colour.r, colour.g, colour.b).h
  const others = [feedback.success, feedback.info, feedback.warning, feedback.error].map((item) => hue(item.base))
  const apart = (colour: RGBA) =>
    Math.min(...others.map((other) => 180 - Math.abs(180 - Math.abs(hue(colour) - other))))
  return theme.categorical.map((scale) => scale[400]).reduce((best, next) => (apart(next) > apart(best) ? next : best))
}

/** Returns a `<markdown>` ref, applied before `useFindHighlight()`, that draws the label in its kind's colour. */
export function useReplyLabel(label: Accessor<PersonReply.Kind | undefined>) {
  const theme = useTheme()
  let markdown: MarkdownRenderable | undefined

  const paint: MarkdownInlineHook = (spans) => {
    const kind = label()
    const span = spans[0]
    if (!kind || !span?.text.startsWith(MARK)) return spans
    const end = MARK.length + ReplyHeader.LABELS[kind].length
    return [
      {
        ...span,
        text: span.text.slice(MARK.length, end),
        fg: replyColour(theme, kind),
        attributes: TextAttributes.BOLD,
      },
      { ...span, text: span.text.slice(end) },
      ...spans.slice(1),
    ].filter((item) => item.text !== "")
  }

  createEffect(
    on(
      () => label() && replyColour(theme, label()!),
      () => {
        if (markdown && !markdown.isDestroyed) markdown.rerunInlineHook((source) => source.includes(MARK))
      },
      { defer: true },
    ),
  )

  return (renderable: MarkdownRenderable) => {
    markdown = renderable
    const previous = renderable.inlineHook
    const filter = renderable.inlineHookFilter
    renderable.inlineHook = previous ? (spans, context) => previous(paint(spans, context), context) : paint
    renderable.inlineHookFilter = previous && !filter ? undefined : [...(filter ?? []), MARK]
  }
}
