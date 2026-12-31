import { useRenderer } from "@opentui/solid"
import {
  createContext,
  createEffect,
  createSignal,
  on,
  onCleanup,
  useContext,
  type Accessor,
  type ParentProps,
} from "solid-js"
import { createTuiAttention, type AttentionHost } from "../attention"
import { createChatFilter } from "../attention-chats"
import { createFront } from "../attention-front"
import * as TuiAudio from "../audio"
import { createReport } from "../attention-report"
import { onScreen } from "../tmux-terminal"
import { useConfig } from "../config"
import { useClient } from "./client"
import { useData } from "./data"
import { useLog } from "./log"
import { useSessionTabs } from "./session-tabs"

const AttentionContext = createContext<AttentionHost>()

// openforge: the chats whose permissions this TUI accepts itself. The session route sets them from the same values
// its auto-reply reads, so a permission it accepts raises no notification.
type AutoReply = { register(sessions: Accessor<readonly string[]>): void }
const AutoReplyContext = createContext<AutoReply>()

export function AttentionProvider(props: ParentProps) {
  const config = useConfig()
  const client = useClient()
  const data = useData()
  const tabs = useSessionTabs()
  const log = useLog({ component: "attention" })
  const [autoReplied, setAutoReplied] = createSignal<Accessor<readonly string[]>>(() => [])
  const autoReply: AutoReply = {
    register(sessions) {
      setAutoReplied(() => sessions)
      onCleanup(() => setAutoReplied((current) => (current === sessions ? () => [] : current)))
    },
  }
  TuiAudio.logTo(log.warn)
  const renderer = useRenderer()
  const attention = createTuiAttention({
    renderer,
    config: config.data,
    report: createReport(() => client.api, log.debug),
    skip: createChatFilter({
      session: data.session,
      shown: tabs.current,
      autoReplied: (sessionID) => autoReplied()().includes(sessionID),
      onScreen: () => onScreen(process.env),
    }),
  })
  // The service notifies phones about the chat shown here, also while no client is attached to its tmux session. A
  // service from before that has no such route.
  createEffect(() => {
    const stream = client.stream?.()
    if (!stream) return
    const shown = tabs.current()
    void client.api.experimental.attention.watch({ stream, sessionIDs: shown ? [shown] : [] }).catch(() => undefined)
  })
  // Where the person is, for the service that tells the phone. One from before that has no such route.
  const front = createFront({
    renderer,
    awayMs: () => config.data.attention.away_after * 60_000,
    say: (front, ago) => {
      const stream = client.stream?.()
      if (!stream) return
      void client.api.experimental.attention
        .front({ stream, at: "pc", front, ...(ago && { ago }) })
        .catch(() => undefined)
    },
  })
  createEffect(on(() => client.stream?.(), front.again))
  onCleanup(front.dispose)
  onCleanup(() => attention.dispose())
  return (
    <AutoReplyContext.Provider value={autoReply}>
      <AttentionContext.Provider value={attention}>{props.children}</AttentionContext.Provider>
    </AutoReplyContext.Provider>
  )
}

export function useAttention() {
  const attention = useContext(AttentionContext)
  if (!attention) throw new Error("AttentionProvider is missing")
  return attention
}

/** The attention host, where one runs: Settings plays a sound preview through it. */
export function useOptionalAttention() {
  return useContext(AttentionContext)
}

export function useAutoReply() {
  const autoReply = useContext(AutoReplyContext)
  if (!autoReply) throw new Error("AttentionProvider is missing")
  return autoReply
}
