import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { SessionSnooze } from "@opencode/schema/session-snooze"
import { Menu } from "@opencode/ui/menu"
import { TextInput } from "@opencode/ui/text-input"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useServer } from "@/runtime/server/current"
import { showToast } from "@/shell/notifications/toast"
import { initial, transition, type Effect, type Event } from "./machine"

// openforge (workspace spec `docs/specs/check-snooze.md`): a check openforge adds at the end of a turn, whose message
// asks for it, gets a Snooze button on its row and, while it holds, a line in the chat's header.

/** A check that can be snoozed: its `metadata.source` and the description its row shows. */
export type Check = { readonly source: string; readonly description: string }

/** The check a message is, when it asks for the snooze. */
export function checkOf(message: SessionMessageInfo | undefined): Check | undefined {
  if (message?.type !== "synthetic") return
  const source = SessionSnooze.snoozable(message.metadata)
  return source === undefined ? undefined : { source, description: message.description ?? source }
}

/** The time now, moving every 15 seconds so a snooze that runs out goes away. */
function createNow() {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 15_000)
  onCleanup(() => clearInterval(timer))
  return now
}

/**
 * The Snooze button of a check, with its menu. `named` puts the check's description in its label, where it stands
 * apart from the check's own row: the chat's header and a folded group's row, beside other checks' controls.
 */
export function SnoozeControl(props: { sessionID: string; check: Check; named?: boolean }) {
  const language = useLanguage()
  const server = useServer()
  const sdk = useServerSDK()
  const now = createNow()
  const [state, setState] = createSignal(initial)
  const until = createMemo(() =>
    SessionSnooze.until(server.ctx.data.session.get(props.sessionID)?.metadata, props.check.source, now()),
  )
  const dispatch = (event: Event) => {
    const next = transition(state(), event)
    setState(next.state)
    next.effects.forEach(run)
  }
  const run = (effect: Effect) => {
    if (effect.type === "toast")
      return showToast({ variant: "error", title: language.t("session.snooze.failed"), description: effect.message })
    void Promise.try(() =>
      sdk.api.experimental.session.snooze({
        sessionID: props.sessionID,
        source: props.check.source,
        until: effect.until,
      }),
    ).then(
      () => dispatch({ type: "saved", attempt: effect.attempt }),
      (cause: unknown) =>
        dispatch({
          type: "failed",
          attempt: effect.attempt,
          message: cause instanceof Error ? cause.message : language.t("common.requestFailed"),
        }),
    )
  }
  const label = () => {
    const time = until()
    if (time === undefined)
      return props.named
        ? language.t("session.snooze.named", { check: props.check.description })
        : language.t("session.snooze.button")
    const when = SessionSnooze.when(time, now())
    return props.named
      ? language.t("session.snooze.header", { check: props.check.description, when })
      : language.t("session.snooze.until", { when })
  }
  const custom = () => {
    const value = state()
    return value.type === "custom" ? value : undefined
  }

  return (
    <Show
      when={custom()}
      fallback={
        <Menu modal={false} placement="bottom-start" gutter={4}>
          <Menu.Trigger
            as="button"
            type="button"
            data-action="snooze-check"
            disabled={state().type === "saving"}
            class="rounded-[4px] px-1 text-13-regular leading-text-compact text-v2-text-text-faint hover:text-v2-text-text-base"
            onClick={(event: MouseEvent) => event.stopPropagation()}
          >
            {label()}
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content class="min-w-[164px]">
              <Show when={until() !== undefined}>
                <Menu.Item onSelect={() => dispatch({ type: "chosen", until: null })}>
                  {language.t("session.snooze.end")}
                </Menu.Item>
                <Menu.Separator />
              </Show>
              <For each={SessionSnooze.presets}>
                {(preset) => (
                  <Menu.Item onSelect={() => dispatch({ type: "chosen", until: Date.now() + preset.duration })}>
                    {preset.label}
                  </Menu.Item>
                )}
              </For>
              <Menu.Item onSelect={() => dispatch({ type: "custom.opened" })}>
                {language.t("session.snooze.custom")}
              </Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu>
      }
    >
      {(field) => (
        <span class="inline-flex flex-col align-top" onClick={(event) => event.stopPropagation()}>
          <TextInput
            data-action="snooze-custom"
            appearance="small"
            autofocus
            ref={(element: HTMLInputElement) => queueMicrotask(() => element.focus())}
            placeholder={language.t("session.snooze.placeholder")}
            aria-label={language.t("session.snooze.custom")}
            invalid={field().wrong}
            value={field().text}
            onInput={(event) => dispatch({ type: "typed", text: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                dispatch({ type: "submitted", now: Date.now() })
              }
              if (event.key === "Escape") {
                event.preventDefault()
                dispatch({ type: "cancelled" })
              }
            }}
          />
          <Show when={field().wrong}>
            <span role="alert" class="text-12-regular text-v2-text-text-critical">
              {language.t("session.snooze.hint")}
            </span>
          </Show>
        </span>
      )}
    </Show>
  )
}

/** The header's lines for the checks snoozed in the chat, each opening the same menu. */
export function SessionSnoozeLines(props: { sessionID: string }) {
  const server = useServer()
  const now = createNow()
  // Sources only, so a row keeps its control (and a field being typed in) while the time moves on.
  const held = createMemo(() =>
    Object.entries(SessionSnooze.all(server.ctx.data.session.get(props.sessionID)?.metadata))
      .filter(([, until]) => until > now())
      .map(([source]) => source),
  )
  const description = (source: string) =>
    (server.ctx.data.session.message.list(props.sessionID) ?? [])
      .flatMap((message) => checkOf(message) ?? [])
      .findLast((check) => check.source === source)?.description ?? source
  return (
    <For each={held()}>
      {(source) => (
        <span data-slot="session-snooze" class="shrink-0">
          <SnoozeControl sessionID={props.sessionID} check={{ source, description: description(source) }} named />
        </span>
      )}
    </For>
  )
}
