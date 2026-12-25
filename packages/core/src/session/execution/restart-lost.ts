export * as RestartLost from "./restart-lost.js"

import { Cause, Effect } from "effect"
import type { Bus } from "../../bus.js"
import type { Job } from "../../job.js"
import { SessionEvent } from "../event.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { SubagentCompletion } from "../subagent-completion.js"

// openforge (workspace task 6nv41bave6g4): who hears of background work that ended with a restart. Every chat is promised
// to be resumed by its own. One that goes on anyway reads its notice then. For chats asleep, one in each family is told:
// the first above them that goes on, or else the top one, which is woken. It decides what goes on; waking every chat
// would send each one's whole context to its provider again at once. A top chat is woken for work of its own too: nobody
// above it could decide, and a command that ends by itself wakes it as well. Upstream lets it sleep (#49378), as its lost
// command may be one nobody waited for. Only jobs this restart found decide, never a notice that waits already.

type Recovery = Exclude<Job.Recovery, { kind: "subagent" }>

export interface Item {
  readonly background: Job.Background
  readonly recovery: Recovery
  /** Why a video that still ran couldn't be taken over. */
  readonly failure?: string
}

export interface Interface {
  /** The chat to tell of work `owner` lost: itself when nobody above it can be; none when it goes on or is gone. */
  readonly told: (owner: SessionSchema.ID) => Effect.Effect<SessionSchema.ID | undefined>
  /** Whether `chat` is woken for what it is told: not one the person stopped, archived or is taking a change back in. */
  readonly wakes: (chat: SessionSchema.ID) => Effect.Effect<boolean>
  /** Work whose owner has its notice and sleeps on: `deliver` tells `chat` and only then takes its row. */
  readonly add: (chat: SessionSchema.ID, item: Item) => void
  /** Leaves each chat to tell one message for all its subagents. */
  readonly deliver: Effect.Effect<void>
}

/** How many jobs of one subagent the message names; its own chat has them all. */
const NAMED = 5
const COMMAND_LENGTH = 200

export const make = (deps: {
  readonly store: Pick<SessionStore.Interface, "get">
  readonly bus: Pick<Bus.Interface, "publish">
  readonly jobs: Pick<Job.Interface, "completeBackground" | "deleteBackgroundRow">
  /** The chats whose turn runs or is resumed by this restart. */
  readonly goesOn: ReadonlySet<SessionSchema.ID>
  /** Whether the chat's doorbell rings, so the restart wakes it at its end. */
  readonly rings: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  readonly ring: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly wakeable: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
}): Interface => {
  const lost = new Map<SessionSchema.ID, Item[]>()

  const wakes: Interface["wakes"] = (chat) => (deps.goesOn.has(chat) ? Effect.succeed(false) : deps.wakeable(chat))

  const told: Interface["told"] = Effect.fnUntraced(function* (owner) {
    let session = yield* deps.store.get(owner)
    if (!session || deps.goesOn.has(owner)) return undefined
    const seen = new Set<SessionSchema.ID>()
    while (true) {
      if (deps.goesOn.has(session.id)) return session.id
      if ((yield* deps.rings(session.id)) && (yield* deps.wakeable(session.id))) return session.id
      seen.add(session.id)
      if (!session.parentID || seen.has(session.parentID)) return session.id
      const parent: SessionSchema.Info | undefined = yield* deps.store.get(session.parentID)
      if (!parent) return session.id
      session = parent
    }
  })

  const tell = Effect.fnUntraced(function* (chat: SessionSchema.ID, items: ReadonlyArray<Item>) {
    const owners = new Map<SessionSchema.ID, Item[]>()
    for (const item of items)
      owners.set(item.recovery.sessionID, [...(owners.get(item.recovery.sessionID) ?? []), item])
    const lines = yield* Effect.forEach(owners, ([id, items]) =>
      Effect.map(deps.store.get(id), (owner) => describe(chat, id, owner, items)),
    )
    const woken = yield* wakes(chat)
    // In one transaction: a stop before it finds the rows again, one after it the message and the doorbell's ring.
    yield* deps.bus.publish(
      SessionEvent.InboxEnqueued,
      {
        sessionID: chat,
        inboxID: SessionMessage.ID.create(),
        item: {
          type: "synthetic",
          payload: SessionInbox.SyntheticPayload.make({
            text: [INTRODUCTION, ...lines].join("\n"),
            description: `${owners.size} sleeping ${owners.size === 1 ? "subagent" : "subagents"} lost background work`,
            metadata: { source: "restart" },
            reminder: true,
          }),
          delivery: "steer",
        },
      },
      {
        commit: () =>
          Effect.forEach(items, (item) => deps.jobs.deleteBackgroundRow(item.background.notificationID), {
            discard: true,
          }).pipe(Effect.andThen(woken ? deps.ring(chat) : Effect.void)),
      },
    )
  })

  return {
    told,
    wakes,
    add: (chat, item) => void lost.set(chat, [...(lost.get(chat) ?? []), item]),
    deliver: Effect.suspend(() =>
      Effect.forEach(
        lost,
        ([chat, items]) =>
          tell(chat, items).pipe(
            Effect.uninterruptible,
            // The rows stay for the next start, unless the chat was deleted meanwhile: its subagents went with it.
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.flatMap(deps.store.get(chat), (found) =>
                    found
                      ? Effect.logWarning("Failed to tell a session of its subagents' lost background work", {
                          sessionID: chat,
                          cause,
                        })
                      : Effect.forEach(items, (item) => deps.jobs.completeBackground(item.background.notificationID), {
                          discard: true,
                        }),
                  ),
            ),
          ),
        { discard: true },
      ),
    ),
  }
}

const INTRODUCTION = [
  "The server restarted, and background work these subagents were waiting for ended with it. They are asleep, and nothing else wakes them.",
  "Decide what still has to be done: go on with a subagent by a follow-up to its sessionID (one that another subagent started, through that one), give the rest to a fresh one, or leave it.",
  "What each lost is also in its own chat.",
  "",
].join("\n")

const describe = (
  chat: SessionSchema.ID,
  id: SessionSchema.ID,
  owner: SessionSchema.Info | undefined,
  items: ReadonlyArray<Item>,
) => {
  const by = owner?.parentID && owner.parentID !== chat ? `, started by ${owner.parentID}` : ""
  const named = items.slice(0, NAMED).map(({ background, recovery }) => {
    const line = SubagentCompletion.truncate(SubagentCompletion.line(recovery, id), COMMAND_LENGTH)
    return `  ${line}${background.status === "running" ? "" : ` (${background.status}; its chat has the result)`}`
  })
  const more = items.length > NAMED ? [`  - and ${items.length - NAMED} more`] : []
  const title = SubagentCompletion.clean(owner?.title ?? "Subagent")
  return [`- ${title} (${owner?.agent ?? "subagent"}, sessionID: ${id}${by})`, ...named, ...more].join("\n")
}
