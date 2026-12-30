import { createMemo, For, Show } from "solid-js"
import { useConfig } from "../config"
import { usePacer, type Pacer } from "../context/pacer"
import { useTheme } from "../context/theme"
import { useNow } from "../util/age"
import { clockTime, resetLines, type ResetPart } from "./format"

/** The days before its end from which a usage reset stands out, unless the setting says otherwise. */
export const RESET_SOON_DAYS = 7

/**
 * openforge (the workspace's spec `docs/specs/usage-resets.md`): the sidebar's Usage resets section, whatever model the
 * chat has, while an account on CLIProxyPacer has one unused. It says which and uses none: only the person does.
 */
export function PacerResets() {
  const pacer = usePacer()
  return <Show when={pacer}>{(pacer) => <ResetsSection pacer={pacer()} />}</Show>
}

function ResetsSection(props: { pacer: Pacer }) {
  const theme = useTheme()
  const config = useConfig().data
  const held = () => props.pacer.accounts()
  const some = () => held()?.value.items.some((account) => (account.resets?.length ?? 0) > 0) === true
  const now = useNow(some)
  const lines = createMemo(() =>
    resetLines({
      accounts: held()?.value.items ?? [],
      now: now(),
      soonDays: config.cliproxypacer?.resets?.soon_days ?? RESET_SOON_DAYS,
    }),
  )
  const stale = () => props.pacer.stale(held())
  const ink = (out: boolean) => (stale() ? theme.text.faint : out ? theme.text.feedback.warning.base : theme.text.muted)
  const part = (part: ResetPart) => <span style={{ fg: ink(part.out) }}>{part.text}</span>
  return (
    <Show when={lines().length > 0}>
      <box>
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme.text.base} wrapMode="none">
            <b>Usage resets</b>
          </text>
          <Show when={stale()}>
            <text fg={theme.text.faint} wrapMode="none">
              as of {clockTime(props.pacer.status()?.asOf ?? held()!.value.asOf)}
            </text>
          </Show>
        </box>
        <For each={lines()}>
          {(line) => (
            <box flexDirection="row" gap={1}>
              <box flexGrow={1} flexShrink={1} minWidth={0}>
                <text
                  fg={!stale() && (line.refills.out || line.until?.out) ? theme.text.base : ink(false)}
                  wrapMode="none"
                  truncate
                >
                  {line.account}
                </text>
              </box>
              <text fg={ink(false)} wrapMode="none" flexShrink={0}>
                {part(line.refills)}
                {line.until ? " · " : ""}
                {line.until ? part(line.until) : ""}
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}
