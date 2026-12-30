import { createMemo, createSignal, Match, Show, Switch } from "solid-js"
import { RGBA, TextAttributes, type MouseEvent } from "@opentui/core"
import { useRenderer, type JSX } from "@opentui/solid"
import type {
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
} from "@opencode/client"
import { viewerMedia, type MediaItem } from "../../component/media/model"
import { MediaStrip } from "../../component/media/strip"
import { useTranscriptMedia } from "../../config/flag"
import { Spinner } from "../../component/spinner"
import { useMedia } from "../../context/media"
import { createSyntaxStyleMemo, useTheme, useThemes } from "../../context/theme"
import { reasoningSummary } from "../../context/thinking"
import { usePlugin } from "../../plugin/context"
import { SplitBorder } from "../../ui/border"
import { runTime } from "../../component/run-timer"
import { reasoningContent, useThoughtRuns, useThoughtSince } from "./thoughts"
import { inPart } from "./gallery"
import { use } from "./render-context"
import { generateThinkingSyntax } from "./thinking-syntax"
import { canonicalToolName } from "../../util/tool-display"
import { WEB_TOOLS } from "../../pacer/web-tools"
import { useSessionLinks } from "../../ui/session-link"
import { useInlineMath } from "../../ui/inline-math"
import { useFindHighlight } from "./find-view"
import { ReplyHeader } from "@opencode/util/reply-header"
import { ReplyHeaderBar, replyShown, useReplyChat } from "./reply-header"
import { ReplyMarkdown } from "../../image/reply-markdown"
import { plainMadeUpLinks } from "../../ui/made-up-link"

export const INLINE_TOOL_ICON_WIDTH = 2

const toolDisplays = new Set([
  "enter",
  "leave",
  "shell",
  "glob",
  "read",
  "grep",
  "webfetch",
  "websearch",
  "write",
  "edit",
  "subagent",
  "execute",
  "patch",
  "todowrite",
  "skill",
  ...WEB_TOOLS,
])

export function toolDisplay(tool: string) {
  const normalized = canonicalToolName(tool)
  return toolDisplays.has(normalized) ? normalized : "generic"
}

export function ReasoningPart(props: {
  last: boolean
  part: SessionMessageAssistantReasoning
  message: SessionMessageAssistant
}) {
  const theme = useTheme()
  const ctx = use()
  // Collapsed by default in hide mode: a single line throughout, so the
  // layout never shifts. Click to open the full markdown block, click to close.
  const [expanded, setExpanded] = createSignal(false)

  const content = createMemo(() => reasoningContent(props.part))
  const runs = useThoughtRuns(() => ctx.sessionID)
  const isDone = createMemo(() => !runs(props.part, props.message))
  const since = useThoughtSince(() => ctx.sessionID)
  const inMinimal = createMemo(() => ctx.thinkingMode() === "hide")
  const duration = createMemo(() => {
    const { created, completed } = props.part.time ?? {}
    return created === undefined || completed === undefined ? undefined : completed - created
  })
  const summary = createMemo(() => reasoningSummary(content()))
  const toggle = () => {
    if (!inMinimal() || !content()) return
    setExpanded((prev) => !prev)
  }

  return (
    <Show when={content() || !isDone() || duration() !== undefined}>
      <box paddingLeft={3} flexDirection="column" flexShrink={0}>
        <box
          border={!inMinimal() || expanded() ? ["left"] : undefined}
          customBorderChars={SplitBorder.customBorderChars}
          borderColor={theme.decrease(theme.background.base)}
          paddingLeft={!inMinimal() || expanded() ? 1 : 0}
        >
          <box onMouseUp={toggle}>
            <ReasoningHeader
              toggleable={inMinimal() && content() !== ""}
              open={!inMinimal() || expanded()}
              done={isDone()}
              title={inMinimal() && !expanded() ? summary().title : null}
              since={since(props.part, props.message)}
              duration={duration()}
            />
          </box>
        </box>
        <Show when={content() && (!inMinimal() || expanded())}>
          <box marginTop={1}>
            <box
              border={["left"]}
              customBorderChars={SplitBorder.customBorderChars}
              borderColor={theme.decrease(theme.background.base)}
              paddingLeft={inMinimal() ? 3 : 1}
            >
              <ReasoningBody content={content()} streaming={!isDone()} sourceStreaming={true} />
            </box>
          </box>
        </Show>
      </box>
    </Show>
  )
}

/**
 * Reasoning in the reasoning colors. Rendered mode draws it with OpenTUI's native Markdown, as answers are drawn, so
 * none of it goes to the highlighter; source mode keeps the highlighted Markdown source.
 */
export function ReasoningBody(props: { content: string; streaming: boolean; sourceStreaming: boolean }) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const renderer = useRenderer()
  const thinkingSyntax = createSyntaxStyleMemo(() =>
    generateThinkingSyntax(syntax(), theme.text.muted, renderer.nativeScene),
  )
  return (
    <Show
      when={ctx.markdownMode() === "rendered"}
      fallback={
        <code
          filetype="markdown"
          drawUnstyledText={false}
          streaming={props.sourceStreaming}
          syntaxStyle={thinkingSyntax()}
          content={props.content}
          conceal={false}
          fg={theme.text.muted}
        />
      }
    >
      <markdown
        ref={plainMadeUpLinks}
        streaming={props.streaming}
        syntaxStyle={thinkingSyntax()}
        content={props.content}
        tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
        conceal={true}
        fg={theme.text.muted}
      />
    </Show>
  )
}

/** openforge: a thought that goes on: its time counts up from `since`, and only that and the spinner draw again. */
export function RunningThought(props: { title: string | null; since?: number; color?: RGBA }) {
  return (
    <box flexDirection="row">
      <Spinner color={props.color}>{props.title ? "Thinking: " + props.title : "Thinking"}</Spinner>
      <Show when={props.since !== undefined}>
        <text fg={props.color} flexShrink={0}>
          {" · "}
        </text>
        <run_timer start={props.since} fg={props.color} />
      </Show>
    </box>
  )
}

function ReasoningHeader(props: {
  toggleable: boolean
  open: boolean
  done: boolean
  title: string | null
  /** When it began, which its running time counts from. */
  since?: number
  /** How long it took; undefined while it runs, and when nobody saw its end. */
  duration?: number
}) {
  const theme = useTheme()
  const fg = () =>
    props.open
      ? RGBA.fromValues(
          theme.text.feedback.warning.base.r,
          theme.text.feedback.warning.base.g,
          theme.text.feedback.warning.base.b,
          0.6,
        )
      : theme.text.feedback.warning.base

  return (
    <Switch>
      <Match when={!props.done}>
        <RunningThought title={props.title} since={props.since} color={fg()} />
      </Match>
      <Match when={true}>
        <text fg={fg()} wrapMode="none">
          <Show when={props.toggleable}>
            <span>{props.open ? "- " : "+ "}</span>
          </Show>
          <span>Thought</span>
          <Show when={props.title || props.duration !== undefined}>
            <span>: </span>
          </Show>
          <Show when={props.title}>
            <span>{props.title}</span>
          </Show>
          <Show when={props.duration !== undefined}>
            <span>
              {props.title ? " · " : ""}
              {runTime(props.duration ?? 0)}
            </span>
          </Show>
        </text>
      </Match>
    </Switch>
  )
}

export function TextPart(props: {
  last: boolean
  part: SessionMessageAssistantText
  partID: string
  message: SessionMessageAssistant
}) {
  const ctx = use()
  const theme = useTheme()
  const { currentSyntax: syntax } = useThemes()
  const plugins = usePlugin()
  const links = useSessionLinks(() => props.message.time.completed === undefined)
  const math = useInlineMath()
  const chat = useReplyChat(() => ctx.sessionID)
  const shown = createMemo(() => replyShown(props.message, props.part, chat()))
  const titled = createMemo(() => (shown().label ? ReplyHeader.titled(shown().text) : undefined))
  const content = () => titled()?.text ?? shown().text
  const find = useFindHighlight(() => ({ messageID: props.message.id, partID: props.partID, text: content() }))
  return (
    <Show when={content() || shown().label}>
      <Show when={shown().label}>
        {(kind) => <ReplyHeaderBar {...props} kind={kind()} title={titled()?.title} spaced={content() !== ""} />}
      </Show>
      <box paddingLeft={3} flexShrink={0} visible={content() !== ""}>
        {/* Configure custom nodes before parsing; apply content before streaming so completion keeps the final tokens. */}
        <ReplyMarkdown
          directory={ctx.directory()}
          ref={(renderable) => {
            links(renderable)
            math(renderable)
            find(renderable)
          }}
          syntaxStyle={syntax()}
          renderBlock={plugins.markdown()}
          content={content()}
          streaming={props.message.time.completed === undefined}
          tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
          conceal={ctx.markdownMode() === "rendered"}
          fg={theme.markdown.text}
          bg={theme.background.base}
        />
      </box>
      <SessionMedia match={inPart(props.message.id, props.partID)} />
    </Show>
  )
}

// The gallery items `match` selects. A tile opens the viewer over the whole session's gallery at that item, while the
// transcript shows media.
export function SessionMedia(props: { match: (item: MediaItem) => boolean; paddingLeft?: number }) {
  const ctx = use()
  const media = useMedia()
  const gallery = () => ctx.media?.() ?? []
  const transcriptMedia = useTranscriptMedia()
  const items = createMemo(() => (transcriptMedia() ? gallery().filter(props.match) : []))
  const paddingLeft = () => props.paddingLeft ?? 3

  return (
    <Show when={items().length > 0}>
      <box flexShrink={0} paddingTop={1} paddingLeft={paddingLeft()} paddingRight={2} paddingBottom={1}>
        <MediaStrip
          items={items()}
          // The left border of a user message takes one more cell.
          width={ctx.width - paddingLeft() - 3}
          height={Math.max(4, Math.min(8, Math.floor(ctx.terminal.height / 4)))}
          onOpen={(index) => {
            const view = viewerMedia(gallery(), items()[index])
            media.openViewer(view.items, view.index)
          }}
        />
      </box>
    </Show>
  )
}

export function InlineToolRow(props: {
  icon: string
  iconColor?: RGBA
  color?: RGBA
  errorColor?: RGBA
  failed?: boolean
  denied?: boolean
  error?: string
  errorExpanded?: boolean
  complete: unknown
  pending: string
  failure?: string
  spinner?: boolean
  /** openforge: what a row still at work shows instead of `pending`. */
  running?: JSX.Element
  status?: JSX.Element
  /** The machine a call ran on inside a folder there, shown before it (workspace spec enter-remote-folder, section 8). */
  tag?: string
  children: JSX.Element
  onMouseOver?: () => void
  onMouseOut?: () => void
  onMouseUp?: (event: MouseEvent) => void
}) {
  const body = () => (
    <Switch>
      <Match when={props.spinner}>
        <Show when={props.status} fallback={<Spinner color={props.color} children={props.children} />}>
          {(status) => (
            <box flexDirection="row" gap={1}>
              <Spinner color={props.color} />
              <InlineToolLabel color={props.color} status={status()}>
                {props.children}
              </InlineToolLabel>
            </box>
          )}
        </Show>
      </Match>
      <Match when={true}>
        <Show
          fallback={props.running ?? <Spinner color={props.color}>{props.pending}</Spinner>}
          when={props.complete || props.failed}
        >
          <box flexDirection="row">
            <text
              width={INLINE_TOOL_ICON_WIDTH}
              fg={props.failed ? props.errorColor : (props.iconColor ?? props.color)}
              attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
            >
              {props.icon}
            </text>
            <Show
              when={props.status}
              fallback={
                <text
                  flexGrow={1}
                  fg={props.failed ? props.errorColor : props.color}
                  attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
                >
                  {props.failed && !props.complete ? (props.failure ?? props.children) : props.children}
                </text>
              }
            >
              {(status) => (
                <InlineToolLabel
                  color={props.failed ? props.errorColor : props.color}
                  denied={props.denied}
                  status={status()}
                >
                  {props.failed && !props.complete ? (props.failure ?? props.children) : props.children}
                </InlineToolLabel>
              )}
            </Show>
          </box>
        </Show>
      </Match>
    </Switch>
  )
  return (
    <box paddingLeft={3} onMouseOver={props.onMouseOver} onMouseOut={props.onMouseOut} onMouseUp={props.onMouseUp}>
      <Show when={props.tag} fallback={body()}>
        {(tag) => (
          <box flexDirection="row" gap={1}>
            <ToolTag machine={tag()} />
            <box flexGrow={1} minWidth={0}>
              {body()}
            </box>
          </box>
        )}
      </Show>
      <Show when={props.failed && props.errorExpanded}>
        <box paddingLeft={INLINE_TOOL_ICON_WIDTH}>
          <text fg={props.errorColor}>{props.error}</text>
        </box>
      </Show>
    </box>
  )
}

/** The small tag of a tool call made inside a folder on a machine: the machine's name. */
export function ToolTag(props: { machine: string; background?: RGBA }) {
  const theme = useTheme()
  return (
    <text flexShrink={0} bg={theme.decrease(props.background ?? theme.background.base)} fg={theme.text.muted}>
      {` ${props.machine} `}
    </text>
  )
}

function InlineToolLabel(props: { color?: RGBA; denied?: boolean; status: JSX.Element; children: JSX.Element }) {
  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={1} flexGrow={1}>
      <text
        maxWidth="100%"
        flexShrink={0}
        fg={props.color}
        attributes={props.denied ? TextAttributes.STRIKETHROUGH : undefined}
      >
        {props.children}
      </text>
      {props.status}
    </box>
  )
}
