import type { PacerQuestion, PacerQuestions } from "@opencode/client"
import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { clock } from "../component/place"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import { usePacer } from "../context/pacer"
import { useReplyChat } from "../routes/session/reply-header"
import { openQuestions } from "./list"

type Read = { of: string; list?: PacerQuestions; asOf: number; failed: boolean }

/** What was read last, by connection and main chat, so that a screen opens with what the sidebar shows already. */
const lists = new WeakMap<object, Map<string, Read>>()

/**
 * openforge (the workspace's spec `docs/specs/questions.md`): the one place that says which questions wait for the person.
 * CLIProxyPacer's list for the chat's project, read as the chat shows and each time CLIProxyPacer says it changed; from
 * one that keeps none, those of the main chat this chat belongs to ({@link openQuestions}).
 */
export function useOpenQuestions(sessionID: Accessor<string>) {
  const client = useClient()
  const data = useData()
  const event = useEvent()
  const pacer = usePacer()
  const root = createMemo(() => data.session.root(sessionID()))
  const chat = useReplyChat(root)
  const kept = () => pacer?.questions() === true
  const known = lists.get(client) ?? new Map<string, Read>()
  lists.set(client, known)
  const [read, setRead] = createSignal<Read>()
  /** Those he has just answered or dismissed here, until the list says so too. */
  const [gone, setGone] = createSignal<ReadonlySet<string>>(new Set())
  const held = () => (read()?.of === root() ? read() : known.get(root()))
  const keep = (next: Read) => {
    known.set(next.of, next)
    setRead(next)
  }

  let asked = 0
  const reread = () => {
    if (!kept()) return
    const of = root()
    const mine = ++asked
    void client.api.experimental.pacer.questions({ sessionID: of }).then(
      (list) => {
        if (mine !== asked) return
        keep({ of, list, asOf: Date.now(), failed: false })
        setGone((ids) => new Set(list.items.flatMap((item) => (ids.has(item.id) ? [item.id] : []))))
      },
      () => mine === asked && keep({ asOf: Date.now(), ...held(), of, failed: true }),
    )
  }
  // CLIProxyPacer reached again: what it said meanwhile went by.
  createEffect(on([root, kept, () => pacer?.status()?.state], reread))
  onCleanup(event.on("pacer.questions.updated", reread))
  createEffect(() => {
    // A subagent's chat opened by itself: its main chat's messages were never read.
    if (!kept() && root() !== sessionID() && data.session.message.list(root()).length === 0)
      void data.session.message.sync(root()).catch(() => undefined)
  })

  const all = createMemo((): readonly PacerQuestion[] =>
    kept()
      ? (held()?.list?.items ?? [])
      : openQuestions(data.session.message.list(root()), chat()).map(({ id, at, line, text }) => ({
          id,
          at,
          line,
          text,
          sessionID: root(),
          messageID: id,
        })),
  )
  const items = createMemo(() => all().filter((item) => !gone().has(item.id)))
  const hide = (id: string) => {
    setGone((ids) => new Set([...ids, id]))
    // What opens next doesn't show it again either.
    const last = known.get(root())
    const items = last?.list?.items.filter((item) => item.id !== id)
    if (last?.list && items && items.length < last.list.items.length)
      known.set(root(), { ...last, list: { ...last.list, items, open: Math.max(0, last.list.open - 1) } })
  }
  const show = (id: string) => {
    setGone((ids) => new Set([...ids].filter((one) => one !== id)))
    reread()
  }
  return {
    /** Whether CLIProxyPacer keeps them: only then can he dismiss one. */
    kept,
    /** The newest first. */
    items,
    /** How many; undefined while that couldn't be read. */
    open: () => {
      if (!kept()) return items().length
      const open = held()?.list?.open
      return open === undefined ? undefined : Math.max(0, open - (all().length - items().length))
    },
    /** Nothing is known yet, and nothing failed. */
    reading: () => kept() && held() === undefined,
    /** The list itself was read since this one opened, not only one shown before or the chat's own messages. */
    settled: () => kept() && read()?.of === root() && read()?.list !== undefined,
    /** When the last was asked. */
    last: () => items()[0]?.at,
    /** From when a list is that can't be read now. */
    note: () => (kept() && held()?.failed && held()?.list ? `as of ${clock(held()!.asOf)}` : undefined),
    /** Takes one out of the list at once, and puts it back. */
    hide,
    show,
    /** Tells CLIProxyPacer what he did with one. */
    mark: (id: string, what: "read" | "dismissed" | "open") =>
      client.api.experimental.pacer.question.mark({ sessionID: root(), ids: [id], what }),
  }
}

export type OpenQuestions = ReturnType<typeof useOpenQuestions>
