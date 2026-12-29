import type { PacerQuestion, PacerQuestions, PacerQuestionsChange } from "@opencode/client"
import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { clock } from "../component/place"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import { usePacer } from "../context/pacer"
import { useReplyChat } from "../routes/session/reply-header"
import { openQuestions } from "./list"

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
  const [read, setRead] = createSignal<{ of: string; list?: PacerQuestions; asOf: number; failed: boolean }>()
  /** Those he has just answered or dismissed here, until the list says so too. */
  const [gone, setGone] = createSignal<ReadonlySet<string>>(new Set())
  const held = () => (read()?.of === root() ? read() : undefined)

  let asked = 0
  const reread = () => {
    if (!kept()) return
    const of = root()
    const mine = ++asked
    void client.api.experimental.pacer.questions({ sessionID: of }).then(
      (list) => {
        if (mine !== asked) return
        setRead({ of, list, asOf: Date.now(), failed: false })
        setGone((ids) => new Set(list.items.flatMap((item) => (ids.has(item.id) ? [item.id] : []))))
      },
      () => mine === asked && setRead({ asOf: Date.now(), ...held(), of, failed: true }),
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
  const hide = (id: string) => setGone((ids) => new Set([...ids, id]))
  const show = (id: string) => setGone((ids) => new Set([...ids].filter((one) => one !== id)))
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
    /** When the last was asked. */
    last: () => items()[0]?.at,
    /** From when a list is that can't be read now. */
    note: () => (kept() && held()?.failed && held()?.list ? `as of ${clock(held()!.asOf)}` : undefined),
    /** Takes one out of the list at once, and puts it back. */
    hide,
    show,
    /** Tells CLIProxyPacer what he did with one. */
    mark: (id: string, what: PacerQuestionsChange["what"]) =>
      client.api.experimental.pacer.question.mark({ sessionID: root(), ids: [id], what }),
  }
}

export type OpenQuestions = ReturnType<typeof useOpenQuestions>
