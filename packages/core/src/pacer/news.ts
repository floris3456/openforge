export * as PacerNews from "./news.js"

import { createHash } from "node:crypto"
import { and, eq, sql } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import type { Session } from "../session.js"
import { SessionEvent } from "../session/event.js"
import { SessionMessage } from "../session/message.js"
import { SessionInboxTable, SessionMessageTable } from "../session/sql.js"
import { PacerEndpoint } from "./endpoint.js"
import { PacerHttp } from "./http.js"
import { PacerSessionID } from "./session-id.js"

// Blocker news (the workspace's spec `docs/specs/blocker-tasks.md`, section 4.2; CPP's capability `memory.news`): CPP
// keeps one row per event and chat to tell, and names the chats with news on its key's change stream (`news`) and in
// its pending list (`GET /pacer/v1/news`), which the connection reads at each connect. The install that holds a chat
// claims an idle chat's news at once, admits what it claimed as one queued synthetic message (workspace spec
// `docs/specs/nested-agents.md`, section 5: one message per burst), which starts a turn, and then acks it. Every
// install of the key hears the notice; another's lookup finds no such chat and claims nothing. A claim answered again
// (an ack lost) gives the same message id, which the inbox takes once. Nothing runs on a timer.
//
// A chat at work is never woken (workspace spec `docs/specs/standing-rules.md`, section 3; task rqm4g0gyr046): its news
// is held (`Service`) till the step under way ends, then claimed before the next request as a working chat's, which
// CPP also answers with what doesn't wake a chat (a standing rule), and goes in at the chat's end as one synthetic
// message, so the request's bytes before it stay (spec `frozen-prefix.md`). A turn that ends before another step has
// its news claimed as an idle chat's.

/** A chat CPP names: its UUID (`sessions.ext`), and the client's own id of it when CPP knows it. */
export const Named = Schema.Struct({ session: Schema.String, chat: Schema.optional(Schema.NullOr(Schema.String)) })
export type Named = typeof Named.Type
/** `GET /pacer/v1/news`: the key's chats with news not told. */
export const Pending = Schema.Struct({ sessions: Schema.Array(Named) })

/** One news item as a claim answers it: its line for the TUI (`summary`) and the text the chat is told. */
export const Item = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  task: Schema.String,
  blocked: Schema.optional(Schema.NullOr(Schema.String)),
  summary: Schema.String,
  text: Schema.String,
})
export type Item = typeof Item.Type
/**
 * `POST /pacer/v1/sessions/{uuid}/news`: the chat's news not told, oldest first, now claimed. Its body says
 * `working: true` for a chat at work, between two of its steps.
 */
export const Claimed = Schema.Struct({ items: Schema.Array(Item) })
/** `POST /pacer/v1/sessions/{uuid}/news/told`: how many were not told before. */
export const Told = Schema.Struct({ told: Schema.Number })
/** Most ids one ack names. */
export const ACKED = 100
/** How long the claim before a step may take before the step goes on without it. */
export const TIMEOUT = "2 seconds"
/** Chats held at most; past it the one held longest goes. */
export const CHATS = 1_000

const decodeNotice = Schema.decodeUnknownOption(Schema.fromJsonString(Pending))
const decodeIds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** The chats a `news` notice names; none from one it can't read. */
export function notice(data: string): ReadonlyArray<Named> {
  return Option.getOrUndefined(decodeNotice(data))?.sessions ?? []
}

/**
 * The session of this install CPP names: by the client's own id of it, else, named by its UUID alone (a subagent's
 * lead), by `held` (the connection's), the chats this process named lately, then the newest 200 sessions. Each must
 * have that UUID and be in this install's store: another install's chat, on this machine or another, is none.
 */
export const holder = Effect.fnUntraced(function* (sessions: Session.Interface, named: Named, held?: SessionID) {
  const uuid = named.session.toLowerCase()
  const stored = (id: string | null | undefined) =>
    typeof id === "string" && Schema.is(SessionID)(id) && PacerSessionID.make(id) === uuid
      ? sessions.get(id).pipe(
          Effect.map(() => id),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.succeed(undefined)
  if (named.chat) return yield* stored(named.chat)
  for (const id of [held, PacerSessionID.session(uuid)]) {
    const found = yield* stored(id)
    if (found) return found
  }
  const page = yield* sessions.list({ limit: 200 }).pipe(Effect.orElseSucceed(() => ({ data: [] })))
  return page.data.find((info) => PacerSessionID.make(info.id) === uuid)?.id
})

/**
 * Admits a claim's items into the chat's inbox as one queued synthetic message, and wakes the chat. Its id is the
 * item's for one, else made of all of theirs; a heading the items' texts share is said once.
 */
export const admit = (sessions: Session.Interface, sessionID: SessionID, items: ReadonlyArray<Item>) => {
  const [first, ...rest] = items
  if (first === undefined) return Effect.void
  return sessions
    .synthetic({
      sessionID,
      id: SessionMessage.ID.make(
        `msg_pacer_news_${
          rest.length === 0
            ? first.id
            : createHash("sha256")
                .update(items.map((item) => item.id).join("\n"))
                .digest("hex")
                .slice(0, 24)
        }`,
      ),
      text: textOf(items),
      description: items.map((item) => item.summary).join("; "),
      metadata: metadataOf(items),
      delivery: "queue",
    })
    .pipe(Effect.asVoid)
}

export interface Interface {
  /**
   * The connection's: CPP named the chat while it works. Its news waits for the step under way and goes in before the
   * next one ({@link Interface.between}).
   */
  readonly hold: (sessionID: SessionID) => Effect.Effect<void>
  /** Whether the chat's news was held and no step took it; it is held no more. */
  readonly release: (sessionID: SessionID) => Effect.Effect<boolean>
  /**
   * A step's, before its request is built: the news held for the chat, claimed as a working chat's, goes in at the
   * chat's end as one synthetic message, each item once, and is acked. A chat not held costs nothing. Never fails, and
   * waits at most {@link TIMEOUT} for the claim.
   */
  readonly between: (sessionID: SessionID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerNews") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const http = yield* PacerHttp.Service
    const endpoints = yield* PacerEndpoint.Service
    // Oldest first.
    const held = new Set<SessionID>()

    const between = Effect.fnUntraced(function* (sessionID: SessionID) {
      if (!held.delete(sessionID)) return
      const endpoint = yield* endpoints.get()
      if (endpoint === undefined) return
      const path = `/pacer/v1/sessions/${encodeURIComponent(PacerSessionID.make(sessionID))}/news`
      const items = (yield* http.post(path, { working: true }, Claimed, { endpoint, timeout: TIMEOUT })).body.items
      if (items.length === 0) return
      // A claim answered again after a lost ack holds items the chat already has.
      const known = yield* delivered(db, sessionID)
      const fresh = items.filter((item) => !known.has(item.id))
      if (fresh.length > 0)
        yield* bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: textOf(fresh),
          description: `Board news · ${fresh.map((item) => item.summary).join("; ")}`,
          metadata: { ...metadataOf(fresh), between: true },
        })
      for (let at = 0; at < items.length; at += ACKED)
        yield* http.post(`${path}/told`, { ids: items.slice(at, at + ACKED).map((item) => item.id) }, Told, {
          endpoint,
        })
    })

    return Service.of({
      hold: (sessionID) =>
        Effect.sync(() => {
          held.delete(sessionID)
          held.add(sessionID)
          if (held.size > CHATS) held.delete(held.values().next().value!)
        }),
      release: (sessionID) => Effect.sync(() => held.delete(sessionID)),
      // A help, never a condition of the step: a failure is logged and the step goes on.
      between: (sessionID) =>
        between(sessionID).pipe(
          Effect.catch((error) =>
            Effect.logWarning("CLIProxyPacer: the chat's news between two steps failed", {
              sessionID,
              reason: error.message,
            }),
          ),
          Effect.catchDefect((defect) =>
            Effect.logWarning("CLIProxyPacer: the chat's news between two steps failed", {
              sessionID,
              defect: String(defect),
            }),
          ),
        ),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Bus.node, Database.node, PacerEndpoint.node, PacerHttp.node],
})

/** The items' texts as one, a heading they share said once. */
function textOf(items: ReadonlyArray<Item>) {
  const [first, ...rest] = items
  if (first === undefined) return ""
  const heading = `${first.text.split("\n")[0]}\n`
  return [
    first.text,
    ...rest.map((item) => (item.text.startsWith(heading) ? item.text.slice(heading.length) : item.text)),
  ].join("\n")
}

function metadataOf(items: ReadonlyArray<Item>) {
  return {
    source: "pacer.news",
    ids: items.map((item) => item.id),
    kinds: items.map((item) => item.kind),
    tasks: items.map((item) => item.task),
  }
}

/** The ids of the news items the chat holds, in its messages or waiting in its inbox. */
const delivered = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionID) {
  const messages = yield* db
    .select({ ids: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.metadata.ids')` })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
        sql`json_extract(${SessionMessageTable.data}, '$.metadata.source') = 'pacer.news'`,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  const waiting = yield* db
    .select({ ids: sql<unknown>`json_extract(${SessionInboxTable.payload}, '$.metadata.ids')` })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        eq(SessionInboxTable.type, "synthetic"),
        sql`json_extract(${SessionInboxTable.payload}, '$.metadata.source') = 'pacer.news'`,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  return new Set([...messages, ...waiting].flatMap((row) => Option.getOrUndefined(decodeIds(row.ids)) ?? []))
})
