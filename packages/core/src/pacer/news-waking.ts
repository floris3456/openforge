export * as PacerNewsWaking from "./news-waking.js"

import { Context, Effect, Layer, PubSub, Stream } from "effect"
import { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

// openforge: the chats at work that CLIProxyPacer named with news which would wake them. `PacerNews` marks them and takes
// the mark off as a step claims the news; a chat waiting in a call to a subagent hears of it here (`SessionArrivals`). A
// service of its own, as every chat's execution needs it: with `PacerNews` it would bring the connection to CPP along.

/** What a message with news says it is from (`metadata.source`). */
export const SOURCE = "pacer.news"
/** Chats marked at most; past it the one marked longest goes. */
export const CHATS = 1_000

export interface Interface {
  readonly mark: (sessionID: SessionID) => Effect.Effect<void>
  /** Takes the mark off; whether the chat had it. */
  readonly unmark: (sessionID: SessionID) => Effect.Effect<boolean>
  readonly has: (sessionID: SessionID) => Effect.Effect<boolean>
  /** Each chat as it is marked. */
  readonly marked: Stream.Stream<SessionID>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerNewsWaking") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // Oldest first.
    const chats = new Set<SessionID>()
    const marked = yield* PubSub.unbounded<SessionID>()
    return Service.of({
      mark: (sessionID) =>
        Effect.suspend(() => {
          chats.delete(sessionID)
          chats.add(sessionID)
          if (chats.size > CHATS) chats.delete(chats.values().next().value!)
          return PubSub.publish(marked, sessionID)
        }).pipe(Effect.asVoid),
      unmark: (sessionID) => Effect.sync(() => chats.delete(sessionID)),
      has: (sessionID) => Effect.sync(() => chats.has(sessionID)),
      marked: Stream.fromPubSub(marked),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
