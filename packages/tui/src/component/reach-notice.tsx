import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { Spinner } from "./spinner"
import type { Reach } from "./reach"

/** A machine that answers within this is not worth a word: one here takes a fraction of it. */
const QUIET = 1_000
/** Past this the person is told that it takes long, and what he can do meanwhile. */
const LONG = 5_000

/**
 * openforge: over the prompt, that the folder it is for can't be opened now, or that its machine takes long to answer.
 * Nothing while all is well. The composer stays usable, and so does every other chat.
 */
export function ReachNotice(props: { folder?: string; reach?: Reach; trying: boolean }) {
  const theme = useTheme()
  const chats = Keymap.useShortcut("session.list")
  const [now, setNow] = createSignal(Date.now())
  const since = createMemo(() => (props.reach?.type === "connecting" ? props.reach.since : undefined))
  createEffect(() => {
    if (since() === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 500)
    onCleanup(() => clearInterval(timer))
  })
  const waited = () => (since() === undefined ? 0 : now() - since()!)
  const machine = () => props.folder?.split(":")[0]
  const others = (lead: string) => (chats() ? `${lead}${chats()} opens your chats` : "")

  return (
    <Switch>
      <Match when={props.reach?.type === "refused" ? props.reach.title : undefined}>
        {(title) => (
          <box
            id="prompt.reach"
            flexDirection="column"
            flexShrink={0}
            paddingLeft={2}
            paddingRight={1}
            paddingBottom={1}
          >
            <text fg={theme.text.feedback.error.base}>{title()}</text>
            <text fg={theme.text.muted}>
              {props.trying ? "Trying now…" : "Trying again by itself · enter on an empty prompt tries now"}
              {others(" · ")}
            </text>
          </box>
        )}
      </Match>
      <Match when={waited() >= QUIET}>
        <box id="prompt.reach" flexDirection="column" flexShrink={0} paddingLeft={2} paddingRight={1} paddingBottom={1}>
          <Spinner color={theme.text.muted}>{`Connecting to ${machine()}… ${Math.floor(waited() / 1000)} s`}</Spinner>
          <Show when={waited() >= LONG}>
            <text fg={theme.text.muted}>No answer yet: it may be slow, or down. Still trying{others(" · ")}</text>
          </Show>
        </box>
      </Match>
    </Switch>
  )
}
