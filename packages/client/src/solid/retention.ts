import { createEffect, untrack, type Accessor } from "solid-js"
import type { Data } from "./data"

/**
 * Which chats keep their transcript loaded: the chat shown, the chats in `keep` (open tabs), and the `limit` chats
 * shown most recently before it. Every other chat's transcript is dropped and read again when the chat is opened,
 * including one its live events built, at once.
 *
 * openforge (task h0jrpxvr6x1j): upstream kept whole families, so a planner's subagent tree, one family, kept the live
 * transcript of every chat in it for as long as the client ran: 2.8 GB in a TUI open for 33 hours on a tree of 300
 * chats at work. Only the shown chat reads its transcript, so a chat's recency is its own, not its family's.
 */
export function createSessionRetention(input: {
  session: {
    message: Pick<Data["session"]["message"], "list" | "loaded" | "evict">
  }
  current: Accessor<string | undefined>
  keep: Accessor<readonly string[]>
  limit: number
}) {
  let previous: string | undefined
  let recent: string[] = []
  // Chats evicted that still hold unacknowledged submissions, with how many: evicted again only once that changes.
  let held = new Map<string, number>()

  createEffect(() => {
    const viewed = input.current()
    const keep = new Set(input.keep())
    // Only navigation advances recency.
    if (viewed !== undefined && viewed !== previous) recent = [viewed, ...recent.filter((id) => id !== viewed)]
    previous = viewed
    const retained = new Set([...keep, ...recent.filter((id) => !keep.has(id)).slice(0, input.limit)])
    if (viewed !== undefined) retained.add(viewed)
    recent = recent.filter((id) => retained.has(id))

    const loaded = input.session.message.loaded().filter((id) => !retained.has(id))
    untrack(() => {
      const count = (id: string) => input.session.message.list(id).length
      held = new Map(
        loaded.flatMap((id) => {
          if (held.get(id) !== count(id)) input.session.message.evict(id)
          return count(id) > 0 ? [[id, count(id)] as const] : []
        }),
      )
    })
  })
}
