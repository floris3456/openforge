import type { PacerNotice, PacerPromptChange } from "@opencode/client"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { createMemo, createSignal, For, Show } from "solid-js"
import { Keymap } from "../context/keymap"
import type { Pacer } from "../context/pacer"
import { useTheme } from "../context/theme"
import { DIALOG_INSET, DialogHeader, DialogLayout, dialogWidth, useDialog, type DialogContext } from "../ui/dialog"
import { errorMessage } from "../util/error"
import { cut } from "../review/parts"
import { noticeSubject, noticeTitle, promptChangeLines } from "./format"
import { useMuted } from "./muted"

// What an opened cache notice is about (spec cliproxypacer-cache-notices, section 3), over the chat it came from: what was
// lost, why, and what changed in the request's prompt.

/** The dialog's rows around the prompt's items: padding, title, subject, what is over them, the footer and the gaps. */
const FRAME = 11

export function openNotice(dialog: DialogContext, pacer: Pacer, notice: PacerNotice) {
  dialog.replace(() => <DialogNotice pacer={pacer} notice={notice} />, undefined, { size: "large" })
}

function DialogNotice(props: { pacer: Pacer; notice: PacerNotice }) {
  const theme = useTheme().surface("dialog")
  const dialog = useDialog()
  const dimensions = useTerminalDimensions()
  const muted = useMuted()
  const [read, setRead] = createSignal<PacerPromptChange | null | { readonly failed: string }>()
  const [top, setTop] = createSignal(0)
  props.pacer.prompt(props.notice.requestID).then(setRead, (error: unknown) => setRead({ failed: errorMessage(error) }))

  const lines = createMemo(() => {
    const answer = read()
    const said = (text: string) => ({
      head: [
        { text: props.notice.cause, tone: "warning" as const },
        { text, tone: "muted" as const },
      ],
      items: [],
    })
    if (answer === undefined) return said("Reading what changed…")
    if (answer === null) return said("CLIProxyPacer has no record of this request")
    if ("failed" in answer) return said(`What changed couldn't be read: ${answer.failed}`)
    return promptChangeLines(answer)
  })
  const rows = () => Math.max(1, Math.floor(dimensions().height * 0.75) - FRAME)
  const width = () => Math.min(dialogWidth("large"), dimensions().width - 2) - 2 * DIALOG_INSET
  const scroll = (delta: number) => {
    setTop((value) => Math.max(0, Math.min(value + delta, lines().items.length - rows())))
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      {
        id: "pacer.notice.mute",
        title: "Mute or unmute the model's cache notices",
        group: "Dialog",
        run() {
          if (props.notice.provider) void muted.toggle(props.notice, true)
        },
      },
      // The dialog's own Escape first clears a selection, which the click on the card leaves.
      { bind: "escape", title: "Close", group: "Dialog", run: () => dialog.clear() },
      { bind: "up", title: "Scroll up", group: "Dialog", run: () => scroll(-1) },
      { bind: "down", title: "Scroll down", group: "Dialog", run: () => scroll(1) },
      { bind: "pageup", title: "Page up", group: "Dialog", run: () => scroll(-rows()) },
      { bind: "pagedown", title: "Page down", group: "Dialog", run: () => scroll(rows()) },
    ],
  }))

  const ink = (tone: "base" | "muted" | "warning" | "error") =>
    tone === "warning"
      ? theme.text.feedback.warning.base
      : tone === "error"
        ? theme.text.feedback.error.base
        : tone === "muted"
          ? theme.text.muted
          : theme.text.base
  return (
    <DialogLayout
      header={<DialogHeader title={noticeTitle(props.notice)} />}
      footer={{
        actions: {
          secondary: [
            { title: "back", key: "esc", onTrigger: () => dialog.clear() },
            ...(lines().items.length > rows() ? [{ title: "scroll", key: "↑/↓" }] : []),
          ],
          primary: props.notice.provider
            ? [{ title: muted.muted(props.notice) ? "unmute model" : "mute model", command: "pacer.notice.mute" }]
            : [],
        },
      }}
    >
      <text fg={theme.text.muted} wrapMode="none" truncate>
        {noticeSubject(props.notice)}
      </text>
      <For each={lines().head}>
        {(line) => (
          <text fg={ink(line.tone)} wrapMode="word">
            {line.text}
          </text>
        )}
      </For>
      <Show when={lines().items.length > 0}>
        <box paddingTop={1}>
          <For each={lines().items.slice(top(), top() + rows())}>
            {(line) => (
              <text fg={ink(line.tone)} wrapMode="none">
                {cut(line.text, width())}
              </text>
            )}
          </For>
        </box>
      </Show>
    </DialogLayout>
  )
}
