import { Icon } from "@opencode/ui/icon"
import { SessionProgressIndicatorV2 } from "@opencode/session-ui/v2/session-progress-indicator-v2"
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useData } from "@/runtime/server/current"
import type { SubagentStatus } from "./subagent-bar"
import { subagentRows } from "./subagent-tree"

// Open or closed for every chat of the session, so the list stays open while the person goes down the tree.
const [open, setOpen] = createSignal(false)

// Workspace spec `docs/specs/nested-agents.md`, "The web app's tree": the chat's own subagents, one level, each with its
// state and how many subagents it has; a tap opens its chat, whose list then holds its children. Built for touch: every
// row is a button tall enough to tap, and nothing waits on hover or a key.
export function SessionSubagentList(props: { sessionID: string; onOpen: (sessionID: string) => void }) {
  const data = useData()
  const language = useLanguage()
  const rows = createMemo(() =>
    subagentRows(data.session.list(), props.sessionID, (id) => data.session.status(id) === "running"),
  )
  const running = createMemo(() => rows().filter((row) => row.status === "running").length)

  // The route loads the chat's children; their own children load when the list shows them, for the counts.
  const requested = new Set<string>()
  createEffect(() => {
    if (!open()) return

    for (const row of rows()) {
      if (requested.has(row.id)) continue
      requested.add(row.id)
      void data.session.sync(row.id, { children: true }).catch(() => undefined)
    }
  })

  return (
    <Show when={rows().length > 0}>
      <div
        data-component="subagent-list"
        class="mb-2 flex flex-col overflow-hidden rounded-xl bg-v2-background-bg-base shadow-[var(--v2-elevation-raised)] [[data-color-scheme=dark]_&]:bg-v2-background-bg-layer-01"
      >
        <button
          type="button"
          aria-expanded={open()}
          class="flex h-10 w-full min-w-0 items-center gap-2 px-3 text-[13px] font-[530] leading-[var(--line-height-compact)] tracking-[-0.04px] text-v2-text-text-base active:bg-v2-overlay-simple-overlay-hover"
          onClick={() => setOpen(!open())}
        >
          <Icon name={open() ? "chevron-down" : "chevron-right"} class="shrink-0 text-v2-icon-icon-muted" />
          <span class="truncate">{language.t("session.subagents.title")}</span>
          <span class="shrink-0 tabular-nums text-v2-text-text-faint">{rows().length}</span>
          <Show when={running() > 0}>
            <span class="ms-auto flex shrink-0 items-center gap-1.5 tabular-nums text-v2-text-text-faint">
              <span class="flex size-4 items-center justify-center text-v2-icon-icon-faint">
                <SessionProgressIndicatorV2 />
              </span>
              {running()}
            </span>
          </Show>
        </button>
        <Show when={open()}>
          <div
            data-scrollable
            class="max-h-[min(264px,40vh)] min-h-0 overflow-y-auto border-t border-v2-border-border-base"
          >
            <For each={rows()}>
              {(row) => (
                <button
                  type="button"
                  data-slot="subagent-row"
                  data-session-id={row.id}
                  class="flex min-h-11 w-full min-w-0 items-center gap-2.5 px-3 py-1.5 text-start active:bg-v2-overlay-simple-overlay-hover"
                  onClick={() => props.onOpen(row.id)}
                >
                  <span
                    class="flex size-4 shrink-0 items-center justify-center text-v2-icon-icon-faint"
                    title={row.status ? language.t(`session.child.status.${row.status}`) : undefined}
                  >
                    <SubagentStatusIcon status={row.status} />
                  </span>
                  <span class="flex min-w-0 flex-1 flex-col">
                    <span class="flex min-w-0 items-center gap-1.5 text-[13px] leading-[var(--line-height-compact)] tracking-[-0.04px]">
                      <span class="shrink-0 font-[530] capitalize text-v2-text-text-base">
                        {row.agent ?? language.t("session.subagents.agent")}
                      </span>
                      <Show when={row.status}>
                        {(status) => (
                          <span class="shrink-0 text-[12px] text-v2-text-text-faint">
                            {language.t(`session.child.status.${status()}`)}
                          </span>
                        )}
                      </Show>
                    </span>
                    <Show when={row.title}>
                      {(title) => (
                        <span
                          dir="auto"
                          class="truncate text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-muted"
                        >
                          {title()}
                        </span>
                      )}
                    </Show>
                  </span>
                  <Show when={row.children > 0}>
                    <span
                      class="flex shrink-0 items-center gap-1 text-[12px] tabular-nums text-v2-text-text-faint"
                      title={language.t("session.subagents.nested")}
                    >
                      <Icon name="sessions-stack" class="text-v2-icon-icon-faint" />
                      {row.children}
                    </span>
                  </Show>
                  <Icon name="chevron-right" class="shrink-0 text-v2-icon-icon-faint" />
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  )
}

function SubagentStatusIcon(props: { status?: SubagentStatus }) {
  return (
    <Switch fallback={<span class="size-1.5 rounded-full bg-v2-background-bg-layer-04" />}>
      <Match when={props.status === "running"}>
        <SessionProgressIndicatorV2 />
      </Match>
      <Match when={props.status === "succeeded"}>
        <Icon name="check" />
      </Match>
      <Match when={props.status === "failed" || props.status === "interrupted"}>
        <Icon name="close" />
      </Match>
    </Switch>
  )
}
