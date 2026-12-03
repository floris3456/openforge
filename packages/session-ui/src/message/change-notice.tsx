import type { SessionMessageInfo } from "@opencode/client/promise"
import { useI18n } from "@opencode/ui/context/i18n"
import { ChangeNotice } from "@opencode/util/change-notice"
import { For, Match, Show, Switch, createMemo } from "solid-js"
import "./change-notice.css"

// openforge: a change of the chat's prompt, a tool or an instruction file, laid out as the TUI lays it out at medium
// (workspace spec change-notices): the changed lines in red and green under a heading each, the changed words marked,
// markdown rendered. The web app has no verbosity setting. The model's text is unchanged: this reads the stored text
// through the parser the TUI shares.

/** The changes a notice's message holds, read once per message; undefined for a message that is no change notice. */
export function changeNotice(message: SessionMessageInfo | undefined, root: string | undefined) {
  if (!message) return undefined

  const reminder = message.type === "synthetic" && message.metadata?.promptStart === true
  // Every system message is an instructions update; one mirrored live by the client lacks the projector's metadata.
  const update = message.type === "system"

  if (!reminder && !update) return undefined

  return ChangeNotice.parse(message.text, { id: message.id, metadata: message.metadata, root })
}

const ITEM_STATE = {
  changed: undefined,
  rewritten: undefined,
  added: "ui.sessionTimeline.changeNotice.item.new",
  coming: "ui.sessionTimeline.changeNotice.item.new",
  removed: "ui.sessionTimeline.changeNotice.item.gone",
} as const

const FILE_STATE = {
  changed: "ui.sessionTimeline.changeNotice.file.changed",
  rewritten: "ui.sessionTimeline.changeNotice.file.changed",
  coming: "ui.sessionTimeline.changeNotice.file.changed",
  added: "ui.sessionTimeline.changeNotice.file.added",
  removed: "ui.sessionTimeline.changeNotice.file.removed",
} as const

const HEADING_STATE = {
  changed: undefined,
  added: "ui.sessionTimeline.changeNotice.state.new",
  coming: "ui.sessionTimeline.changeNotice.state.coming",
  rewritten: "ui.sessionTimeline.changeNotice.state.rewritten",
  removed: "ui.sessionTimeline.changeNotice.state.noLongerApplies",
} as const

/** The notice's line saying what changed, open below it to the changed lines; a click on the line opens or closes it. */
export function ChangeNoticeView(props: {
  notice: ChangeNotice.Notice
  open: boolean
  onOpenChange: (open: boolean) => void
  class?: string
}) {
  const i18n = useI18n()

  const name = (change: ChangeNotice.Change) => {
    if (change.kind === "prompt") return i18n.t("ui.sessionTimeline.changeNotice.item.prompt")

    if (change.kind === "part") return i18n.t("ui.sessionTimeline.changeNotice.item.part", { part: change.subject })

    if (change.kind === "tool") return i18n.t("ui.sessionTimeline.changeNotice.item.tool", { tool: change.subject })

    return change.subject
  }

  const item = (change: ChangeNotice.Change) => {
    const key = ITEM_STATE[change.state]

    return `${key ? i18n.t(key, { name: name(change) }) : name(change)}${ChangeNotice.counts(change)}`
  }

  const summary = createMemo(() => {
    const notice = props.notice
    const more = notice.other.length > 0 ? i18n.t("ui.sessionTimeline.changeNotice.more") : ""
    const only = notice.kind === "instructions" && notice.changes.length === 1 ? notice.changes[0] : undefined

    if (only) return `${i18n.t(FILE_STATE[only.state], { path: only.subject })}${ChangeNotice.counts(only)}${more}`

    const key =
      notice.kind === "prompt"
        ? "ui.sessionTimeline.changeNotice.prompt"
        : "ui.sessionTimeline.changeNotice.instructions"

    return `${i18n.t(key, { items: notice.changes.map(item).join(", ") })}${more}`
  })

  const heading = (change: ChangeNotice.Change) => {
    if (change.kind === "prompt") return i18n.t("ui.sessionTimeline.changeNotice.heading.prompt")

    if (change.kind === "part") return i18n.t("ui.sessionTimeline.changeNotice.heading.part", { part: change.subject })

    if (change.kind === "tool") return i18n.t("ui.sessionTimeline.changeNotice.heading.tool", { tool: change.subject })

    return change.subject
  }

  const state = (change: ChangeNotice.Change) => {
    if (change.kind === "tool" && change.state === "removed")
      return i18n.t("ui.sessionTimeline.changeNotice.state.gone")

    const key = HEADING_STATE[change.state]

    return key ? i18n.t(key) : ""
  }

  return (
    <div data-component="change-notice" data-open={props.open ? "" : undefined} class={props.class}>
      <button
        type="button"
        data-slot="change-notice-summary"
        aria-expanded={props.open}
        onClick={() => props.onOpenChange(!props.open)}
      >
        <bdi dir="auto">{summary()}</bdi>
      </button>
      <Show when={props.open}>
        <div data-slot="change-notice-body">
          <For each={props.notice.changes}>
            {(change) => (
              <section data-slot="change-notice-change">
                <div data-slot="change-notice-heading">
                  <bdi dir="auto">{heading(change)}</bdi>
                  <Show when={state(change)}>
                    {(label) => <span data-slot="change-notice-state"> · {label()}</span>}
                  </Show>
                </div>
                <Show when={ChangeNotice.visible(change, "medium").length > 0}>
                  <div data-slot="change-notice-lines" dir="auto">
                    <For each={ChangeNotice.visible(change, "medium")}>{(line) => <ChangeLine line={line} />}</For>
                  </div>
                </Show>
              </section>
            )}
          </For>
          <For each={props.notice.other}>{(text) => <p data-slot="change-notice-other">{text}</p>}</For>
        </div>
      </Show>
    </div>
  )
}

const SIGN = { removed: "−", added: "+", context: "" } as const

const SPOKEN = {
  removed: "ui.sessionTimeline.changeNotice.removed",
  added: "ui.sessionTimeline.changeNotice.added",
  context: undefined,
} as const

const NOTE = {
  whole: "ui.sessionTimeline.changeNotice.note.whole",
  input: "ui.sessionTimeline.changeNotice.note.input",
} as const

function ChangeLine(props: { line: ChangeNotice.Line }) {
  const i18n = useI18n()

  return (
    <Switch>
      <Match when={props.line.type === "gap"}>
        <div data-slot="change-notice-gap" aria-hidden="true">
          ⋯
        </div>
      </Match>
      <Match when={props.line.type === "note" && props.line}>
        {(note) => <div data-slot="change-notice-note">{i18n.t(NOTE[note().note])}</div>}
      </Match>
      <Match when={props.line.type !== "gap" && props.line.type !== "note" && props.line}>
        {(line) => (
          <div data-slot="change-notice-line" data-type={line().type}>
            <span data-slot="change-notice-sign" aria-hidden="true">
              {SIGN[line().type]}
            </span>
            <Show when={SPOKEN[line().type]}>{(key) => <span class="sr-only">{i18n.t(key())}</span>}</Show>
            <span data-slot="change-notice-text">
              <Show when={line().input} fallback={<Segments text={line().text} marks={line().marks} />}>
                {/* A tool's input field that came or went, or the fields it takes. */}
                {line().type === "context"
                  ? i18n.t("ui.sessionTimeline.changeNotice.inputFields")
                  : i18n.t("ui.sessionTimeline.changeNotice.inputField")}{" "}
                <code>{line().text}</code>
              </Show>
            </span>
          </div>
        )}
      </Match>
    </Switch>
  )
}

/** A line's text with its markdown rendered, as the transcript renders markdown, and its changed words marked. */
function Segments(props: { text: string; marks: ReadonlyArray<ChangeNotice.Mark> }) {
  const segments = createMemo(() => ChangeNotice.segments(props.text, props.marks).filter((segment) => !segment.syntax))

  return (
    <For each={segments()}>
      {(segment) => (
        <Show when={segment.mark} fallback={<Styled segment={segment} />}>
          <mark data-slot="change-notice-word">
            <Styled segment={segment} />
          </mark>
        </Show>
      )}
    </For>
  )
}

function Styled(props: { segment: ChangeNotice.Segment }) {
  return (
    <Switch fallback={props.segment.text}>
      <Match when={props.segment.code}>
        <code>{props.segment.text}</code>
      </Match>
      <Match when={props.segment.bold}>
        <strong>{props.segment.text}</strong>
      </Match>
      <Match when={props.segment.italic}>
        <em>{props.segment.text}</em>
      </Match>
      <Match when={props.segment.link}>
        <u>{props.segment.text}</u>
      </Match>
    </Switch>
  )
}
