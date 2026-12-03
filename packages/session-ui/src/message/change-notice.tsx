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
  const update = message.type === "system" && message.metadata?.notice === "instructions"
  if (!reminder && !update) return undefined
  return ChangeNotice.parse(message.text, { id: message.id, metadata: message.metadata, root })
}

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
    const named =
      change.state === "added" || change.state === "coming"
        ? i18n.t("ui.sessionTimeline.changeNotice.item.new", { name: name(change) })
        : change.state === "removed"
          ? i18n.t("ui.sessionTimeline.changeNotice.item.gone", { name: name(change) })
          : name(change)
    return `${named}${ChangeNotice.counts(change)}`
  }
  const summary = createMemo(() => {
    const notice = props.notice
    const more = notice.other.length > 0 ? i18n.t("ui.sessionTimeline.changeNotice.more") : ""
    if (notice.kind === "instructions" && notice.changes.length === 1) {
      const change = notice.changes[0]!
      const key =
        change.state === "added"
          ? "ui.sessionTimeline.changeNotice.file.added"
          : change.state === "removed"
            ? "ui.sessionTimeline.changeNotice.file.removed"
            : "ui.sessionTimeline.changeNotice.file.changed"
      return `${i18n.t(key, { path: change.subject })}${ChangeNotice.counts(change)}${more}`
    }
    const items = notice.changes.map(item).join(", ")
    return `${i18n.t(
      notice.kind === "prompt"
        ? "ui.sessionTimeline.changeNotice.prompt"
        : "ui.sessionTimeline.changeNotice.instructions",
      { items },
    )}${more}`
  })
  const heading = (change: ChangeNotice.Change) => {
    if (change.kind === "prompt") return i18n.t("ui.sessionTimeline.changeNotice.heading.prompt")
    if (change.kind === "part") return i18n.t("ui.sessionTimeline.changeNotice.heading.part", { part: change.subject })
    if (change.kind === "tool") return i18n.t("ui.sessionTimeline.changeNotice.heading.tool", { tool: change.subject })
    return change.subject
  }
  const state = (change: ChangeNotice.Change) => {
    if (change.state === "added") return i18n.t("ui.sessionTimeline.changeNotice.state.new")
    if (change.state === "coming") return i18n.t("ui.sessionTimeline.changeNotice.state.coming")
    if (change.state === "rewritten") return i18n.t("ui.sessionTimeline.changeNotice.state.rewritten")
    if (change.state === "removed")
      return i18n.t(
        change.kind === "tool"
          ? "ui.sessionTimeline.changeNotice.state.gone"
          : "ui.sessionTimeline.changeNotice.state.noLongerApplies",
      )
    return ""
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
        {(note) => (
          <div data-slot="change-notice-note">
            {i18n.t(
              note().note === "whole"
                ? "ui.sessionTimeline.changeNotice.note.whole"
                : "ui.sessionTimeline.changeNotice.note.input",
            )}
          </div>
        )}
      </Match>
      <Match when={props.line.type !== "gap" && props.line.type !== "note" && props.line}>
        {(line) => (
          <div data-slot="change-notice-line" data-type={line().type}>
            <span data-slot="change-notice-sign" aria-hidden="true">
              {line().type === "removed" ? "−" : line().type === "added" ? "+" : ""}
            </span>
            <span class="sr-only">
              {line().type === "removed"
                ? i18n.t("ui.sessionTimeline.changeNotice.removed")
                : line().type === "added"
                  ? i18n.t("ui.sessionTimeline.changeNotice.added")
                  : ""}
            </span>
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
      {(segment) => {
        const styled = () =>
          segment.code ? (
            <code>{segment.text}</code>
          ) : segment.bold ? (
            <strong>{segment.text}</strong>
          ) : segment.italic ? (
            <em>{segment.text}</em>
          ) : segment.link ? (
            <u>{segment.text}</u>
          ) : (
            segment.text
          )
        return segment.mark ? <mark data-slot="change-notice-word">{styled()}</mark> : styled()
      }}
    </For>
  )
}
