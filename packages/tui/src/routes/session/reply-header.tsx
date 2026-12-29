import { RGBA, TextAttributes, type MarkdownInlineHook, type MarkdownRenderable } from "@opentui/core"
import type { SessionMessageAssistant, SessionMessageAssistantText } from "@opencode/client"
import { contrast } from "@opencode/theme/tui"
import { ReplyHeader } from "@opencode/util/reply-header"
import { createEffect, createMemo, on, Show, type Accessor } from "solid-js"
import { useData } from "../../context/data"
import { useThemes } from "../../context/theme"
import { ReplyMarkdown } from "../../image/reply-markdown"
import { EmptyBorder } from "../../ui/border"
import { useInlineMath } from "../../ui/inline-math"
import { useSessionLinks } from "../../ui/session-link"
import { useFindHighlight } from "./find-view"
import { use } from "./render-context"

// openforge (the workspace's spec `docs/specs/replies-to-person.md`): a reply without the marker its first line opens
// with, and in its place a header in its kind's colour, with its symbol, the kind in words and the outcome as its title:
// a top-level chat's for the person, a subagent's for its parent. Behind `replies_to_person`.

/** The chat a reply stands in. */
export type ReplyChat = { readonly top: boolean }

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
): { readonly label?: ReplyHeader.Label; readonly text: string } {
  const first = message.content.find((item) => item.type === "text" && item.text.trim() !== "")
  if (!chat || first !== part) return { text: part.text.trim() }
  return ReplyHeader.shown(part.text, { top: chat.top, writing: message.time.completed === undefined })
}

/** Each kind's colour, whatever the theme: the ones the phone app draws it in, on a dark and on a light ground. */
export const REPLY_COLOURS: Record<"dark" | "light", Record<ReplyHeader.Label, RGBA>> = {
  dark: {
    done: RGBA.fromHex("#9ee77a"),
    look: RGBA.fromHex("#7699fe"),
    decision: RGBA.fromHex("#f5a742"),
    question: RGBA.fromHex("#a383e2"),
    blocked: RGBA.fromHex("#ef6c6c"),
  },
  light: {
    done: RGBA.fromHex("#62ec62"),
    look: RGBA.fromHex("#6c8ffe"),
    decision: RGBA.fromHex("#d68c27"),
    question: RGBA.fromHex("#9d78df"),
    blocked: RGBA.fromHex("#ec6262"),
  },
}

/** A kind's colour as the theme's ground has it, for a list that names the kind in a word. */
export function useReplyColour() {
  const themes = useThemes()
  return (kind: ReplyHeader.Label) => REPLY_COLOURS[themes.mode()][kind]
}

const BLACK = RGBA.fromInts(0, 0, 0)
const WHITE = RGBA.fromInts(255, 255, 255)

/** What is written on a kind's colour. */
export const replyInk = (colour: RGBA) => (contrast(BLACK, colour) >= contrast(WHITE, colour) ? BLACK : WHITE)

/** The find part of a header's title: a text of its own beside the reply's under it. */
export const titlePart = (partID: string) => `${partID}/title`

/**
 * Returns a `<markdown>` ref, applied before `useFindHighlight()`, that writes a header's title in one colour: a link or
 * code keeps its place and its click, not a colour nobody could read there.
 */
function useReplyInk(ink: Accessor<RGBA>) {
  let markdown: MarkdownRenderable | undefined
  const write: MarkdownInlineHook = (spans) =>
    spans.map((span) => ({
      ...span,
      fg: ink(),
      bg: undefined,
      attributes: (span.attributes ?? 0) | TextAttributes.BOLD,
    }))
  createEffect(
    on(
      () => ink().toString(),
      () => {
        if (markdown && !markdown.isDestroyed) markdown.rerunInlineHook(() => true)
      },
      { defer: true },
    ),
  )
  return (renderable: MarkdownRenderable) => {
    markdown = renderable
    const previous = renderable.inlineHook
    renderable.inlineHook = previous ? (spans, context) => write(previous(spans, context), context) : write
    renderable.inlineHookFilter = undefined
  }
}

/**
 * The header, as wide as the reply under it, half a row taller than its words above and below, with the reply's links in
 * its title.
 */
export function ReplyHeaderBar(props: {
  kind: ReplyHeader.Label
  title: string | undefined
  /** The reply goes on under it. */
  spaced: boolean
  partID: string
  message: SessionMessageAssistant
}) {
  const ctx = use()
  const { currentSyntax: syntax, mode } = useThemes()
  const links = useSessionLinks()
  const math = useInlineMath()
  const colour = () => REPLY_COLOURS[mode()][props.kind]
  const ink = () => replyInk(colour())
  const written = useReplyInk(ink)
  const find = useFindHighlight(() => ({
    messageID: props.message.id,
    partID: titlePart(props.partID),
    text: props.title ?? "",
  }))
  const edge = (side: "top" | "bottom", character: string) => (
    <box
      height={1}
      flexShrink={0}
      border={[side]}
      borderColor={colour()}
      customBorderChars={{ ...EmptyBorder, horizontal: character }}
    />
  )
  return (
    <box flexShrink={0} marginLeft={1} marginBottom={props.spaced ? 1 : 0}>
      {edge("top", "▄")}
      <box flexDirection="row" flexShrink={0} backgroundColor={colour()} paddingLeft={2} paddingRight={2} gap={3}>
        <text fg={ink()} attributes={TextAttributes.BOLD} flexShrink={0} wrapMode="none">
          {`${ReplyHeader.SYMBOLS[props.kind]}  ${ReplyHeader.LABELS[props.kind].toUpperCase()}`}
        </text>
        <box flexGrow={1} flexShrink={1}>
          <Show when={props.title}>
            {(title) => (
              <ReplyMarkdown
                directory={ctx.directory()}
                ref={(renderable) => {
                  links(renderable)
                  math(renderable)
                  written(renderable)
                  find(renderable)
                }}
                syntaxStyle={syntax()}
                content={title()}
                streaming={props.message.time.completed === undefined}
                conceal={ctx.markdownMode() === "rendered"}
                fg={ink()}
                bg={colour()}
              />
            )}
          </Show>
        </box>
      </box>
      {edge("bottom", "▀")}
    </box>
  )
}
