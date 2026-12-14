import { createMemo, createSignal, For, type JSX, Match, Show, Switch } from "solid-js"
import { useRenderer } from "@opentui/solid"
import type { SessionMessageInfo } from "@opencode/client"
import { MemoryLines } from "@opencode/util/memory-lines"
import { useTheme } from "../../context/theme"
import { ChangeNoticeLine, changeNotice } from "./change-notice-view"
import { INLINE_TOOL_ICON_WIDTH, InlineToolRow } from "./message-parts"

// openforge: a notice line opens to what its message gave the chat (spec notice-view). Only the view reads the stored
// text; what the model gets is unchanged. The person's words and his rulings read as the dashboard labels them: his
// words, his decision (workspace spec decisions-in-memory); what his words answered and how they were read follow
// their text. An entry in CLIProxyPacer's short form (workspace spec standing-text) has only its id and that label.

/** The label of an entry of the person's own, in place of its author line's kind. */
const HIS: Partial<Record<MemoryLines.Kind, string>> = { words: "his words", decision: "his decision" }

/** The line of the board's news for the chat, which comes with a prompt's memory and is not memory (task a42h1j187wqc). */
const NEWS = "Board news"

type Block =
  | { readonly type: "entry"; readonly entry: MemoryLines.Entry }
  | { readonly type: "text"; readonly text: string; readonly muted: boolean }

/**
 * A notice's line, and below it, once clicked, its message's text: memory's entries one block each, a change of the
 * chat's prompt or instructions laid out by the transcript's verbosity.
 */
export function NoticeLine(props: {
  message: SessionMessageInfo
  icon: string
  description: string
  /** Shown after the line's text, such as an action of its own. */
  status?: JSX.Element
}) {
  const change = createMemo(() => changeNotice(props.message))
  return (
    <Show when={change()} fallback={<TextNoticeLine {...props} />}>
      {(notice) => <ChangeNoticeLine message={props.message} icon={props.icon} notice={notice()} />}
    </Show>
  )
}

function TextNoticeLine(props: {
  message: SessionMessageInfo
  icon: string
  description: string
  status?: JSX.Element
}) {
  const theme = useTheme()
  const renderer = useRenderer()
  const [expanded, setExpanded] = createSignal(false)
  const [hover, setHover] = createSignal(false)
  const description = () => (newsAlone(props.message) ? NEWS : props.description)
  const view = createMemo(() => noticeView(props.message, description()))
  const count = () => view()?.blocks.filter((block) => block.type === "entry").length ?? 0
  return (
    <>
      <InlineToolRow
        icon={props.icon}
        color={hover() && view() ? theme.text.base : theme.text.muted}
        pending="Notice"
        complete={true}
        status={props.status}
        onMouseOver={() => view() && setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => {
          if (!view() || renderer.getSelection()?.getSelectedText()) return
          setExpanded((value) => !value)
        }}
      >
        {description()}
        {count() ? ` · ${count()} ${count() === 1 ? "entry" : "entries"}` : ""}
      </InlineToolRow>
      <Show when={expanded() && view()}>
        {(open) => (
          <box paddingLeft={3 + INLINE_TOOL_ICON_WIDTH} flexDirection="column" gap={1}>
            <For each={open().blocks}>
              {(block) => (
                <Switch>
                  <Match when={block.type === "entry" && "author" in block.entry && block.entry}>
                    {(entry) => (
                      <box flexDirection="column">
                        <text wrapMode="word">
                          <span style={{ fg: theme.text.base }}>{entry().id}</span>
                          <Show
                            when={HIS[entry().kind]}
                            fallback={
                              <span style={{ fg: theme.text.muted }}>
                                {"  "}
                                {entry().author} · {entry().scope} · {entry().day}
                              </span>
                            }
                          >
                            {(label) => (
                              <>
                                <span style={{ fg: theme.text.base }}>
                                  {"  "}
                                  {label()}
                                </span>
                                <span style={{ fg: theme.text.muted }}>
                                  {" · "}
                                  of {entry().person}, noted as {entry().role}
                                  {entry().task ? `, in task ${entry().task}` : ""} · {entry().scope} · {entry().day}
                                </span>
                              </>
                            )}
                          </Show>
                        </text>
                        <text fg={theme.text.base} wrapMode="word">
                          {entry().text}
                        </text>
                        <Show when={entry().answering}>
                          {(answering) => (
                            <text fg={theme.text.muted} wrapMode="word">
                              answering "{answering()}"
                            </text>
                          )}
                        </Show>
                        <Show when={entry().found}>
                          {(found) => (
                            <text fg={theme.text.muted} wrapMode="word">
                              found in {found()}
                            </text>
                          )}
                        </Show>
                        <Show when={entry().read}>
                          {(read) => (
                            <text fg={theme.text.muted} wrapMode="word">
                              read as: {read()}
                            </text>
                          )}
                        </Show>
                        <Show when={entry().basis}>
                          {(basis) => (
                            <text fg={theme.text.muted} wrapMode="word">
                              basis: {basis()}
                            </text>
                          )}
                        </Show>
                      </box>
                    )}
                  </Match>
                  <Match when={block.type === "entry" && !("author" in block.entry) && block.entry}>
                    {(entry) => (
                      <box flexDirection="column">
                        <text wrapMode="word">
                          <span style={{ fg: theme.text.base }}>{entry().id}</span>
                          <Show when={entry().kind}>
                            {(kind) => (
                              <span style={{ fg: theme.text.base }}>
                                {"  "}
                                {HIS[kind()]}
                              </span>
                            )}
                          </Show>
                        </text>
                        <text fg={theme.text.base} wrapMode="word">
                          {entry().text}
                        </text>
                      </box>
                    )}
                  </Match>
                  <Match when={block.type === "text" && block}>
                    {(text) => (
                      <text fg={text().muted ? theme.text.muted : theme.text.base} wrapMode="word">
                        {text().text}
                      </text>
                    )}
                  </Match>
                </Switch>
              )}
            </For>
          </box>
        )}
      </Show>
    </>
  )
}

/**
 * What an open notice shows: its text without the `<system-reminder>` tags, laid out in blocks; `undefined` when the
 * text says no more than the line, which then does not open.
 */
function noticeView(message: SessionMessageInfo, description: string) {
  if (message.type !== "synthetic" && message.type !== "system") return
  const body = message.text
    .trim()
    .replace(/^<system-reminder>\s*/, "")
    .replace(/\s*<\/system-reminder>$/, "")
    .trim()
  if (!body || body === description.trim()) return
  const memory =
    message.metadata?.memory !== undefined || (message.metadata?.memoryPrompt !== undefined && !newsAlone(message))
  if (!memory) return { blocks: [{ type: "text", text: body, muted: false }] satisfies Block[] }
  // Lines that are not entries stay together, in their order, between the entries.
  const blocks = MemoryLines.lines(body).reduce<Block[]>((list, line) => {
    const last = list.at(-1)
    if (line.type === "entry") return [...list, { type: "entry", entry: line.entry }]
    if (last?.type === "text") return [...list.slice(0, -1), { ...last, text: `${last.text}\n${line.text}` }]
    return [...list, { type: "text", text: line.text, muted: true }]
  }, [])
  return { blocks }
}

/**
 * Whether a prompt's message holds the board's news alone: one without entries, stored under memory's line before the
 * news had a notice of its own.
 */
function newsAlone(message: SessionMessageInfo) {
  if (message.type !== "synthetic") return false
  const prompt = message.metadata?.memoryPrompt
  const entries = typeof prompt === "object" && prompt !== null && !Array.isArray(prompt) ? prompt.entries : undefined
  return Array.isArray(entries) && entries.length === 0
}
