import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import type { SessionMessageInfo } from "@opencode/client"
import { SessionSnooze } from "@opencode/schema/session-snooze"
import { useClient } from "../../context/client"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import { type DialogContext, useDialog } from "../../ui/dialog"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { DialogSelect } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"

// openforge (workspace spec `docs/specs/check-snooze.md`): a check openforge adds at the end of a turn, whose message
// asks for it, gets a snooze: a label on its line, a command, and a line in the sidebar while it holds.

/** A check of the chat that can be snoozed: its `metadata.source` and the description its line shows. */
export type Check = { readonly source: string; readonly description: string }

/** The check a message is, when it asks for the snooze. */
export function checkOf(message: SessionMessageInfo): Check | undefined {
  if (message.type !== "synthetic") return
  const source = SessionSnooze.snoozable(message.metadata)
  return source === undefined ? undefined : { source, description: message.description ?? source }
}

/** The time now, moving every 15 seconds so a snooze that runs out goes away. */
function useNow() {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 15_000)
  onCleanup(() => clearInterval(timer))
  return now
}

/** The chat's snoozes that hold now, each with the check it holds off. */
export function useSnoozes(sessionID: () => string) {
  const data = useData()
  const now = useNow()
  return createMemo(() => {
    const metadata = data.session.get(sessionID())?.metadata
    const held = Object.entries(SessionSnooze.all(metadata)).filter(([, until]) => until > now())
    if (held.length === 0) return []
    const checks = data.session.message.list(sessionID()).flatMap((message) => checkOf(message) ?? [])
    return held.map(([source, until]) => ({
      source,
      until,
      description: checks.findLast((check) => check.source === source)?.description ?? source,
    }))
  })
}

/** What the label at the end of a check's line says: `snooze`, or until when it is snoozed. */
export function SnoozeLabel(props: { sessionID: string; check: Check }) {
  const theme = useTheme()
  const dialog = useDialog()
  const data = useData()
  const now = useNow()
  const [hover, setHover] = createSignal(false)
  const until = () => SessionSnooze.until(data.session.get(props.sessionID)?.metadata, props.check.source, now())
  return (
    <text
      flexShrink={0}
      fg={hover() ? theme.text.base : theme.text.muted}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={(event) => {
        // The rest of the line opens the whole text; the label opens the snooze.
        event.stopPropagation()
        DialogSnooze.show(dialog, props.sessionID, props.check)
      }}
    >
      {(() => {
        const time = until()
        return time === undefined ? "· snooze" : `· snoozed until ${SessionSnooze.when(time, now())}`
      })()}
    </text>
  )
}

/** The sidebar's lines for the checks snoozed in the chat; a click opens the snooze. */
export function SnoozeLines(props: { sessionID: string }) {
  const theme = useTheme()
  const dialog = useDialog()
  const snoozes = useSnoozes(() => props.sessionID)
  return (
    <For each={snoozes()}>
      {(snooze) => (
        <text
          fg={theme.text.muted}
          onMouseUp={() => DialogSnooze.show(dialog, props.sessionID, snooze)}
          wrapMode="word"
        >
          {snooze.description} snoozed until {SessionSnooze.when(snooze.until, Date.now())}
        </text>
      )}
    </For>
  )
}

type Choice =
  | { readonly type: "end" }
  | { readonly type: "for"; readonly duration: number }
  | { readonly type: "custom" }

/** The choices: End snooze first while one holds, the presets, and a typed time. */
export function DialogSnooze(props: { sessionID: string; check: Check }) {
  const dialog = useDialog()
  const data = useData()
  const snooze = useSnooze()
  const until = () => SessionSnooze.until(data.session.get(props.sessionID)?.metadata, props.check.source, Date.now())
  const options = () => [
    ...(until() === undefined
      ? []
      : [
          {
            title: "End snooze",
            value: { type: "end" } as Choice,
            description: `snoozed until ${SessionSnooze.when(until()!, Date.now())}`,
          },
        ]),
    ...SessionSnooze.presets.map((preset) => ({
      title: preset.label,
      value: { type: "for", duration: preset.duration } as Choice,
    })),
    { title: "Custom…", value: { type: "custom" } as Choice, description: "90m, 3h, 2d" },
  ]
  return (
    <DialogSelect
      title={`Snooze ${props.check.description}`}
      options={options()}
      skipFilter={true}
      renderFilter={false}
      onSelect={(option) => {
        const choice = option.value
        if (choice.type === "custom") return DialogSnoozeCustom.show(dialog, props.sessionID, props.check)
        snooze(props.sessionID, props.check.source, choice.type === "end" ? null : Date.now() + choice.duration)
      }}
      onCancel={() => dialog.clear()}
    />
  )
}

DialogSnooze.show = (dialog: DialogContext, sessionID: string, check: Check) =>
  dialog.replace(() => <DialogSnooze sessionID={sessionID} check={check} />)

/** The typed time: a bad entry keeps the field open with the hint and saves nothing. */
export function DialogSnoozeCustom(props: { sessionID: string; check: Check }) {
  const dialog = useDialog()
  const theme = useTheme()
  const snooze = useSnooze()
  const [wrong, setWrong] = createSignal(false)
  return (
    <DialogPrompt
      title={`Snooze ${props.check.description} for`}
      placeholder="90m, 3h or 2d"
      description={() => (
        <Show when={wrong()} fallback={<text fg={theme.text.muted}>Minutes, hours or days, up to 30 days</text>}>
          <text fg={theme.text.feedback.error.base}>{SessionSnooze.hint}</text>
        </Show>
      )}
      onConfirm={(value) => {
        const duration = SessionSnooze.parse(value)
        if (duration === undefined) return setWrong(true)
        snooze(props.sessionID, props.check.source, Date.now() + duration)
      }}
      onCancel={() => dialog.clear()}
    />
  )
}

DialogSnoozeCustom.show = (dialog: DialogContext, sessionID: string, check: Check) =>
  dialog.replace(() => <DialogSnoozeCustom sessionID={sessionID} check={check} />)

/** Sets or ends a check's snooze, then closes the dialog; a failure is a toast and leaves it open. */
function useSnooze() {
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()
  return (sessionID: string, source: string, until: number | null) =>
    void client.api.experimental.session
      .snooze({ sessionID, source, until })
      .then(() => dialog.clear())
      .catch((error) => toast.show({ message: `Failed to snooze: ${errorMessage(error)}`, variant: "error" }))
}
