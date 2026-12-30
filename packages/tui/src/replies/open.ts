import type { PacerQuestions } from "@opencode/client"
import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { clock } from "../component/place"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useEvent } from "../context/event"
import { usePacer } from "../context/pacer"
import { useRoute } from "../context/route"
import { reviewText, useOpenLinked } from "../names/open"
import { openReview } from "../review/open"
import { useReplyChat } from "../routes/session/reply-header"
import { useDialog } from "../ui/dialog"
import { openQuestions } from "./list"

/**
 * openforge (the workspace's spec `docs/specs/toolbar.md`): the one place that says which questions wait for the person.
 * CLIProxyPacer's list for the chat's project, read as the chat shows and each time CLIProxyPacer says it changed; from
 * one that keeps none, those of the main chat this chat belongs to ({@link openQuestions}).
 */
export function useOpenQuestions(sessionID: Accessor<string>) {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  const event = useEvent()
  const open = useOpenLinked()
  const pacer = usePacer()
  const navigate = useRoute().navigate
  const root = createMemo(() => data.session.root(sessionID()))
  const chat = useReplyChat(root)
  const kept = () => pacer?.questions() === true
  const [read, setRead] = createSignal<{ of: string; list?: PacerQuestions; asOf: number; failed: boolean }>()
  const held = () => (read()?.of === root() ? read() : undefined)

  let asked = 0
  const reread = () => {
    if (!kept()) return
    const of = root()
    const mine = ++asked
    void client.api.experimental.pacer.questions({ sessionID: of }).then(
      (list) => mine === asked && setRead({ of, list, asOf: Date.now(), failed: false }),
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

  const own = createMemo(() => (kept() ? [] : openQuestions(data.session.message.list(root()), chat())))
  return {
    /** How many; undefined while that couldn't be read. */
    open: () => (kept() ? held()?.list?.open : own().length),
    /** Nothing is known yet, and nothing failed. */
    reading: () => kept() && held() === undefined,
    /** When the last was asked. */
    last: () => (kept() ? held()?.list?.newest : own()[0]?.at),
    /** From when a list is that can't be read now. */
    note: () => (kept() && held()?.failed && held()?.list ? `as of ${clock(held()!.asOf)}` : undefined),
    /** Goes to the last one: a reply in its chat, a review's at its item. */
    show() {
      const first = kept() ? held()?.list?.items[0] : undefined
      if (first?.review)
        return open(sessionID(), reviewText(first.review.task, { item: first.review.item }), () =>
          openReview(dialog, {
            sessionID: sessionID(),
            task: first.review!.task,
            item: first.review!.item,
            linked: true,
          }),
        )
      const asked = first
        ? { chat: first.sessionID ?? root(), messageID: first.messageID }
        : own()[0] && { chat: root(), messageID: own()[0]!.id }
      if (asked)
        open(sessionID(), asked.chat, () =>
          navigate({ type: "session", sessionID: asked.chat, messageID: asked.messageID }),
        )
    },
  }
}
