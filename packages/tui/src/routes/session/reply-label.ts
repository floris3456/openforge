import { TextAttributes, type MarkdownInlineHook, type MarkdownRenderable, type RGBA } from "@opentui/core"
import type { SessionMessageAssistant, SessionMessageAssistantText } from "@opencode/client"
import type { PersonReply } from "@opencode/schema/person-reply"
import { ReplyHeader } from "@opencode/util/reply-header"
import { createEffect, createMemo, on, type Accessor } from "solid-js"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"

// openforge (the workspace's spec `docs/specs/replies-to-person.md`): a reply without the header its first line opens
// with, and a top-level chat's label for the person in its place, in its kind's colour. Behind `replies_to_person`.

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

/** Returns a `<markdown>` ref, applied before `useFindHighlight()`, that draws the label in its kind's colour. */
export function useReplyLabel(label: Accessor<PersonReply.Kind | undefined>) {
  const theme = useTheme()
  const colour = (kind: PersonReply.Kind): RGBA => {
    if (kind === "done") return theme.text.feedback.success.base
    if (kind === "look") return theme.text.feedback.info.base
    if (kind === "decision") return theme.text.feedback.warning.base
    // The theme's second colour that stands for nothing in particular; opencode's purple.
    if (kind === "question") return (theme.categorical[1] ?? theme.categorical[0])[400]
    return theme.text.feedback.error.base
  }
  let markdown: MarkdownRenderable | undefined

  const paint: MarkdownInlineHook = (spans) => {
    const kind = label()
    const span = spans[0]
    if (!kind || !span?.text.startsWith(MARK)) return spans
    const end = MARK.length + ReplyHeader.LABELS[kind].length
    return [
      { ...span, text: span.text.slice(MARK.length, end), fg: colour(kind), attributes: TextAttributes.BOLD },
      { ...span, text: span.text.slice(end) },
      ...spans.slice(1),
    ].filter((item) => item.text !== "")
  }

  createEffect(
    on(
      () => label() && colour(label()!),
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
