export * as PacerNews from "./news.js"

import { createHash } from "node:crypto"
import { and, eq, sql } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import type { Session } from "../session.js"
import { MemoryWait } from "../memory/wait.js"
import { SessionEvent } from "../session/event.js"
import { SessionMark } from "../session/mark.js"
import { SessionMessage } from "../session/message.js"
import { SessionInboxTable, SessionMessageTable } from "../session/sql.js"
import { PacerEndpoint } from "./endpoint.js"
import { PacerHttp } from "./http.js"
import { PacerNewsWaking } from "./news-waking.js"
import { PacerSessionID } from "./session-id.js"

// Blocker news (the workspace's spec `docs/specs/blocker-tasks.md`, section 4.2; CPP's capability `memory.news`): CPP
// keeps one row per event and chat to tell, and names the chats with news on its key's change stream (`news`) and in
// its pending list (`GET /pacer/v1/news`), which the connection reads at each connect. The install that holds a chat
// claims its news, admits what it claimed as one steered synthetic message (workspace spec
// `docs/specs/nested-agents.md`, section 5: one message per burst), which starts a turn in an idle chat and reaches one
// that started meanwhile at its next step, and then acks it. Every install of the key hears the notice; another's
// lookup finds no such chat and claims nothing. A claim answered again (an ack lost) gives the same message id, which
// the inbox takes once. Nothing runs on a timer.
//
// A chat at work when CPP names it (workspace spec `docs/specs/news-busy-chats.md`; CPP's capability
// `memory.news_steps`) is not claimed for then: the connection marks it (`Interface.defer`), and its next step claims
// its news with its rule news, so that CPP checks each item against the board as it is when it goes in, and puts them in
// at the chat's end, as rule news goes in; the step under way finishes first. Its task answers meanwhile tell what is
// still untold. A run that ends with the chat still marked wakes it as an idle chat is woken (`Interface.take`).
// An idle chat whose news CPP keeps back when it is named (its hour's wakes spent, or its parent without a place for it)
// is marked too: its next turn's first step takes them in, whatever starts it.
//
// Rule news (workspace spec `docs/specs/standing-rules.md`, section 3: a new, changed or ended rule) never wakes a
// chat. CPP names a chat with rule news on the stream as `rules`, never in its pending list; the install that holds the
// chat holds it (`Service`), and its next step claims the rule news as a working chat's (`working: true`, which CPP
// answers with rule news only, never with what wakes), puts it in at the chat's end as one synthetic message, so the
// request's bytes before it stay (spec `frozen-prefix.md`), then acks it. A chat at work hears it after the step under
// way; an idle one at its next step, unless its next task answer or prompt told it first.
//
// Quiet lines (the workspace's task y5030vqqa60c): news that wakes nobody, as a job's line. CPP names a chat with nothing
// else as `quiet`, on the stream and beside the pending list at each connect. The chat is marked (`Interface.quiet`),
// idle or not, and nothing is claimed, woken or moved for it: its next step, whatever starts it, claims them as above.

/** A chat CPP names: its UUID (`sessions.ext`), and the client's own id of it when CPP knows it. */
export const Named = Schema.Struct({ session: Schema.String, chat: Schema.optional(Schema.NullOr(Schema.String)) })
export type Named = typeof Named.Type
/**
 * `GET /pacer/v1/news`: the key's chats with news not told that would wake them, and those with quiet lines only
 * (`quiet`, absent from a CPP before them).
 */
export const Pending = Schema.Struct({ sessions: Schema.Array(Named), quiet: Schema.optional(Schema.Array(Named)) })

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
 * `POST /pacer/v1/sessions/{uuid}/news`: the chat's news not told, oldest first, now claimed. A claim whose body says
 * `working: true`, made by a step, answers the chat's rule news only, and with `news: true` its other news too, counting
 * no wake; any other, its news that wakes it only.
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
 * have that UUID and be in this install's store: another install's chat, on this machine or another, is none. An
 * archived chat is none either: a chat moved to another home leaves its copy here archived, with the same UUID, and only
 * the moved chat takes its news (the workspace's task ag94hmhh608w).
 */
export const holder = Effect.fnUntraced(function* (sessions: Session.Interface, named: Named, held?: SessionID) {
  const uuid = named.session.toLowerCase()
  const stored = (id: string | null | undefined) =>
    typeof id === "string" && Schema.is(SessionID)(id) && PacerSessionID.make(id) === uuid
      ? sessions.get(id).pipe(
          Effect.map((info) => (info.time.archived ? undefined : id)),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.succeed(undefined)
  if (named.chat) return yield* stored(named.chat)
  for (const id of [held, PacerSessionID.session(uuid)]) {
    const found = yield* stored(id)
    if (found) return found
  }
  const page = yield* sessions.list({ limit: 200, archived: false }).pipe(Effect.orElseSucceed(() => ({ data: [] })))
  return page.data.find((info) => PacerSessionID.make(info.id) === uuid)?.id
})

/**
 * Admits a claim's items into the chat's inbox as one steered synthetic message, and wakes the chat: one that started
 * work meanwhile has it at its next step. Its id is the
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
      delivery: "steer",
    })
    .pipe(Effect.asVoid)
}

export interface Interface {
  /**
   * The connection's: CPP named the chat with rule news (`rules`). It waits for the chat's next step, the step under
   * way finished first, and goes in then ({@link Interface.between}); nothing wakes the chat.
   */
  readonly hold: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * The connection's: CPP named a chat with news that can't wake it now (it is at work, or CPP keeps them back), from a
   * CPP with `memory.news_steps`. Its next step takes the news in with its rule news ({@link Interface.between}).
   * `wakes`: only its being at work keeps them from waking it, as CPP names a chat only while its news would. A chat that
   * waits in a call to a subagent then hears of them at once (`PacerNewsWaking`, `SessionArrivals`).
   */
  readonly defer: (sessionID: SessionID, wakes?: boolean) => Effect.Effect<void>
  /**
   * The connection's: CPP named a chat, at work or idle, with news that wakes nobody. Its next step takes them in
   * ({@link Interface.between}); no call it waits in moves for them, and a run's end leaves the mark
   * ({@link Interface.take}).
   */
  readonly quiet: (sessionID: SessionID) => Effect.Effect<void>
  /**
   * The connection's, once a chat's run ended: whether it was still marked by {@link Interface.defer}, no step having
   * taken its news; the mark goes. The connection then wakes it with its news as an idle chat.
   */
  readonly take: (sessionID: SessionID) => Effect.Effect<boolean>
  /**
   * Which of the news items `ids` the chat already holds, in its messages or waiting in its inbox: a claim may answer one
   * again (a step's claim not acked yet, an ack lost), and each goes in once.
   */
  readonly known: (sessionID: SessionID, ids: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>>
  /**
   * A step's, before its request is built: the rule news of a chat held, and the news of one marked by
   * {@link Interface.defer}, claimed as a working chat's, go in at the chat's end as one synthetic message, each item
   * once, and are acked; so do its quiet lines ({@link Interface.quiet}). A chat neither held nor marked costs nothing.
   * Never fails, and waits at most {@link TIMEOUT} for the claim; a marked chat whose claim failed stays marked. A
   * prompt that waits, `since` when it came in, waits no longer than for memory (`MemoryWait`): a chat it leaves no time
   * for stays held and marked for its next step.
   */
  readonly between: (sessionID: SessionID, since?: number) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerNews") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const http = yield* PacerHttp.Service
    const endpoints = yield* PacerEndpoint.Service
    // Oldest first: the chats with rule news, those marked with news a step takes in, and those with quiet lines.
    const held = new Set<SessionID>()
    const due = new Set<SessionID>()
    const quiet = new Set<SessionID>()
    // Those of `due` whose news would wake them.
    const waking = yield* PacerNewsWaking.Service

    const between = Effect.fnUntraced(function* (sessionID: SessionID, since?: number) {
      if (!held.has(sessionID) && !due.has(sessionID) && !quiet.has(sessionID))
        return yield* Effect.asVoid(waking.unmark(sessionID))
      if ((yield* MemoryWait.left(since)) === 0) return
      const news = due.delete(sessionID)
      const lines = quiet.delete(sessionID)
      const wakes = yield* waking.unmark(sessionID)
      const rules = held.delete(sessionID)
      const path = `/pacer/v1/sessions/${encodeURIComponent(PacerSessionID.make(sessionID))}/news`
      const claimed = yield* MemoryWait.within(
        Effect.gen(function* () {
          const endpoint = yield* endpoints.get()
          if (endpoint === undefined) return undefined
          const body = news || lines ? { working: true, news: true } : { working: true }
          const items = (yield* http.post(path, body, Claimed, { endpoint, timeout: TIMEOUT })).body.items
          // A claim answered again after a lost ack holds items the chat already has.
          return { endpoint, items, known: yield* delivered(db, sessionID, items.map((item) => item.id)) }
        }),
        since,
      ).pipe(
        Effect.onError(() =>
          Effect.suspend(() => {
            if (lines) add(quiet, sessionID)
            return news ? defer(sessionID, wakes) : Effect.void
          }),
        ),
      )
      if (Option.isNone(claimed)) {
        if (rules) add(held, sessionID)
        if (lines) add(quiet, sessionID)
        if (news) yield* defer(sessionID, wakes)
        return
      }
      if (claimed.value === undefined || claimed.value.items.length === 0) return
      const { endpoint, items, known } = claimed.value
      const fresh = items.filter((item) => !known.has(item.id))
      if (fresh.length > 0)
        yield* bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: textOf(fresh),
          description: `Board news · ${fresh.map((item) => item.summary).join("; ")}`,
          metadata: { ...metadataOf(fresh), between: true },
        })
      // An ack that is cut short is one that is lost: the news comes again, and is known.
      yield* MemoryWait.within(
        Effect.gen(function* () {
          for (let at = 0; at < items.length; at += ACKED)
            yield* http.post(`${path}/told`, { ids: items.slice(at, at + ACKED).map((item) => item.id) }, Told, {
              endpoint,
            })
        }),
        since,
      )
    })

    const defer = Effect.fnUntraced(function* (sessionID: SessionID, wakes = false) {
      add(due, sessionID)
      if (wakes) yield* waking.mark(sessionID)
    })

    return Service.of({
      hold: (sessionID) => Effect.sync(() => add(held, sessionID)),
      defer,
      quiet: (sessionID) => Effect.sync(() => add(quiet, sessionID)),
      take: (sessionID) => Effect.map(waking.unmark(sessionID), () => due.delete(sessionID)),
      known: (sessionID, ids) => delivered(db, sessionID, ids),
      // A help, never a condition of the step: a failure is logged and the step goes on.
      between: (sessionID, since) =>
        between(sessionID, since).pipe(
          Effect.catch((error) =>
            Effect.logWarning("CLIProxyPacer: the chat's news before its step failed", {
              sessionID,
              reason: error.message,
            }),
          ),
          Effect.catchDefect((defect) =>
            Effect.logWarning("CLIProxyPacer: the chat's news before its step failed", {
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
  deps: [Bus.node, Database.node, PacerEndpoint.node, PacerHttp.node, PacerNewsWaking.node],
})

/** Puts the chat last among `chats`, the one there longest going past {@link CHATS}. */
function add(chats: Set<SessionID>, sessionID: SessionID) {
  chats.delete(sessionID)
  chats.add(sessionID)
  if (chats.size > CHATS) chats.delete(chats.values().next().value!)
}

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
    source: PacerNewsWaking.SOURCE,
    ids: items.map((item) => item.id),
    kinds: items.map((item) => item.kind),
    tasks: items.map((item) => item.task),
  }
}

/** Which of the news items `ids` the chat holds, in its messages or waiting in its inbox. */
const delivered = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: SessionID,
  ids: ReadonlyArray<string>,
) {
  if (ids.length === 0) return new Set<string>()
  const marked = yield* SessionMark.has(db, sessionID, ids.map(SessionMark.news))
  const held = ids.filter((id) => marked.has(SessionMark.news(id)))
  if (held.length === ids.length) return new Set(held)
  const messages = yield* db
    .select({ ids: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.metadata.ids')` })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
        SessionMark.unmarked(sessionID),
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
  return new Set([
    ...held,
    ...[...messages, ...waiting].flatMap((row) => Option.getOrUndefined(decodeIds(row.ids)) ?? []),
  ])
})
