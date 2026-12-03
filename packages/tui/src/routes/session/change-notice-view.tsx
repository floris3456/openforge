import { For, Match, Show, Switch, createMemo, createSignal } from "solid-js"
import { TextAttributes, type BoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import type { SessionMessageInfo } from "@opencode/client"
import { ChangeNotice } from "@opencode/util/change-notice"
import { useTheme } from "../../context/theme"
import { INLINE_TOOL_ICON_WIDTH, InlineToolRow } from "./message-parts"
import { use } from "./render-context"

// openforge: a change of the chat's prompt, a tool or an instruction file, laid out by the transcript's verbosity
// (workspace spec change-notices). Low shows the line saying what changed; medium opens to the changed lines, red and
// green with the changed words marked; high adds the lines around them. The model's text is unchanged: this reads the
// stored text through the parser the web app shares.

/** The changes a notice's message holds, read once per message; undefined for a message that is no change notice. */
export function changeNotice(message: SessionMessageInfo) {
  const reminder = message.type === "synthetic" && message.metadata?.promptStart === true
  // Every system message is an instructions update; one mirrored live by the client lacks the projector's metadata.
  const update = message.type === "system"
  if (!reminder && !update) return undefined
  return ChangeNotice.parse(message.text, { id: message.id, metadata: message.metadata })
}

export function ChangeNoticeLine(props: { message: SessionMessageInfo; icon: string; notice: ChangeNotice.Notice }) {
  const ctx = use()
  const theme = useTheme()
  const renderer = useRenderer()
  const [hover, setHover] = createSignal(false)
  const open = () => ctx.noticeOpen(props.message.id) ?? ctx.verbosity() !== "low"
  // Low opens as medium.
  const level = (): ChangeNotice.Level => (ctx.verbosity() === "high" ? "high" : "medium")
  const summary = createMemo(() => ChangeNotice.summary(props.notice, ctx.directory()))
  let row: BoxRenderable | undefined
  return (
    <box ref={(value: BoxRenderable) => (row = value)} flexDirection="column">
      <InlineToolRow
        icon={props.icon}
        color={hover() ? theme.text.base : theme.text.muted}
        pending="Notice"
        complete={true}
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => {
          if (renderer.getSelection()?.getSelectedText()) return
          ctx.setNoticeOpen(props.message.id, !open(), row)
        }}
      >
        {summary()}
      </InlineToolRow>
      <Show when={open()}>
        <box paddingLeft={3 + INLINE_TOOL_ICON_WIDTH} paddingTop={1} flexDirection="column" gap={1}>
          <For each={props.notice.changes}>
            {(change) => (
              <box flexDirection="column">
                <text wrapMode="word">
                  <span style={{ fg: theme.text.base, bold: true }}>
                    {ChangeNotice.heading(change, ctx.directory())}
                  </span>
                  <Show when={ChangeNotice.stateLabel(change)}>
                    {(label) => <span style={{ fg: theme.text.muted }}> · {label()}</span>}
                  </Show>
                </text>
                <For each={ChangeNotice.visible(change, level())}>{(line) => <ChangeLine line={line} />}</For>
              </box>
            )}
          </For>
          <For each={props.notice.other}>
            {(text) => (
              <text fg={theme.text.muted} wrapMode="word">
                {text}
              </text>
            )}
          </For>
        </box>
      </Show>
    </box>
  )
}

/**
 * A line of a change: a removed or added line on the diff's colors with its sign, a line around them, a note, a gap
 * saying how many lines it skips.
 */
function ChangeLine(props: { line: ChangeNotice.Line }) {
  const theme = useTheme()
  return (
    <Switch>
      <Match when={props.line.type === "gap" && props.line}>
        {(gap) => (
          <text fg={theme.text.muted} wrapMode="word">
            ⋯ {ChangeNotice.gap(gap())}
          </text>
        )}
      </Match>
      <Match when={props.line.type === "note" && props.line}>
        {(note) => (
          <text fg={theme.text.muted} wrapMode="word">
            <span style={{ italic: true }}>{ChangeNotice.note(note())}</span>
          </text>
        )}
      </Match>
      <Match when={props.line.type !== "gap" && props.line.type !== "note" && props.line}>
        {(line) => {
          const side = () => (line().type === "context" ? undefined : (line().type as "added" | "removed"))
          return (
            <box flexDirection="row" backgroundColor={side() ? theme.diff.background[side()!] : undefined}>
              <text
                flexShrink={0}
                fg={side() ? theme.diff.text[side()!] : theme.text.muted}
                attributes={side() ? TextAttributes.BOLD : undefined}
              >
                {side() === "removed" ? "− " : side() === "added" ? "+ " : "  "}
              </text>
              <Show when={line().input} fallback={<Segments text={line().text} marks={line().marks} side={side()} />}>
                {/* A tool's input field that came or went, or the fields it takes. */}
                <Segments
                  text={side() ? `Input field \`${line().text}\`` : `Input: ${line().text}`}
                  marks={[]}
                  side={side()}
                />
              </Show>
            </box>
          )
        }}
      </Match>
    </Switch>
  )
}

/** A line's text with its markdown as the transcript renders it, and its changed words marked. */
function Segments(props: {
  text: string
  marks: ReadonlyArray<ChangeNotice.Mark>
  side: "added" | "removed" | undefined
}) {
  const ctx = use()
  const theme = useTheme()
  const segments = createMemo(() =>
    ChangeNotice.segments(props.text, props.marks).filter(
      (segment) => !segment.syntax || ctx.markdownMode() !== "rendered",
    ),
  )
  const color = (segment: ChangeNotice.Segment) => {
    if (segment.bullet) return theme.markdown.listItem
    if (segment.syntax) return theme.text.muted
    if (segment.code) return theme.markdown.code
    if (segment.link) return theme.markdown.linkText
    if (segment.bold) return theme.markdown.strong
    if (segment.italic) return theme.markdown.emphasis
    return theme.markdown.text
  }
  return (
    <text flexGrow={1} flexShrink={1} wrapMode="word">
      <For each={segments()}>
        {(segment) => (
          <span
            style={{
              fg: color(segment),
              bg: segment.mark && props.side ? theme.diff.word[props.side] : undefined,
              bold: segment.bold,
              italic: segment.italic,
              underline: segment.link,
            }}
          >
            {segment.bullet && ctx.markdownMode() === "rendered" ? "•" : segment.text}
          </span>
        )}
      </For>
    </text>
  )
}
