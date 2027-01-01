export * as PacerConnection from "./connection.js"

import { isDeepStrictEqual } from "node:util"
import { Clock, Context, DateTime, Effect, Exit, Layer, Option, Queue, Result, Schema, Scope, Stream } from "effect"
import { makeParser } from "effect/encoding/Sse"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Model } from "@opencode/schema/model"
import { Pacer } from "@opencode/schema/pacer"
import { Event as JobEvent } from "@opencode/schema/job"
import { Push } from "@opencode/schema/push"
import type { SessionID } from "@opencode/schema/session-id"
import { PhoneAttention } from "../attention/phone.js"
import { Bus } from "../bus.js"
import { Job } from "../job.js"
import { PushList } from "../push/list.js"
import { Session } from "../session.js"
import { SessionEvent } from "../session/event.js"
import { SubagentCaps } from "../session/subagent-caps.js"
import { PacerEndpoint } from "./endpoint.js"
import { PacerEnv } from "./env.js"
import { PacerHttp } from "./http.js"
import { PacerModels } from "./models.js"
import { PacerNews } from "./news.js"
import { PacerNotices } from "./notices.js"
import { PacerAttention } from "./attention.js"
import { PacerHeld } from "./held.js"
import { PacerReviews } from "./reviews.js"
import { PacerBadges } from "./badges.js"
import { PacerSessionID } from "./session-id.js"
import { PacerStatus } from "./status.js"
import { PacerWakes } from "./wakes.js"
import { PacerWarmth } from "./warmth.js"
import { PacerWire } from "./wire.js"

// The service's one connection to CPP, which every TUI reads through the `pacer.*` routes of `server.experimental`.
// It follows CPP's change stream, reads the accounts, the chats' views and their requests, sets the chats' switches,
// tells CPP of the chats' events, and publishes the `pacer.*` events (`Pacer.Event`). The request rows it reads go to the
// cache notices (`PacerNotices`). Fields may be added; none may be removed or renamed without the server's handler and
// the TUI.
//
// What it costs: the session events of every chat reach it, and a chat CPP does not know costs one map lookup per
// event, and one read of CPP once a job runs for it or it changes (a title, a model, its deletion): CPP lists only its
// newest chats, so after a restart one it left out is asked for (`known`). All of CPP's reads and writes run beside
// the chats, never in a step's path: a chat with work is put on one queue (once, however often it is marked), which
// `READERS` fibers drain; a chat's work runs in order and reads its view only when one was asked for, at most once per
// drain, so a view asked for many times costs one read. A step reads nothing. Notices coalesce the same way, one
// pending read per kind. Nothing runs on a timer while CPP is up but a chat's activity, told again every `RENEW_MS`
// while its work lasts: when no chat runs, the only traffic is the open stream.

/** CPP can't answer now: it isn't set up, is unreachable, or has no pacer, and nothing read before can stand in. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("PacerConnection.Unavailable", {
  state: Pacer.State,
  reason: Schema.String,
}) {
  override get message() {
    return `CLIProxyPacer can't answer: ${this.reason}`
  }
}

export interface RequestsInput {
  readonly filter: Pacer.Filter
  /** The `cursor` of the page before, for the next, older page. */
  readonly cursor?: string
  /** Rows per page: 50 when absent, at most 500. */
  readonly limit?: number
  /**
   * openforge: a request the list answered before: only the rows CPP stored after it. Taken when this service still
   * holds that request's row; the answer then names it as `after`. Not with `cursor`.
   */
  readonly after?: string
}

export interface Interface {
  /** The connection now. Never waits on CPP. */
  readonly status: () => Effect.Effect<Pacer.Status>
  /** What CPP was told of the chats' wakes on this connection (`PacerWakes`), as now. Never waits on CPP. */
  readonly wakes: () => Effect.Effect<Wakes>
  /**
   * Whether the connection has work asked for or under way: a chat's work, a read, a call to CPP not answered yet. Its
   * timers (a renewal, a retry, the next read of the meters) don't count.
   */
  readonly busy: () => Effect.Effect<boolean>
  /**
   * Every account the key sees, as last held. Never waits on CPP: the meters come with the state read at each connect,
   * before the pacer is on, and are read again after CPP's `reading` notices. Undefined before the first read since
   * CPP was set up.
   */
  readonly accounts: () => Effect.Effect<Pacer.Accounts | undefined>
  /**
   * CPP's models by the providers whose accounts serve them, from the catalog as last read (`PacerModels.served`);
   * `pacer.models.updated` follows each change. Never waits on CPP. Undefined while no catalog with the pacer is held.
   */
  readonly models: () => Effect.Effect<Pacer.Models | undefined>
  /**
   * The chat's view, held from the last read (its `asOf` says when), answered at once: never waits on CPP. Views are
   * read on demand (spec section 3): when the held one may be out of date (after a step of the chat through CPP, CPP
   * listing it with requests, an account generation or a settings time the view hasn't seen or leaving it out of its
   * list, a compaction, a reconnect, CPP's `reading` or `settings` notices) or none is held, and the pacer is on, this
   * starts one read in the background,
   * through the chats' queue, and `pacer.chat.updated` follows if it changed. A TUI showing the chat asks at each of
   * its step ends; a step itself reads nothing. One openforge compacted drops its "compacts at" at once. Undefined when
   * none is held, and from then on when CPP knows nothing of the chat.
   */
  readonly chat: (sessionID: SessionID) => Effect.Effect<Pacer.Chat | undefined>
  /** Sets the chat's switches on CPP and answers its view after the change. */
  readonly update: (sessionID: SessionID, input: Pacer.ChatUpdate) => Effect.Effect<Pacer.Chat, Unavailable>
  /**
   * The compaction settings for all of the key's chats (the asks, who writes the summaries, whether they keep the user's
   * messages), as they apply at its level; always read from CPP.
   */
  readonly settings: () => Effect.Effect<Pacer.Settings, Unavailable>
  /**
   * Sets the compaction settings for all of the key's chats at its level and answers them after the change. A value equal
   * to what CPP applies without the key's own (the server's, else the default) clears the key's own instead of being
   * stored. The views held may have changed with them: each is read again when next asked for. A change of nothing
   * writes nothing.
   */
  readonly updateSettings: (input: Pacer.SettingsUpdate) => Effect.Effect<Pacer.Settings, Unavailable>
  /**
   * One page of the chat's requests with its subagents', newest first, always read from CPP: the TUI holds the first
   * page itself and reads it again on `pacer.requests.updated`.
   */
  readonly requests: (sessionID: SessionID, input: RequestsInput) => Effect.Effect<Pacer.Requests, Unavailable>
  /**
   * What changed in one request's prompt (`Pacer.Request.id`): from the last 50 read, else read from CPP. Undefined
   * when CPP has no request with that ID for the key, and at once, reading nothing, for a request that goes by its row
   * (`Pacer.promptless`): it sent no prompt.
   */
  readonly prompt: (requestID: string) => Effect.Effect<Pacer.PromptChange | undefined, Unavailable>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerConnection") {}

/** The first wait before connecting again; it doubles after each failed or short-lived try, up to the most. */
export const RECONNECT_MS = 1_000
export const MAX_RECONNECT_MS = 30_000
/** CPP sends a heartbeat every 25 s; a stream silent this long is gone. */
export const SILENCE_MS = 60_000
/** The meters are read again at most this often. */
export const METERS_MS = 10_000
/**
 * A chat's `active` is told again this often while its work lasts: CPP ends an activity not renewed within 45 minutes,
 * so a service that died keeps no chat warm.
 */
export const RENEW_MS = 20 * 60_000

/**
 * A chat's work that stopped on a call CPP didn't answer in time, while its stream stayed up, runs again this much
 * later: what it had to tell (its activity, an event, its duration) is told then, not only at the next reconnect or
 * the chat's next change (0.0.141's suites: an `active` answered too late left a working chat with nothing on CPP).
 */
export const RETRY_MS = 30_000
/**
 * What a wait held its chat's `pings.duration_minutes` at until CPP took the chat's activity (2026-11-21), or the chat's
 * normal duration (what CPP gives it without its own) when that is longer. Still held for a CPP that refuses the activity
 * events; a chat still holding it otherwise, from an earlier openforge, is cleared.
 */
export const WAIT_MINUTES = 240
/**
 * What openforge held a chat at while a background command, subagent or image of it ran, from 2026-11-10 (the owner:
 * "the ping timer should be an hour instead of the default 30 minutes") until 2026-11-21, when such a chat kept its
 * normal duration instead (the owner: "it should just be the same as the normal duration"). A chat still holding it
 * from an earlier openforge is cleared.
 */
export const LEGACY_JOB_MINUTES = 60
/** Fibers that run the chats' work, and so the most reads and writes to CPP at once for them. */
export const READERS = 4
/** Chats held at most; the oldest without pending work go first. */
export const CHATS = 1_000
/**
 * The most chats CPP lists (`GET /pacer/v1/sessions`, newest first, its most): there is no page after it, so with more
 * active chats the oldest, the nearest to cold, are left out.
 */
export const LISTED = 100
/** What-changed answers held. */
export const PROMPTS = 50
/**
 * Request rows held from the chats' pages, so that what changed knows which request it is compared with, and each with
 * the time first answered for it.
 */
export const ROWS = 1_000
/** CPP's UUIDs of chats with new requests this service didn't know yet, held at most. */
export const UNNAMED = 200

const provider: string = PacerEndpoint.id

const followed = [
  SessionEvent.Step.Started,
  SessionEvent.Step.Streamed,
  SessionEvent.Tool.Input.Started,
  SessionEvent.Tool.Called,
  SessionEvent.Tool.Success,
  SessionEvent.Tool.Failed,
  SessionEvent.Execution.Succeeded,
  SessionEvent.Execution.Failed,
  SessionEvent.Execution.Interrupted,
  SessionEvent.Deleted,
  SessionEvent.ModelSelected,
  SessionEvent.AgentSelected,
  SessionEvent.Renamed,
  SessionEvent.RevertEvent.Staged,
  SessionEvent.Compaction.Ended,
  SessionEvent.Compaction.Failed,
  SessionEvent.UsageRecorded,
] as const
type Followed = Bus.SubscribePayload<typeof followed>

/** The events that end a chat's pings; each is told once until the chat's next step. */
type Stopping = "closed" | "compacted" | "reverted" | "agent_switched"
type ChatEvent =
  | { readonly type: Stopping }
  | { readonly type: "model_changed"; readonly model: string | null }
  | { readonly type: "label"; readonly label: string }
  | {
      readonly type: "tool_calls"
      readonly call_id: string
      readonly tool: string
      readonly calls: ReadonlyArray<typeof InnerCall.Type>
    }

/** The calls a Code Mode program made, as its `execute` call's metadata keeps them (`CodeModeTool`'s rows). */
const InnerCall = Schema.Struct({
  tool: Schema.String,
  status: Schema.Literals(["running", "completed", "error"]),
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
const decodeInnerCalls = Schema.decodeUnknownOption(Schema.Array(InnerCall))
/** The most calls one `tool_calls` event carries (CPP answers 400 to more), the first in the order they started. */
export const INNER_CALLS = 2_000

/** An event told while `held` waits to be: it takes its place when of its type, and for `tool_calls` of its call. */
const replaces = (event: ChatEvent, held: ChatEvent) =>
  held.type === event.type &&
  (held.type !== "tool_calls" || event.type !== "tool_calls" || held.call_id === event.call_id)

interface Info {
  readonly parentID?: SessionID
  readonly agent?: string
  readonly title?: string
  readonly created?: number
}

/** The chats' wakes as told to CPP: each chat's next wake by its UUID, and whether CPP takes them (undefined until it
 *  answered one on this connection). */
export interface Wakes {
  readonly told: ReadonlyMap<string, number>
  readonly taken: boolean | undefined
}

/** One chat this service holds something for. */
interface Chat {
  readonly sessionID: SessionID
  /** Its UUID on CPP (`X-Pacer-Session`). */
  readonly uuid: string
  /** CPP has it: a step of it went through CPP, or CPP named it. Events of any other chat are not followed. */
  on: boolean
  /** Its current step goes through CPP. */
  step: boolean
  /** From the session store, read once; undefined until then. */
  info: Info | undefined
  /** Its title as last seen, when renamed since `info` was read. */
  title: string | undefined
  /** CPP's view as last read or merged, and the same in openforge's shape. */
  raw: PacerWire.View | undefined
  view: Pacer.Chat | undefined
  /**
   * The view may be out of date: a step went through CPP, CPP listed it with other marks (`PacerWire.marks`), it was
   * compacted, or a notice said so. It is read again only when asked for (spec section 3); a read clears it as it starts, so a step that ends
   * while it runs leaves the view stale.
   */
  stale: boolean
  /** CPP's requests, account generation and settings time for it as last read or listed (`PacerWire.marks`). */
  marks: string | undefined
  /** A read of the view is due. */
  read: boolean
  /** A read of the view is under way: one asked for meanwhile waits for it. */
  reading: boolean
  /** CPP said it changed while it was at work and no TUI showed it: its view is read once its run ends. */
  passed: boolean
  /** Its label was read from CPP or told in this process, or there was none to tell. */
  labelled: boolean
  /** A step of it through CPP streamed in this process (since CPP was last reached): its label may be told. */
  streamed: boolean
  /** CPP knew nothing of it at the last read. */
  missing: boolean
  /**
   * Neither a step of this run nor CPP's list named it: its view is read before anything is told of it, and what waits
   * is dropped when CPP has none (`known`).
   */
  ask: boolean
  /** CPP's number for it, for the request reads. */
  storeID: number | undefined
  /** Shell and subagent calls by call ID, from their start until they end. */
  readonly calls: Map<string, string>
  /** Code Mode's `execute` calls of its steps through CPP, by call ID, from their start until they end. */
  readonly programs: Map<string, string>
  /** The calls of `calls` being waited on: those in the foreground. */
  readonly waits: Set<string>
  /** Its background jobs still running (`Job.runningBackground`), as last counted. */
  jobs: number
  /** Its background jobs are to be counted again: a call or a run ended, a reconnect, or its activity is due again. */
  count: boolean
  /** What CPP was last told of its work on this connection: undefined before anything, and once CPP ended it. */
  activity: "active" | "inactive" | undefined
  /** When its last `active` was told: the renewal under way is that one's. */
  activeAt: number | undefined
  /** Its `active` is to be told again: `RENEW_MS` went by, CPP was reached again, or it may have ended it (`retell`). */
  renew: boolean
  /** `pings.duration_minutes` as CPP holds it, when known. */
  duration: number | null | undefined
  /** CPP's label for it, as last read or told. */
  label: string | undefined
  /** Its last `model_changed`: the model, or null for another provider's. */
  model: string | null | undefined
  /** Events to tell CPP, in order; one per type, and one `tool_calls` per call. */
  events: ChatEvent[]
  /** The stopping events told since its last step. */
  readonly stopped: Set<Stopping>
  /**
   * A subagent's run ended: its chat closes on CPP once `info` is read and no background job of it runs (a close ends
   * its activity on CPP, which a board watch reads as nothing of its own running).
   */
  ended: boolean
  /** Deleted: forgotten once its events are told. */
  removed: boolean
  /** CPP asked to compact it (`named`), or to look whether it asks (`check`). */
  compact: "named" | "check" | undefined
  /** Its subagents were looked up for its request rows. */
  children: boolean
  /** CPP recorded requests of it before this service knew it: the TUIs are told once its parents are known. */
  requests: boolean
}

/** The connection's own state. */
interface Link {
  endpoint: PacerEndpoint.Endpoint | undefined
  status: Pacer.Status
  /** When CPP last answered. */
  contact: number | undefined
  /** CPP's clock minus the service's: the middle of `bounds`. */
  offset: number
  /**
   * What CPP's answers say of it together: each answer's bounds (`Date` has whole seconds), intersected over every
   * answer since this CPP was set up, reconnects included, so the times shown hold still. Undefined before the first.
   */
  bounds: PacerHttp.Offset | undefined
  accounts: Pacer.Accounts | undefined
  /** Account aliases by `auth_index`, from the meters. */
  aliases: Map<string, string>
  /** The UUIDs of the chats CPP listed as active. */
  active: Set<string>
  /** The newest request row seen. */
  newest: number | undefined
  /**
   * CPP takes the chats' `active` and `inactive` (since 2026-11-21): undefined until it answered one on this
   * connection, false once it refused one as a type it doesn't know, when a wait holds its chat's duration instead.
   */
  events: boolean | undefined
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const endpoints = yield* PacerEndpoint.Service
    const models = yield* PacerModels.Service
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const notices = yield* PacerNotices.Service
    const attention = yield* PacerAttention.Service
    const reviews = yield* PacerReviews.Service
    const phones = yield* PushList.Service
    // Every view and list item names its chat's agent's badge (workspace spec agent-badges, 3.3).
    const badges = yield* PacerBadges.Service
    // Compaction reads the state there: it can't depend on this service.
    const shared = yield* PacerStatus.Service
    // A step reads there whether its chat's cache is still warm: it can't depend on this service either.
    const warmth = yield* PacerWarmth.Service
    // The chats' renewals sleep there.
    const scope = yield* Scope.Scope
    // The chats' .env values, handed to the instance each stream opens on (workspace spec env-redaction, section 3).
    const env = yield* Effect.serviceOption(PacerEnv.Service)
    // The chats with rule news, and the chats at work with news, which their next step takes in: the step can't depend
    // on this service.
    const news = yield* PacerNews.Service
    // When this install's automations will next wake each chat, which CPP's board watch reads (`wake` events).
    const wakes = yield* PacerWakes.Service
    // A subagent's wake by news waits while its parent's caps are full (workspace spec nested-agents, section 2).
    const caps = yield* Effect.serviceOption(SubagentCaps.Service)
    // The chats TUIs show: a chat at work costs a read at each change CPP names only while one does.
    const phone = yield* Effect.serviceOption(PhoneAttention.Service)

    const began = yield* Clock.currentTimeMillis
    const link: Link = {
      endpoint: undefined,
      status: { state: "unset", since: began, refused: false },
      contact: undefined,
      offset: 0,
      bounds: undefined,
      accounts: undefined,
      aliases: new Map(),
      active: new Set(),
      newest: undefined,
      events: undefined,
    }
    yield* shared.set(link.status)
    const chats = new Map<SessionID, Chat>()
    const byUuid = new Map<string, SessionID>()
    const prompts = new Map<string, Pacer.PromptChange>()
    // Request rows as CPP last answered them, by CPP's number, and CPP's number by request ID for those that have one;
    // and the time on this clock first answered for each, by CPP's number.
    const heldRows = new Map<number, PacerWire.Row>()
    const heldIDs = new Map<string, number>()
    const heldAt = new Map<number, number>()
    // A chat's first requests can reach CPP, and its notice this service, before the chat's step is published here: a
    // new chat's title and first step, or a chat continued after a restart.
    const unnamed = new Set<string>()

    const on = () => link.status.state === "on"
    const context = () => Effect.map(Clock.currentTimeMillis, (now) => ({ offset: link.offset, now }))
    const alias = (account: string) => link.aliases.get(account) ?? account

    const contact = (offset: PacerHttp.Offset | undefined) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        link.contact = now
        if (offset === undefined) return
        const held = link.bounds
        const low = held ? Math.max(held.low, offset.low) : offset.low
        const high = held ? Math.min(held.high, offset.high) : offset.high
        // Bounds that no longer meet: a clock jumped, CPP's or this one's. They start over from this answer.
        link.bounds = low <= high ? { low, high } : offset
        link.offset = Math.round((link.bounds.low + link.bounds.high) / 2)
      })

    const setStatus = Effect.fnUntraced(function* (next: {
      readonly state: Pacer.State
      readonly message?: string
      readonly refused?: boolean
    }) {
      const current = link.status
      const refused = next.refused === true
      if (current.state === next.state && current.message === next.message && current.refused === refused) return
      const now = yield* Clock.currentTimeMillis
      link.status = {
        state: next.state,
        since: current.state === next.state ? current.since : now,
        ...(link.contact !== undefined ? { asOf: link.contact } : {}),
        ...(next.message ? { message: next.message } : {}),
        refused,
      }
      yield* shared.set(link.status)
      yield* bus.publish(Pacer.Event.StatusChanged, { status: link.status })
    })

    const unavailable = (error?: PacerHttp.Error) =>
      new Unavailable({
        state: link.status.state,
        reason:
          error?.message ??
          (link.status.state === "unset"
            ? "it is not set up"
            : link.status.state === "no-pacer"
              ? "this proxy has no pacer"
              : (link.status.message ?? "it is unreachable")),
      })
    const requireOn = Effect.suspend(() => (on() ? Effect.void : Effect.fail(unavailable())))

    /** The calls to CPP not answered yet, the stream aside (`busy`). */
    let calls = 0
    const counted = <A, E, R>(call: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        calls++
        return call.pipe(Effect.ensuring(Effect.sync(() => void calls--)))
      })
    const get = <A, I>(path: string, schema: Schema.Codec<A, I>) =>
      Effect.gen(function* () {
        if (!link.endpoint) return yield* new PacerHttp.NotSetUp()
        const answer = yield* counted(http.get(path, schema, { endpoint: link.endpoint }))
        yield* contact(answer.offset)
        return answer.body
      })
    const send = <A, I>(method: "patch" | "post", path: string, body: unknown, schema: Schema.Codec<A, I>) =>
      Effect.gen(function* () {
        if (!link.endpoint) return yield* new PacerHttp.NotSetUp()
        const answer = yield* counted(http[method](path, body, schema, { endpoint: link.endpoint }))
        yield* contact(answer.offset)
        return answer.body
      })
    const sessionPath = (chat: Chat) => `/pacer/v1/sessions/${encodeURIComponent(chat.uuid)}`

    // ------------------------------------------------------------------ the chats held

    const ready = yield* Queue.unbounded<SessionID>()
    const queued = new Set<SessionID>()
    const running = new Set<SessionID>()
    const again = new Set<SessionID>()

    /** Puts the chat's work on the queue, once; a chat marked while its work runs runs again after. */
    const mark = (chat: Chat) => {
      if (running.has(chat.sessionID)) return void again.add(chat.sessionID)
      if (queued.has(chat.sessionID)) return
      queued.add(chat.sessionID)
      Queue.offerUnsafe(ready, chat.sessionID)
    }

    /** The chat's duration without its own (`effective.inherited`), in minutes, as its view last said. */
    const normal = (chat: Chat) => {
      const ms = chat.raw?.effective?.inherited?.ping_duration_ms
      return typeof ms === "number" ? Math.ceil(ms / 60_000) : undefined
    }

    /**
     * The duration the chat's waits want CPP to hold; null leaves CPP's own. Only a CPP that refused the activity events
     * is asked for one, and a background job wants none there, as before them.
     */
    const wanted = (chat: Chat) =>
      link.events === false && chat.waits.size > 0 ? Math.max(WAIT_MINUTES, normal(chat) ?? 0) : null

    /** The chat has work: a foreground wait, or a background job still running. */
    const working = (chat: Chat) => chat.waits.size > 0 || chat.jobs > 0

    /** What CPP is to be told of the chat's work now, if anything. */
    const activity = (chat: Chat) => {
      if (link.events === false || !chat.on) return undefined
      if (working(chat)) return chat.activity !== "active" || chat.renew ? "active" : undefined
      return chat.activity === "active" ? "inactive" : undefined
    }

    /**
     * CPP holds another duration than the one wanted. With none wanted, one set elsewhere stays, but not one a wait or an
     * earlier openforge's job set, nor one equal to the chat's normal duration, which is none of its own (as CPP's
     * session card reads it).
     */
    const misheld = (chat: Chat) => {
      const want = wanted(chat)
      if (want !== null) return chat.duration !== want
      return (
        chat.duration === WAIT_MINUTES ||
        chat.duration === LEGACY_JOB_MINUTES ||
        (typeof chat.duration === "number" && chat.duration === normal(chat))
      )
    }

    const pending = (chat: Chat) =>
      chat.ask ||
      chat.requests ||
      chat.events.length > 0 ||
      chat.read ||
      chat.ended ||
      chat.compact !== undefined ||
      chat.count ||
      activity(chat) !== undefined ||
      misheld(chat)

    const busy = (chat: Chat) =>
      pending(chat) ||
      working(chat) ||
      chat.activity === "active" ||
      queued.has(chat.sessionID) ||
      running.has(chat.sessionID)

    const forget = (chat: Chat) => {
      chats.delete(chat.sessionID)
      byUuid.delete(chat.uuid)
    }

    /** No chat CPP has was forgotten for room in this run. */
    let allHeld = true

    /** The chat, held from now on and moved to the newest end. */
    const touch = (sessionID: SessionID) => {
      const found = chats.get(sessionID)
      if (found) {
        chats.delete(sessionID)
        chats.set(sessionID, found)
        return found
      }
      const uuid = PacerSessionID.make(sessionID)
      const chat: Chat = {
        sessionID,
        uuid,
        on: false,
        step: false,
        info: undefined,
        title: undefined,
        raw: undefined,
        view: undefined,
        stale: false,
        marks: undefined,
        read: false,
        reading: false,
        passed: false,
        labelled: false,
        streamed: false,
        missing: false,
        ask: false,
        storeID: undefined,
        calls: new Map(),
        programs: new Map(),
        waits: new Set(),
        jobs: 0,
        count: false,
        activity: undefined,
        activeAt: undefined,
        renew: false,
        duration: undefined,
        label: undefined,
        model: undefined,
        events: [],
        stopped: new Set(),
        ended: false,
        removed: false,
        compact: undefined,
        children: false,
        requests: unnamed.delete(uuid),
      }
      chats.set(sessionID, chat)
      byUuid.set(chat.uuid, sessionID)
      if (chat.requests) mark(chat)
      if (chats.size > CHATS)
        for (const held of chats.values()) {
          if (chats.size <= CHATS) break
          if (busy(held)) continue
          allHeld &&= !held.on
          forget(held)
        }
      return chat
    }

    /**
     * The chat, for its rare events and its background jobs, unless CPP is known to have none. After a restart a chat
     * not seen yet is CPP's when CPP lists it; its list ends at the newest `LISTED`, so for any other CPP is asked
     * once, by its view, before anything is told of it (`Chat.ask`); one begun in this run is CPP's by its first step.
     */
    const known = (sessionID: SessionID) => {
      const chat = chats.get(sessionID)
      if (chat?.on) return chat
      const listed = link.active.has(PacerSessionID.make(sessionID))
      if (!listed && (!on() || chat?.missing)) return undefined
      const found = touch(sessionID)
      found.on = listed
      found.ask = !listed
      return found
    }

    const tell = (chat: Chat, event: ChatEvent) => {
      if (event.type !== "model_changed" && event.type !== "label" && event.type !== "tool_calls") {
        if (chat.stopped.has(event.type)) return
        chat.stopped.add(event.type)
      }
      // The label told is the chat's from now on: the same title again while CPP has not answered yet is no change.
      if (event.type === "label") chat.label = event.label
      chat.events = [...chat.events.filter((item) => !replaces(event, item)), event]
      mark(chat)
    }

    /** Tells CPP the calls a Code Mode program of the chat made, under their own names, once its `execute` ended. */
    const report = (chat: Chat, callID: string, metadata: Readonly<Record<string, unknown>> | undefined) => {
      const tool = chat.programs.get(callID)
      if (tool === undefined) return
      chat.programs.delete(callID)
      const calls = Option.getOrUndefined(decodeInnerCalls(metadata?.toolCalls))
      if (!calls?.length) return
      tell(chat, { type: "tool_calls", call_id: callID, tool, calls: calls.slice(0, INNER_CALLS) })
    }

    /** CPP ends the chat's activity with the pings, and so does a close: nothing more is told of it. */
    const endActivity = (chat: Chat) => {
      chat.activity = undefined
      chat.activeAt = undefined
      chat.renew = false
    }

    /**
     * A summary of the chat was answered. When that went through CPP, it ended the chat's activity there, also when the
     * summary was of no use here or is kept for later: the work that goes on is told again.
     */
    const retell = (sessionID: SessionID) => {
      const chat = chats.get(sessionID)
      if (!chat?.on) return
      chat.renew = true
      mark(chat)
    }

    const close = (chat: Chat) => {
      tell(chat, { type: "closed" })
      chat.waits.clear()
      chat.calls.clear()
      chat.programs.clear()
      chat.jobs = 0
      chat.count = false
      endActivity(chat)
      chat.raw = undefined
      chat.view = undefined
    }

    const labelOf = (chat: Chat) => {
      const title = chat.title ?? chat.info?.title
      return title ? truncate(title, 200) : undefined
    }

    /** Converts the held view, and tells the TUIs when it changed. */
    const setView = Effect.fnUntraced(function* (chat: Chat) {
      if (!chat.raw) return
      const next = PacerWire.chat(chat.raw, chat.sessionID, { ...(yield* context()), alias })
      const changed = !chat.view || !isDeepStrictEqual({ ...chat.view, asOf: 0 }, { ...next, asOf: 0 })
      chat.view = next
      yield* warmth.set(next)
      if (changed) yield* bus.publish(Pacer.Event.ChatUpdated, { chat: next })
    })

    /** Holds a view CPP answered (`fresh` cleared its staleness as it was asked for). */
    const hold = Effect.fnUntraced(function* (chat: Chat, view: PacerWire.View) {
      yield* badges.learn(chat.uuid, view)
      chat.raw = view
      chat.on = true
      chat.labelled = true
      chat.marks = PacerWire.marks(view) ?? chat.marks
      chat.missing = false
      if (typeof view.session_id === "number") chat.storeID = view.session_id
      const duration = view.settings?.["pings.duration_minutes"]
      if (typeof duration === "number" || duration === null) chat.duration = duration
      chat.label = typeof view.label === "string" ? view.label : undefined
      yield* setView(chat)
      const label = labelOf(chat)
      if (label && label !== chat.label) tell(chat, { type: "label", label })
      // A duration of ours this process didn't set (a wait or job of an earlier one) is set right, and so is a wait's 4
      // hours once the view says the chat's normal duration is longer.
      if (misheld(chat)) mark(chat)
    })

    /**
     * Merges the live part of a chat CPP listed into its held view. What the list doesn't carry (when it compacts, the
     * next use, a forced move, the switches) changes with a request, a ping or a compaction among them, a move, or a
     * write to its settings: a chat whose requests, generation or settings time moved is stale, read again when asked
     * for (spec section 3).
     */
    const merge = Effect.fnUntraced(function* (item: PacerWire.Listed) {
      const uuid = item.id.toLowerCase()
      link.active.add(uuid)
      const sessionID = byUuid.get(uuid)
      const chat = sessionID && chats.get(sessionID)
      if (!chat) return
      chat.on = true
      if (typeof item.session_id === "number") chat.storeID = item.session_id
      if (!chat.raw) return
      // A list read before the view held now is older than it.
      if (
        typeof item.requests === "number" &&
        typeof chat.raw.requests === "number" &&
        item.requests < chat.raw.requests
      )
        return
      const marks = PacerWire.marks(item)
      if (marks !== undefined && marks !== chat.marks) {
        chat.marks = marks
        chat.stale = true
      }
      // The list has no next use or forced move: those held were for the model and account the view named. Another
      // model or account drops them, and the view is read again when asked.
      const moved = (item.model && item.model !== chat.raw.model) || (item.account && item.account !== chat.raw.account)
      if (moved) chat.stale = true
      chat.raw = {
        ...chat.raw,
        warm: item.warm,
        warm_until: item.warm_until,
        pings: item.pings,
        ...(item.account ? { account: item.account } : {}),
        ...(item.model ? { model: item.model } : {}),
        ...(moved ? { next_use: null, force_use: null } : {}),
      }
      yield* setView(chat)
    })

    /** Whether CPP answered (else the work is left for the reconnect); a refused write is dropped. */
    const answered = (what: string) => (error: PacerHttp.Error) =>
      error._tag === "PacerHttp.Unreachable" || error._tag === "PacerHttp.NotSetUp"
        ? Effect.succeed(false)
        : Effect.logWarning(`CLIProxyPacer refused ${what}`, { reason: error.message }).pipe(Effect.as(true))

    /**
     * Runs a request whose answer is the chat's view: it is no longer stale as the request goes out, and stale again
     * when no view came back, unless CPP has none.
     */
    const fresh = <A, E, R>(chat: Chat, request: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const stale = chat.stale
        chat.stale = false
        chat.reading = true
        return request.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              chat.reading = false
              // `false`: CPP did not answer.
              if (!chat.missing && !(Exit.isSuccess(exit) && exit.value !== false)) chat.stale ||= stale
            }),
          ),
        )
      })

    const readView = (chat: Chat) =>
      fresh(
        chat,
        get(sessionPath(chat), PacerWire.View).pipe(
          Effect.flatMap((view) => hold(chat, view)),
          Effect.as(true),
          Effect.catchTag("PacerHttp.NotFound", () =>
            Effect.sync(() => {
              chat.missing = true
              chat.raw = undefined
              chat.view = undefined
              return true
            }),
          ),
          Effect.catch(answered("a chat's view")),
        ),
      )

    const patch = (chat: Chat, body: Record<string, unknown>) =>
      fresh(
        chat,
        send("patch", sessionPath(chat), body, PacerWire.View).pipe(
          Effect.flatMap((view) => hold(chat, view)),
          Effect.as(true),
          Effect.catch(answered("a chat's settings")),
        ),
      )

    const post = (chat: Chat, event: ChatEvent) =>
      send("post", `${sessionPath(chat)}/events`, event, Schema.Unknown).pipe(
        // The events that end its pings end its activity there: work that goes on is told again.
        Effect.tap(() =>
          Effect.sync(() => {
            if (event.type !== "label" && event.type !== "tool_calls" && event.type !== "closed") chat.renew = true
          }),
        ),
        Effect.as(true),
        Effect.catch(answered(`a chat's ${event.type} event`)),
      )

    /**
     * Tells CPP of the chat's work, and while it lasts, when to tell it again. A CPP before 2026-11-21 refuses the type
     * as one it doesn't know: it is asked no more on this connection, and a wait holds its chat's duration instead. Whether
     * CPP answered, as {@link answered}; one refused otherwise is told again only once its renewal is due.
     */
    const signal = Effect.fnUntraced(function* (chat: Chat, type: "active" | "inactive") {
      // What asks for it again while this one is on its way counts for the next.
      const renew = chat.renew
      chat.renew = false
      const result = yield* send("post", `${sessionPath(chat)}/events`, { type }, Schema.Unknown).pipe(Effect.result)
      if (Result.isFailure(result) && unknownType(result.failure)) {
        if (link.events !== false)
          yield* Effect.logInfo(
            "CLIProxyPacer doesn't know the chats' activity events: a wait holds its chat's ping duration instead",
            { reason: result.failure.message },
          )
        link.events = false
        return true
      }
      if (Result.isFailure(result) && !(yield* answered(`a chat's ${type} event`)(result.failure))) {
        chat.renew ||= renew
        return false
      }
      if (Result.isSuccess(result)) link.events = true
      chat.activity = type
      if (type === "inactive") {
        chat.activeAt = undefined
        return true
      }
      const at = yield* Clock.currentTimeMillis
      chat.activeAt = at
      yield* Effect.sleep(RENEW_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            // Another `active` since, an `inactive` or a close: that one's renewal or none.
            if (chat.activeAt !== at) return
            chat.renew = true
            chat.count = true
            mark(chat)
          }),
        ),
        Effect.forkIn(scope),
      )
      return true
    })

    const lookup = (sessionID: SessionID) =>
      sessions.get(sessionID).pipe(
        Effect.map(
          (info): Info => ({
            ...(info.parentID ? { parentID: info.parentID } : {}),
            ...(info.agent ? { agent: info.agent } : {}),
            ...(info.title ? { title: info.title } : {}),
            created: DateTime.toEpochMillis(info.time.created),
          }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      )

    /**
     * The models to compact the chat with, first choice first, or why it must not be compacted now: a step running or
     * queued keeps it warm. Only its own model on CPP reads its warm cache (spec section 6), never a compaction model
     * set elsewhere: the one its last answer came from, then the one selected since, if another on CPP.
     */
    const compactWith = Effect.fnUntraced(function* (sessionID: SessionID) {
      if ((yield* sessions.active).has(sessionID)) return "it is running"
      const inbox = yield* sessions.inbox(sessionID).pipe(Effect.orElseSucceed(() => undefined))
      if (inbox === undefined) return "it is gone"
      if (inbox.length > 0) return "it has queued input"
      // Session.compact would commit a staged revert first.
      const info = yield* sessions.get(sessionID).pipe(Effect.orElseSucceed(() => undefined))
      if (info?.revert) return "it has a staged revert"
      if (info?.model && info.model.providerID !== provider) return "its model is no longer on CLIProxyPacer"
      const [last] = yield* sessions
        .messages({ sessionID, type: "assistant", order: "desc", limit: 1 })
        .pipe(Effect.orElseSucceed(() => []))
      const answered = last?.type === "assistant" && last.model.providerID === provider ? last.model : undefined
      const models: Model.Ref[] = []
      for (const model of [answered, info?.model])
        if (model && !models.some((pick) => sameModel(pick, model))) models.push(model)
      return models.length > 0 ? models : "its last answer did not come through CLIProxyPacer"
    })

    const compact = Effect.fnUntraced(function* (chat: Chat) {
      const ask = chat.compact
      chat.compact = undefined
      if (ask === "check" && chat.view?.compactAt === undefined) return
      const models = yield* compactWith(chat.sessionID)
      if (typeof models === "string")
        return yield* Effect.logInfo(`CLIProxyPacer asked to compact a chat; left alone: ${models}`, {
          sessionID: chat.sessionID,
        })
      yield* sessions.compact({ sessionID: chat.sessionID, models }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("could not compact a chat CLIProxyPacer asked to", {
            sessionID: chat.sessionID,
            reason: error.message,
          }),
        ),
      )
    })

    /** The chat and its parents, from the store where not held: a subagent's requests are also its parents'. */
    const lineage = Effect.fnUntraced(function* (sessionID: SessionID) {
      const ids: SessionID[] = []
      for (let id: SessionID | undefined = sessionID; id && ids.length < 8; ) {
        ids.push(id)
        const held = chats.get(id)
        if (held && held.info === undefined) held.info = yield* lookup(id)
        id = held?.info?.parentID
      }
      return ids
    })

    const requestsUpdated = (sessionIDs: Iterable<SessionID>) =>
      Effect.forEach(sessionIDs, (sessionID) => bus.publish(Pacer.Event.RequestsUpdated, { sessionID }), {
        discard: true,
      })

    /** Asks CPP for a chat it didn't list, and drops what waits to be told when it has none; false when unanswered. */
    const confirm = Effect.fnUntraced(function* (chat: Chat) {
      const waiting = chat.events
      chat.read = false
      // A chat begun in this run has gone to CPP by no step yet: nothing to ask.
      if (allHeld && chat.info?.created !== undefined && chat.info.created >= began) chat.missing = true
      else if (!(yield* readView(chat))) return false
      chat.ask = false
      // By its view, or by a step that began while CPP was asked.
      if (chat.on) {
        chat.missing = false
        return true
      }
      chat.events = chat.events.filter((event) => !waiting.includes(event))
      chat.stopped.clear()
      chat.model = undefined
      chat.label = undefined
      chat.count = false
      return true
    })

    /**
     * One chat's work, in order: whether CPP has it (when that is open), its events, its activity (its background jobs
     * counted when due), its waits' duration on a CPP without the activity events, a read of its view, a compaction.
     * True when it stopped on a call CPP didn't answer.
     */
    const work = Effect.fnUntraced(function* (chat: Chat) {
      if (!on()) return
      if (chat.info === undefined) chat.info = yield* lookup(chat.sessionID)
      if (chat.ask && !(yield* confirm(chat))) return true
      // Its label is told without reading its view, once in this process, after its first step through CPP streamed:
      // the step's own request goes first, never behind it. A rename tells it again.
      if (!chat.labelled && chat.streamed) {
        chat.labelled = true
        const label = labelOf(chat)
        if (label && label !== chat.label) tell(chat, { type: "label", label })
      }
      if (chat.requests) {
        chat.requests = false
        yield* requestsUpdated(yield* lineage(chat.sessionID))
        yield* notices.named(chat.uuid, chat.sessionID)
      }
      if (chat.ended && !chat.info.parentID) chat.ended = false
      if (chat.ended) {
        chat.jobs = (yield* jobs.runningBackground).filter((job) => owner(job) === chat.sessionID).length
        chat.count = false
        if (chat.jobs === 0 && chat.waits.size === 0) {
          chat.ended = false
          close(chat)
        }
      }
      while (chat.events.length > 0) {
        const told = chat.events[0]
        if (!(yield* post(chat, told))) return true
        // One told again while this one went out took its place, and goes next.
        chat.events = chat.events.filter((item) => item !== told)
      }
      if (chat.removed) return forget(chat)
      if (chat.count) {
        chat.count = false
        chat.jobs = (yield* jobs.runningBackground).filter((job) => owner(job) === chat.sessionID).length
      }
      // Before the duration: whether CPP takes the activity decides whether a wait sets one.
      const due = activity(chat)
      if (due && !(yield* signal(chat, due))) return true
      if (misheld(chat)) {
        if (!(yield* patch(chat, { "pings.duration_minutes": wanted(chat) }))) return true
        // The answer is the view.
        chat.read = false
      }
      if (chat.read) {
        chat.read = false
        if (!(yield* readView(chat))) {
          chat.read = true
          return true
        }
      }
      if (chat.compact) yield* compact(chat)
    })

    /** The chat's work again `RETRY_MS` on, when it still has some and CPP is reached; a reconnect marks it anyway. */
    const retry = (chat: Chat) =>
      Effect.sleep(RETRY_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (on() && chats.get(chat.sessionID) === chat && pending(chat)) mark(chat)
          }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      )

    yield* Effect.forEach(
      Array.from({ length: READERS }, () => undefined),
      () =>
        Queue.take(ready).pipe(
          Effect.flatMap((sessionID) => {
            queued.delete(sessionID)
            const chat = chats.get(sessionID)
            if (!chat) return Effect.void
            running.add(sessionID)
            return work(chat).pipe(
              Effect.flatMap((stopped) => (stopped === true ? retry(chat) : Effect.void)),
              Effect.catchCause((cause) => Effect.logWarning("CLIProxyPacer: a chat's work failed", cause)),
              Effect.ensuring(
                Effect.sync(() => {
                  running.delete(sessionID)
                  if (again.delete(sessionID)) mark(chat)
                }),
              ),
            )
          }),
          Effect.forever,
          Effect.forkScoped,
        ),
      { discard: true },
    )

    // ------------------------------------------------------------------ the reads after notices

    /** A read run by one fiber, one pending at a time however often it is asked for; `gap` rests between two. */
    /** Each read's state (`busy`): asked for and not taken yet, running, or resting through its gap. */
    const reads: Array<{ readonly asked: boolean; readonly running: boolean; readonly resting: boolean }> = []
    const trigger = Effect.fnUntraced(function* (name: string, run: Effect.Effect<void, PacerHttp.Error>, gap = 0) {
      const asked = yield* Queue.dropping<void>(1)
      const read = { asked: false, running: false, resting: false }
      reads.push(read)
      yield* Queue.take(asked).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            read.asked = false
            read.running = true
            return on() ? run : Effect.void
          }).pipe(
            Effect.catchCause((cause) => Effect.logWarning(`CLIProxyPacer: reading ${name} failed`, cause)),
            Effect.ensuring(Effect.sync(() => void (read.running = false))),
          ),
        ),
        Effect.andThen(
          gap > 0
            ? Effect.suspend(() => {
                read.resting = true
                return Effect.sleep(gap)
              }).pipe(Effect.ensuring(Effect.sync(() => void (read.resting = false))))
            : Effect.void,
        ),
        Effect.forever,
        Effect.forkScoped,
      )
      return () => {
        read.asked = true
        Queue.offerUnsafe(asked, undefined)
      }
    })

    const setAccounts = Effect.fnUntraced(function* (meters: ReadonlyArray<PacerWire.Meter>) {
      link.aliases = new Map(meters.map((meter) => [meter.auth_index, meter.label || meter.auth_index]))
      const next = PacerWire.accounts(meters, yield* context())
      const changed = !link.accounts || !isDeepStrictEqual({ ...link.accounts, asOf: 0 }, { ...next, asOf: 0 })
      link.accounts = next
      if (changed) yield* bus.publish(Pacer.Event.AccountsUpdated, { accounts: next })
    })

    const staleViews = () => {
      for (const chat of chats.values()) if (chat.raw) chat.stale = true
    }

    const readMeters = Effect.gen(function* () {
      const meters = yield* get("/pacer/v1/meters", PacerWire.Meters)
      // Where a chat goes next depends on the meters.
      staleViews()
      yield* setAccounts(PacerWire.meters(meters))
    })

    /** The chats CPP lists, merged; `full` when it listed as many as it lists, so that more may be active. */
    const readSessions = Effect.gen(function* () {
      const answer = yield* get(`/pacer/v1/sessions?limit=${LISTED}`, PacerWire.Sessions)
      const items = PacerWire.listed(answer.items)
      link.active = new Set()
      for (const item of items) {
        yield* badges.learn(item.id, item)
        yield* merge(item)
      }
      // A held view the list left out may have changed as any: it is read again when asked for.
      for (const chat of chats.values()) if (chat.raw && !link.active.has(chat.uuid)) chat.stale = true
      return { items, full: (answer.items?.length ?? 0) >= LISTED }
    })

    /**
     * The chats a `session` notice names, each read by its own view where one is held: at rest, or shown by a TUI. One at
     * work that none shows is only stale, and read once its run ends: its steps change it all the time, and what a step
     * needs of its view (`PacerWarmth`) is what came after its last request. What isn't read here may still have been given
     * its identity, which the badges read for themselves.
     */
    const changed = Effect.fnUntraced(function* (uuids: ReadonlyArray<string>) {
      const working = yield* sessions.active
      const shown = Option.isSome(phone) ? yield* phone.value.shown : new Set<SessionID>()
      for (const uuid of uuids) {
        link.active.add(uuid)
        const sessionID = byUuid.get(uuid)
        const chat = sessionID && chats.get(sessionID)
        if (chat) chat.on = true
        if (!chat?.raw) {
          yield* badges.changed(uuid)
          continue
        }
        chat.stale = true
        if (working.has(chat.sessionID) && !(yield* lineage(chat.sessionID)).some((id) => shown.has(id))) {
          chat.passed = true
          yield* badges.changed(uuid)
          continue
        }
        chat.read = true
        mark(chat)
      }
    })

    // Every read of CPP's request list asks it to leave out the totals (`totals=0`), which this service never reads and
    // a big chat's list summed over its whole tree at each read (task 2gxea2qs4gy6); a CPP before it ignores the word.
    const readNew = Effect.gen(function* () {
      const query = link.newest === undefined ? "limit=50" : `after=${link.newest}&limit=500`
      const answer = yield* get(`/pacer/v1/monitor/requests?${query}&from=0&totals=0`, PacerWire.Rows)
      const rows = PacerWire.rows(answer.items)
      link.newest = Math.max(link.newest ?? 0, ...rows.map((row) => row.id))
      const found = new Set<SessionID>()
      // Oldest first, so that the newest stay held.
      for (const row of rows.toReversed()) {
        const uuid = row.session_ext?.toLowerCase()
        if (!uuid) continue
        const sessionID = byUuid.get(uuid)
        if (sessionID) found.add(sessionID)
        else {
          // Told once this service holds the chat (Chat.requests); another client's chats stay here until pushed out.
          unnamed.delete(uuid)
          unnamed.add(uuid)
          for (const oldest of unnamed) {
            if (unnamed.size <= UNNAMED) break
            unnamed.delete(oldest)
          }
        }
      }
      const named = new Set<SessionID>()
      for (const sessionID of found) for (const id of yield* lineage(sessionID)) named.add(id)
      yield* requestsUpdated(named)
      // More rows than one read takes: every TUI reads again.
      if (typeof answer.next === "string") yield* bus.publish(Pacer.Event.RequestsUpdated, {})
      const now = yield* context()
      yield* notices.read(rows, (uuid) => byUuid.get(uuid), now, yield* copies(rows, now))
    })

    const readState = Effect.gen(function* () {
      yield* applyState(yield* get("/pacer/v1/state", PacerWire.State))
    })

    const applyState = Effect.fnUntraced(function* (state: typeof PacerWire.State.Type) {
      yield* setAccounts(PacerWire.meters(state.meters))
      const found = PacerWire.active(state)
      link.active = new Set(found.numbers.keys())
      for (const [uuid, number] of found.numbers) {
        const sessionID = byUuid.get(uuid)
        const chat = sessionID && chats.get(sessionID)
        if (!chat) continue
        chat.on = true
        chat.storeID = number
      }
      for (const item of found.live) yield* merge(item)
      staleViews()
    })

    // The providers serving each model, told whenever a catalog read changes them (the sidebar's usage meters).
    let served: Pacer.Models | undefined
    yield* models.changes().pipe(
      Stream.runForEach((catalog) => {
        const next = PacerModels.served(catalog)
        if (isDeepStrictEqual(next, served)) return Effect.void
        served = next
        return next ? bus.publish(Pacer.Event.ModelsUpdated, { models: next }) : Effect.void
      }),
      Effect.forkScoped({ startImmediately: true }),
    )

    // Whether the person sees his review list in two parts, told when that changes. CPP's `reviews` notice comes with
    // every change of a board: the lists on screen aren't read again for each.
    let inTwo: boolean | undefined
    yield* models.changes().pipe(
      Stream.runForEach((catalog) => {
        const next = catalog?.pacer?.memory && catalog.pacer.memory.reviewInTwo === true
        if (next === undefined || next === inTwo) return Effect.void
        const first = inTwo === undefined
        inTwo = next
        return first ? Effect.void : bus.publish(Pacer.Event.ReviewsUpdated, {})
      }),
      Effect.forkScoped({ startImmediately: true }),
    )

    const requests = yield* trigger("the new requests", readNew)
    const listing = yield* trigger("the chats", Effect.asVoid(readSessions))
    const meters = yield* trigger("the meters", readMeters, METERS_MS)
    const capabilities = yield* trigger("the capabilities", models.refresh())
    const everything = yield* trigger(
      "everything",
      Effect.all([readState, models.refresh()], { concurrency: "unbounded", discard: true }).pipe(
        Effect.andThen(Effect.sync(requests)),
      ),
    )
    // CPP's `ready` notices, merged until the catalog read they start is done: a server before 2026-11-19 leaves a
    // model whose logins rest out of its list, so a step woken for it would find it gone without the read.
    let readied: { providers: Set<string>; models: Set<string>; any: boolean } | undefined
    const readModels = yield* trigger(
      "the models after a ready notice",
      Effect.gen(function* () {
        const notice = readied
        readied = undefined
        if (!notice) return
        yield* models.refresh()
        yield* bus.publish(Pacer.Event.LoginsReady, {
          providers: [...notice.providers],
          models: notice.any ? [] : [...notice.models],
        })
      }),
    )
    const readyNotice = (data: string) => {
      const notice = PacerWire.ready(data)
      readied ??= { providers: new Set(), models: new Set(), any: false }
      for (const provider of notice.providers) readied.providers.add(provider)
      for (const model of notice.models) readied.models.add(model)
      if (notice.models.length === 0) readied.any = true
      readModels()
    }
    // What needs the owner's attention (CPP since 2026-11-19), read on each connect and on its `attention` notice. A
    // key the owner doesn't allow is refused (403 `not_allowed`), and a CPP before that has no such route: neither is
    // asked again until a `capabilities` notice (CPP sends the key's streams one when the owner turns its
    // `notify.attention` on) or the next connect.
    let attentionOff = false
    const readAttention = yield* trigger(
      "what needs attention",
      Effect.gen(function* () {
        const endpoint = link.endpoint
        if (attentionOff || !endpoint) return
        const answer = yield* get("/pacer/v1/attention", PacerAttention.List).pipe(
          Effect.catchIf(
            (error) =>
              (error._tag === "PacerHttp.Refused" && error.type === "not_allowed") ||
              error._tag === "PacerHttp.NoPacer" ||
              error._tag === "PacerHttp.NotFound",
            () => Effect.sync(() => void (attentionOff = true)),
          ),
        )
        if (answer) yield* attention.read(endpoint, answer.items, yield* dashboard(endpoint))
      }),
    )
    // Reviews waiting for the owner (`GET /pacer/v1/reviews`, `reviews` notice). A key without `notify.attention` or a
    // CPP without the route flips `reviewsOff` silently until `capabilities` or the next connect. Only phones hear of
    // them: with none registered nothing is asked, and the first one's list tells nothing.
    let reviewsOff = false
    const readReviews = yield* trigger(
      "reviews waiting",
      Effect.gen(function* () {
        const endpoint = link.endpoint
        if (reviewsOff || !endpoint) return
        if (!(yield* phones.hasDevices())) return yield* reviews.forget(endpoint)
        const answer = yield* get("/pacer/v1/reviews", PacerReviews.List).pipe(
          Effect.catchIf(
            (error) =>
              (error._tag === "PacerHttp.Refused" && error.type === "not_allowed") ||
              error._tag === "PacerHttp.NoPacer" ||
              error._tag === "PacerHttp.NotFound",
            () => Effect.sync(() => void (reviewsOff = true)),
          ),
        )
        if (answer) yield* reviews.read(endpoint, answer.items)
      }),
    )
    yield* bus.subscribe([Push.Event.Updated]).pipe(
      Stream.runForEach(() => Effect.sync(readReviews)),
      Effect.forkScoped({ startImmediately: true }),
    )
    // What the person holds of his reviews: every TUI reads it again once it changed, on whichever device.
    const held = PacerHeld.watch(get)
    const readHeld = yield* trigger(
      "the held reviews",
      held.changed.pipe(
        Effect.flatMap((changed) => (changed ? bus.publish(Pacer.Event.ReviewsUpdated, {}) : Effect.void)),
      ),
    )
    // Blocker news (PacerNews; CPP's capability `memory.news`): the chats a `news` notice named, and whether the
    // pending list is still to be read, as each connect asks; both wait for the capability, whose arrival reads it.
    const newsNamed = new Map<string, PacerNews.Named>()
    let newsListed = false
    // The chats a `quiet` notice or that list named: each this install holds is marked for its next step, and nothing is
    // claimed or woken.
    const quietNamed = new Map<string, PacerNews.Named>()
    const readQuiet = yield* trigger(
      "the quiet lines",
      Effect.gen(function* () {
        const named = [...quietNamed.values()]
        quietNamed.clear()
        for (const item of named) {
          const sessionID = yield* PacerNews.holder(sessions, item, byUuid.get(item.session.toLowerCase()))
          if (sessionID) yield* news.quiet(sessionID)
        }
      }),
    )
    const readNews = yield* trigger(
      "the news",
      Effect.gen(function* () {
        if ((yield* models.get())?.pacer?.memory?.news !== true) return newsNamed.clear()
        if (newsListed) {
          const listed = yield* get("/pacer/v1/news", PacerNews.Pending)
          newsListed = false
          for (const named of listed.sessions) newsNamed.set(named.session.toLowerCase(), named)
          for (const named of listed.quiet ?? []) quietNamed.set(named.session.toLowerCase(), named)
          readQuiet()
        }
        const named = [...newsNamed.values()]
        newsNamed.clear()
        yield* Effect.forEach(named, (item) =>
          wakeNews(item).pipe(
            Effect.catchCause((cause) => Effect.logWarning("CLIProxyPacer: waking a chat with its news failed", cause)),
          ),
        )
      }),
    )
    /** Each chat's next wake as told to this CPP, by its UUID. */
    const toldWakes = new Map<string, number>()
    /** This CPP takes the `wake` events: undefined until it answered one on this connection, false once it refused one. */
    let wakesTaken: boolean | undefined
    /** Every wake is to be told again: CPP was reached again, and may have restarted (it keeps them in memory). */
    let wakesAgain = false
    // Read at each connect and, while connected, every `PacerWakes.POLL_MS`: each chat whose next wake changed is told it, one whose last
    // went is told none. A CPP before the wake events (2026-12-19) refuses the type: it is asked no more until the next
    // connect.
    const readWakes = yield* trigger(
      "the chats' wakes",
      Effect.gen(function* () {
        if (wakesTaken === false) return
        const next = new Map([...(yield* wakes.pending)].map(([sessionID, at]) => [PacerSessionID.make(sessionID), at]))
        const again = wakesAgain
        wakesAgain = false
        const changed: Array<readonly [string, number | null]> = [
          ...[...next].filter(([uuid, at]) => again || toldWakes.get(uuid) !== at),
          ...[...toldWakes.keys()].filter((uuid) => !next.has(uuid)).map((uuid) => [uuid, null] as const),
        ]
        for (const [uuid, at] of changed) {
          const result = yield* send(
            "post",
            `/pacer/v1/sessions/${encodeURIComponent(uuid)}/events`,
            { type: "wake", at },
            Schema.Unknown,
          ).pipe(Effect.result)
          if (Result.isFailure(result)) {
            if (unknownType(result.failure)) {
              wakesTaken = false
              return yield* Effect.logInfo("CLIProxyPacer doesn't know the chats' wake events: none is told it")
            }
            // The rest is told at the next read, all of it again where this was a reconnect's.
            wakesAgain = again
            return yield* Effect.fail(result.failure)
          }
          wakesTaken = true
          if (at === null) toldWakes.delete(uuid)
          else toldWakes.set(uuid, at)
        }
      }),
    )
    /** When the wakes were last read: again once `PacerWakes.POLL_MS` passed, at a word of CPP's stream (its heartbeat). */
    let wakesReadAt = -Infinity
    const pollWakes = Effect.map(Clock.currentTimeMillis, (now) => {
      if (now - wakesReadAt < PacerWakes.POLL_MS) return
      wakesReadAt = now
      readWakes()
    })

    /**
     * The chat's news, when this install holds it: claimed, admitted as one message, then acked. A subagent whose
     * parent's caps are full gets only the news no agent caused, such as the person's verdict, which a CPP with
     * `news_held` answers alone; the rest stays with CPP until a place frees (`SubagentCaps.wake`). A chat at work,
     * from a CPP with `news_steps`, is marked instead: its next step takes its news in (workspace spec
     * news-busy-chats). So is one named while idle whose news stays with CPP, its wakes spent, no place free or
     * the claim failed: whatever starts it next, its first step has them, which wakes nobody.
     */
    const wakeNews = Effect.fnUntraced(function* (named: PacerNews.Named) {
      const uuid = named.session.toLowerCase()
      const sessionID = yield* PacerNews.holder(sessions, named, byUuid.get(uuid))
      if (!sessionID) return
      yield* deliverNews(uuid, sessionID)
    })
    const deliverNews = Effect.fnUntraced(function* (uuid: string, sessionID: SessionID) {
      if ((yield* models.get())?.pacer?.memory?.newsSteps === true && (yield* sessions.active).has(sessionID))
        return yield* news.defer(sessionID, true)
      const admit = (room: boolean) =>
        claimNews(uuid, sessionID, room).pipe(
          Effect.catchCause((cause) => Effect.logWarning("CLIProxyPacer: waking a chat with its news failed", cause)),
        )
      if (Option.isNone(caps)) return yield* admit(true)
      yield* caps.value.wake(sessionID, admit)
    })
    const claimNews = Effect.fnUntraced(function* (uuid: string, sessionID: SessionID, room: boolean) {
      const memory = (yield* models.get())?.pacer?.memory
      const later = memory?.newsSteps === true ? news.defer(sessionID) : Effect.void
      if (!room && memory?.newsHeld !== true) return yield* later
      const path = `/pacer/v1/sessions/${encodeURIComponent(uuid)}/news`
      const claimed = yield* send("post", path, room ? {} : { agents: false }, PacerNews.Claimed).pipe(
        Effect.tapError(() => later),
      )
      if (!room || claimed.items.length === 0) yield* later
      // A claim answers again what another took and hasn't acked (a step's, or one whose ack was lost): each item goes
      // in once, and all are acked.
      const known = yield* news.known(
        sessionID,
        claimed.items.map((item) => item.id),
      )
      yield* PacerNews.admit(
        sessions,
        sessionID,
        claimed.items.filter((item) => !known.has(item.id)),
      )
      for (let at = 0; at < claimed.items.length; at += PacerNews.ACKED)
        yield* send(
          "post",
          `${path}/told`,
          { ids: claimed.items.slice(at, at + PacerNews.ACKED).map((item) => item.id) },
          PacerNews.Told,
        )
    })
    // A run that ended before another step took the news it was marked with: woken with them as an idle chat, once
    // its run is over (its terminal event comes first).
    yield* bus
      .subscribe([SessionEvent.Execution.Succeeded, SessionEvent.Execution.Failed, SessionEvent.Execution.Interrupted])
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return
            if (!(yield* news.take(event.data.sessionID))) return
            yield* Effect.forkIn(
              sessions.wait(event.data.sessionID).pipe(
                Effect.ignore,
                Effect.andThen(deliverNews(PacerSessionID.make(event.data.sessionID), event.data.sessionID)),
                Effect.catchCause((cause) =>
                  Effect.logWarning("CLIProxyPacer: waking a chat with its news failed", cause),
                ),
              ),
              scope,
            )
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
    yield* models.changes().pipe(
      Stream.map((catalog) => catalog?.pacer?.memory?.news === true),
      Stream.changes,
      Stream.runForEach((news) => Effect.sync(() => news && readNews())),
      Effect.forkScoped({ startImmediately: true }),
    )
    // Rule news (PacerNews; the workspace's spec `docs/specs/standing-rules.md`, section 3): the chats a `rules` notice
    // named. Each this install holds is held for its next step, which claims its rule news; nothing is claimed now,
    // and nothing wakes.
    const rulesNamed = new Map<string, PacerNews.Named>()
    const readRules = yield* trigger(
      "the rule news",
      Effect.gen(function* () {
        const named = [...rulesNamed.values()]
        rulesNamed.clear()
        for (const item of named) {
          const sessionID = yield* PacerNews.holder(sessions, item, byUuid.get(item.session.toLowerCase()))
          if (sessionID) yield* news.hold(sessionID)
        }
      }),
    )
    /** The dashboard's address: the endpoint's, else, on a loopback one, the public address CPP named. */
    const dashboard = Effect.fnUntraced(function* (endpoint: PacerEndpoint.Endpoint) {
      const host = new URL(endpoint.origin).hostname
      const loopback = host === "localhost" || host === "[::1]" || host.startsWith("127.")
      const shared = loopback ? (yield* endpoints.addresses?.() ?? Effect.succeed([])).find((a) => a.public) : undefined
      return `${shared?.root ?? endpoint.home ?? endpoint.root}/management.html`
    })
    /** This install's newest sessions, among which a chat CPP names is looked for when this run has not seen it. */
    const newest = sessions.list({ limit: 200 }).pipe(
      Effect.map((page) => page.data),
      Effect.orElseSucceed(() => []),
    )
    /** This install's newest sessions were all checked for a compaction on this connection. */
    let newestAsked = false
    const askAll = yield* trigger(
      "the chats CLIProxyPacer asks to compact",
      Effect.gen(function* () {
        const listed = yield* readSessions
        const asked = new Set<Chat>()
        for (const item of listed.items) {
          const sessionID = byUuid.get(item.id.toLowerCase())
          const chat = sessionID && chats.get(sessionID)
          if (chat) asked.add(chat)
        }
        // A full list leaves out the oldest active chats, the ones nearest to cold: every chat CPP has is checked.
        if (listed.full) for (const chat of chats.values()) if (chat.on) asked.add(chat)
        // After a restart few chats are held: the newest sessions are checked too, those CPP lists, or all past a full
        // list, once a connection: those CPP has are held from then on.
        if (!newestAsked)
          for (const info of yield* newest)
            if ((listed.full && !chats.get(info.id)?.missing) || link.active.has(PacerSessionID.make(info.id)))
              asked.add(touch(info.id))
        newestAsked ||= listed.full
        for (const chat of asked) {
          chat.compact = "check"
          chat.read = true
          mark(chat)
        }
      }),
    )

    /** A chat CPP names that this run has not seen: one of the newest sessions, if any. */
    const find = Effect.fnUntraced(function* (uuid: string) {
      const info = (yield* newest).find((item) => PacerSessionID.make(item.id) === uuid)
      return info && touch(info.id)
    })

    const notice = Effect.fnUntraced(function* (event: string, data: string) {
      if (event === "request") return requests()
      // A chat's own settings written, by anyone, come as its `session` notice since CPP 2026-11-06: the list's
      // `settings_at` marks its view stale (`merge`).
      // The chats it names are read alone; without names (a CPP before it named them, or a change it can't name) the list is.
      if (event === "session") {
        const named = PacerWire.notice(data).sessions
        return named.length > 0 ? yield* changed(named) : listing()
      }
      if (event === "reading") return meters()
      // The server's and the key's settings change what CPP answers for every chat (and a CPP before 2026-11-06 sends
      // one for a chat's own writes too); capabilities and prices have notices of their own. A stale view costs nothing
      // until a chat is asked for.
      if (event === "capabilities" && attentionOff) {
        attentionOff = false
        readAttention()
      }
      if (event === "capabilities" && reviewsOff) {
        reviewsOff = false
        readReviews()
      }
      if (event === "capabilities" && held.off()) {
        held.again()
        readHeld()
      }
      if (event === "attention") return readAttention()
      if (event === "reviews") {
        readHeld()
        return readReviews()
      }
      if (event === "questions") return yield* bus.publish(Pacer.Event.QuestionsUpdated, {})
      if (event === "news") {
        for (const named of PacerNews.notice(data)) newsNamed.set(named.session.toLowerCase(), named)
        return readNews()
      }
      if (event === "quiet") {
        for (const named of PacerNews.notice(data)) quietNamed.set(named.session.toLowerCase(), named)
        return readQuiet()
      }
      if (event === "rules") {
        for (const named of PacerNews.notice(data)) rulesNamed.set(named.session.toLowerCase(), named)
        return readRules()
      }
      if (event === "settings") return staleViews()
      if (event === "price" || event === "capabilities") return capabilities()
      if (event === "resync") {
        readAttention()
        readReviews()
        readHeld()
        yield* bus.publish(Pacer.Event.QuestionsUpdated, {})
        return everything()
      }
      // A login may serve again (CPP since 2026-11-19): the catalog is read again, then a step waiting for one tries
      // now (SessionRunnerRetry).
      if (event === "ready") return readyNotice(data)
      if (event !== "compact") return
      const asked = PacerWire.notice(data)
      if (asked.many) askAll()
      for (const uuid of asked.sessions) {
        const sessionID = byUuid.get(uuid)
        const chat = sessionID ? chats.get(sessionID) : yield* find(uuid)
        if (!chat) continue
        chat.on = true
        chat.compact = "named"
        mark(chat)
      }
    })

    // ------------------------------------------------------------------ the connection

    const reset = (endpoint: PacerEndpoint.Endpoint | undefined) => {
      link.endpoint = endpoint
      link.events = undefined
      attentionOff = false
      reviewsOff = false
      // Another CPP knows nothing of the wakes told this one.
      toldWakes.clear()
      newsNamed.clear()
      newsListed = false
      rulesNamed.clear()
      link.contact = undefined
      // Another CPP has its own clock.
      link.offset = 0
      link.bounds = undefined
      link.accounts = undefined
      link.aliases = new Map()
      link.active = new Set()
      link.newest = undefined
      prompts.clear()
      heldRows.clear()
      heldIDs.clear()
      heldAt.clear()
      unnamed.clear()
      // Another CPP knows nothing of what this one said.
      for (const chat of chats.values()) {
        chat.raw = undefined
        chat.view = undefined
        chat.stale = false
        chat.marks = undefined
        chat.read = false
        chat.passed = false
        chat.labelled = false
        chat.streamed = false
        chat.missing = false
        chat.ask = false
        chat.storeID = undefined
        endActivity(chat)
        chat.duration = undefined
        chat.label = undefined
        chat.model = undefined
        chat.events = []
        chat.compact = undefined
        chat.requests = false
      }
    }

    /** One connection: the state, then the stream until it ends. Fails when CPP can't be read. */
    const attempt = (endpoint: PacerEndpoint.Endpoint, first: boolean) =>
      Effect.gen(function* () {
        // The views first, then the stream: nothing is replayed after a reconnect. A proxy without the pacer answers
        // this read 404 (PacerHttp.NoPacer).
        yield* readState
        // The pacer answered: it is on, while its stream connects. CPP sends the stream's headers at once and its first
        // bytes with the first heartbeat, 25 s on; a proxy in front may hold the headers until those bytes, so they are
        // waited for as long as a heartbeat. Nothing is lost meanwhile: CPP queues the notices on the stream asked for,
        // and they are its first bytes. A stream that fails turns the state unreachable as any read.
        yield* setStatus({ state: "on" })
        // The first time the catalog reads itself, on the endpoint's change; after a reconnect it is read again.
        if (!first) capabilities()
        attentionOff = false
        reviewsOff = false
        newestAsked = false
        readAttention()
        readReviews()
        held.again()
        readHeld()
        // The change stream replays nothing: the questions are read anew, and the chats with news listed, at each connect.
        yield* bus.publish(Pacer.Event.QuestionsUpdated, {})
        newsListed = true
        readNews()
        // CPP keeps the wakes in memory only: each is told again, and it is asked again whether it takes them.
        wakesTaken = undefined
        wakesAgain = true
        wakesReadAt = -Infinity
        yield* pollWakes
        // This CPP is asked again whether it takes the activity events. The chats with work tell it again, and a job
        // that ended meanwhile is counted out; after a restart, every chat finds its running jobs here, listed or not.
        link.events = undefined
        for (const chat of chats.values()) {
          if (chat.activity === "active") chat.renew = true
          if (chat.jobs > 0) chat.count = true
        }
        for (const job of yield* jobs.runningBackground) {
          const chat = known(owner(job))
          if (chat) chat.count = true
        }
        for (const chat of chats.values()) if (pending(chat)) mark(chat)
        const stream = yield* http.stream("/pacer/v1/stream", { endpoint, timeout: SILENCE_MS })
        if (Option.isSome(env)) yield* env.value.opened(endpoint)
        yield* contact(stream.offset)
        const events: Array<{ readonly event: string; readonly data: string }> = []
        const parser = makeParser((event) => {
          if (event._tag === "Event") events.push(event)
        })
        yield* stream.body.pipe(
          Stream.timeout(SILENCE_MS),
          Stream.decodeText(),
          Stream.runForEach((text) =>
            Effect.gen(function* () {
              // Before the contact is noted: a heartbeat heard has asked for its read of the wakes.
              yield* pollWakes
              yield* contact(undefined)
              if (parser.feed(text)) return yield* new PacerHttp.Unexpected({ reason: "the change stream is not SSE" })
              for (const item of events.splice(0)) yield* notice(item.event, item.data)
            }),
          ),
          // A stream that breaks has ended; reading again says whether CPP is still there.
          Effect.catch(() => Effect.void),
          Effect.ensuring(Option.isSome(env) ? env.value.closed : Effect.void),
        )
      })

    const follow = Effect.fnUntraced(function* (endpoint: PacerEndpoint.Endpoint) {
      let delay = RECONNECT_MS
      // The tries in a row that failed with a 502: the first waits no Retry-After (PacerAnswers.badGateway says why).
      let badGateways = 0
      for (let first = true; ; first = false) {
        const begun = yield* Clock.currentTimeMillis
        const held = yield* models.get()
        const result = yield* attempt(endpoint, first).pipe(Effect.result)
        badGateways =
          Result.isFailure(result) && result.failure._tag === "PacerHttp.Unreachable" && result.failure.status === 502
            ? badGateways + 1
            : 0
        if (Result.isFailure(result)) {
          const error = result.failure
          if (error._tag === "PacerHttp.NotSetUp") return yield* Effect.never
          // A refused key is tried again only once the address or the key changes.
          if (error._tag === "PacerHttp.Refused") {
            yield* setStatus({ state: "unreachable", message: error.message, refused: true })
            return yield* Effect.never
          }
          if (error._tag === "PacerHttp.NoPacer") {
            yield* setStatus({ state: "no-pacer", message: error.reason })
            yield* pacerBack(held)
            delay = RECONNECT_MS
            continue
          }
          yield* setStatus({ state: "unreachable", message: error.message })
          yield* Effect.sleep(
            Math.max(delay, error._tag === "PacerHttp.Unreachable" && badGateways !== 1 ? (error.retryAfter ?? 0) : 0),
          )
        }
        if (Result.isSuccess(result)) {
          // A stream that lasted is a working connection: its end starts the waits from a second again.
          if ((yield* Clock.currentTimeMillis) - begun >= MAX_RECONNECT_MS) delay = RECONNECT_MS
          // The status stays on until a read fails.
          yield* Effect.sleep(delay)
        }
        delay = Math.min(delay * 2, MAX_RECONNECT_MS)
      }
    })

    /**
     * Waits for a catalog read since `held`, the catalog as the failed try began, that finds the pacer (the provider
     * reads it again, as the model picker opens). One that ended while the try was under way counts: it may have seen
     * the pacer back before the try's answer came.
     */
    const pacerBack = (held: PacerModels.Catalog | undefined) =>
      models.changes().pipe(
        Stream.filter((catalog) => catalog !== held && catalog !== undefined && catalog.pacer !== null),
        Stream.runHead,
      )

    yield* endpoints.changes().pipe(
      Stream.changesWith(PacerEndpoint.same),
      Stream.switchMap((endpoint) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            reset(endpoint)
            if (!endpoint) return yield* setStatus({ state: "unset" })
            return yield* follow(endpoint)
          }),
        ),
      ),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    )

    // ------------------------------------------------------------------ the chats' events

    const observe = (event: Followed) => {
      const sessionID = event.data.sessionID
      switch (event.type) {
        case "session.step.started": {
          const cpp = event.data.model.providerID === provider
          const chat = cpp ? touch(sessionID) : chats.get(sessionID)
          if (!chat) return
          chat.step = cpp
          if (!cpp) return
          // Its step makes it CPP's: what waited for that to be known is told by the step's own request, its label after.
          if (chat.ask) {
            chat.ask = false
            chat.events = []
            chat.label = undefined
          }
          chat.on = true
          chat.missing = false
          // A view without an account is out of date once a step went out: CPP routes it to one.
          if (chat.view && chat.view.account === undefined) chat.stale = true
          chat.stopped.clear()
          // Another run: the end of this one decides whether the chat closes.
          chat.ended = false
          if (chat.info === undefined) mark(chat)
          return
        }
        case "session.step.streamed": {
          // The step's request moved CPP's view of the chat. Only the chats someone looks at cost a read (spec
          // section 3): a TUI showing it asks at each of its step ends. Its first step here also tells its label.
          const chat = chats.get(sessionID)
          if (!chat?.step) return
          if (chat.raw) chat.stale = true
          chat.streamed = true
          if (!chat.labelled) mark(chat)
          return
        }
        case "session.tool.input.started": {
          const chat = chats.get(sessionID)
          if (!chat?.step) return
          if (event.data.name === "execute") return void chat.programs.set(event.data.id, event.data.name)
          if (event.data.name !== "shell" && event.data.name !== "subagent") return
          chat.calls.set(event.data.id, event.data.name)
          return
        }
        case "session.tool.called": {
          const chat = chats.get(sessionID)
          if (!chat?.calls.has(event.data.id)) return
          // A background shell or subagent is no wait: its job counts once its call has ended.
          if (event.data.input.background === true) return
          chat.waits.add(event.data.id)
          if (chat.waits.size === 1) mark(chat)
          return
        }
        case "session.tool.success":
        case "session.tool.failed": {
          const chat = chats.get(sessionID)
          if (!chat) return
          report(chat, event.data.id, event.data.metadata)
          if (!chat.calls.delete(event.data.id)) return
          // Its end ends its wait; a background call, or a foreground one moved there, leaves a job running.
          chat.waits.delete(event.data.id)
          chat.count = true
          return mark(chat)
        }
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted": {
          // A shutdown or a run taken over ends nothing.
          if (
            event.type === "session.execution.interrupted" &&
            (event.data.reason === "shutdown" || event.data.reason === "superseded")
          )
            return
          const chat = chats.get(sessionID)
          if (!chat?.on) return
          if (chat.passed) {
            chat.passed = false
            chat.read = true
          }
          // A run that ended waits on nothing, also when it stopped before a call's end was published. A job that ended
          // woke the chat with its notice, so its count goes at the end of that run; one that started in it (an image)
          // counts from there.
          chat.calls.clear()
          chat.programs.clear()
          chat.waits.clear()
          chat.count = true
          mark(chat)
          // Only a subagent's run ending closes its chat on CPP, once no background job of it runs (the chat's work).
          if (chat.info === undefined || chat.info.parentID) {
            chat.ended = true
            return mark(chat)
          }
          return
        }
        case "session.deleted": {
          const chat = known(sessionID)
          if (!chat) return
          close(chat)
          chat.removed = true
          return mark(chat)
        }
        case "session.model.selected": {
          const chat = known(sessionID)
          if (!chat) return
          const model = event.data.model.providerID === provider ? event.data.model.id : null
          if (chat.model === model) return
          chat.model = model
          return tell(chat, { type: "model_changed", model })
        }
        case "session.agent.selected": {
          if (event.data.agent === event.data.previous) return
          const chat = known(sessionID)
          return chat && tell(chat, { type: "agent_switched" })
        }
        case "session.renamed": {
          const chat = known(sessionID)
          if (!chat) return
          chat.title = event.data.title
          const label = labelOf(chat)
          if (label && label !== chat.label) tell(chat, { type: "label", label })
          return
        }
        case "session.revert.staged": {
          const chat = known(sessionID)
          return chat && tell(chat, { type: "reverted" })
        }
        case "session.compaction.ended": {
          const chat = known(sessionID)
          if (!chat) return
          // What CPP plans next is read when asked for; one through another provider is told, CPP saw one that went
          // through it.
          if (chat.raw) chat.stale = true
          if (event.data.model?.providerID !== provider) tell(chat, { type: "compacted" })
          else {
            chat.on = true
            chat.ask = false
          }
          retell(sessionID)
          // The compaction CPP planned is done: "compacts at" goes at once, not when CPP's view says so.
          if (!chat.raw?.warming?.compact_at) return
          chat.raw = { ...chat.raw, warming: { ...chat.raw.warming, compact_at: null, compact_reason: null } }
          return setView(chat)
        }
        case "session.compaction.failed":
          return retell(sessionID)
        case "session.usage.recorded":
          return event.data.source === "compaction" ? retell(sessionID) : undefined
      }
    }

    yield* bus.subscribe(followed).pipe(
      Stream.runForEach((event) => Effect.suspend(() => observe(event) ?? Effect.void)),
      Effect.forkScoped({ startImmediately: true }),
    )
    // A background job that starts with no call of its chat ending here (one a restarted service takes back, or one
    // moved to the background) is counted for its chat at once, its `active` told then, not at its chat's next run end.
    yield* bus.subscribe([JobEvent.Updated]).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.data.info.status !== "running") return
          const chat = known(event.data.info.sessionID)
          if (!chat) return
          chat.count = true
          mark(chat)
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    // ------------------------------------------------------------------ the routes

    /** Who sent each row: the chats by CPP's UUID, and their agents; a chat's subagents are looked up once. */
    const senders = Effect.fnUntraced(function* (chat: Chat | undefined, rows: ReadonlyArray<PacerWire.Row>) {
      const exts = new Set(rows.flatMap((row) => (row.session_ext ? [row.session_ext.toLowerCase()] : [])))
      if (chat && !chat.children && [...exts].some((ext) => !byUuid.has(ext))) {
        chat.children = true
        yield* descendants(chat.sessionID)
      }
      const found = new Map<string, PacerWire.Sender>()
      for (const ext of exts) {
        const sessionID = byUuid.get(ext)
        const held = sessionID && chats.get(sessionID)
        if (!held) continue
        if (held.info === undefined) held.info = yield* lookup(held.sessionID)
        found.set(ext, { sessionID: held.sessionID, ...(held.info.agent ? { agent: held.info.agent } : {}) })
      }
      return (row: PacerWire.Row) => (row.session_ext ? (found.get(row.session_ext.toLowerCase()) ?? {}) : {})
    })

    /** Holds the chat's subagents, three levels down, so their rows name them. */
    const descendants = Effect.fnUntraced(function* (root: SessionID) {
      let level = [root]
      for (let depth = 0; depth < 3 && level.length > 0; depth++) {
        const pages = yield* Effect.forEach(
          level,
          (parentID) =>
            sessions.list({ parentID, limit: 200 }).pipe(
              Effect.map((page) => page.data),
              Effect.orElseSucceed(() => []),
            ),
          { concurrency: READERS },
        )
        const children = pages.flat()
        for (const child of children) {
          const held = touch(child.id)
          held.info ??= {
            ...(child.parentID ? { parentID: child.parentID } : {}),
            ...(child.agent ? { agent: child.agent } : {}),
            ...(child.title ? { title: child.title } : {}),
          }
        }
        level = children.map((child) => child.id)
      }
    })

    const remember = (requestID: string, change: Pacer.PromptChange) => {
      prompts.delete(requestID)
      prompts.set(requestID, change)
      for (const key of prompts.keys()) {
        if (prompts.size <= PROMPTS) break
        prompts.delete(key)
      }
    }

    /** Holds the newest `ROWS` rows read. */
    const keepRows = (items: ReadonlyArray<PacerWire.Row>) => {
      for (const row of items) {
        heldRows.delete(row.id)
        heldRows.set(row.id, row)
        // A row that goes by its own (a web tool call) has no prompt to read: nothing looks it up by an ID.
        const requestID = PacerWire.requestID(row)
        if (!Pacer.promptless(requestID)) heldIDs.set(requestID, row.id)
      }
      for (const [id, row] of heldRows) {
        if (heldRows.size <= ROWS) break
        heldRows.delete(id)
        heldAt.delete(id)
        const requestID = PacerWire.requestID(row)
        if (heldIDs.get(requestID) === id) heldIDs.delete(requestID)
      }
    }

    /**
     * A held row's time on this clock: the one first answered for it. The offset to CPP's clock moves as its bounds
     * narrow, so the same CPP time can fall in either second on two reads; a time shown must never change.
     *
     * A row first answered on a later offset is kept within the held times of the rows around it in CPP's order (its
     * time, then its id, as CPP lists them newest first): never before one CPP has before it, never after one it has
     * after, so the list's times stay newest first (workspace task rg3sgb954wcx: a row read after the offset narrowed
     * fell a second behind the older row below it).
     */
    const rowAt = (row: PacerWire.Row, context: PacerWire.Context) => {
      const held = heldAt.get(row.id)
      if (held !== undefined) return held
      let at = PacerWire.local(row.at, context.offset) ?? row.at
      let floor = -Infinity
      let ceiling = Infinity
      for (const [id, time] of heldAt) {
        const other = heldRows.get(id)
        if (!other) continue
        const before = other.at < row.at || (other.at === row.at && id < row.id)
        if (before) floor = Math.max(floor, time)
        else ceiling = Math.min(ceiling, time)
      }
      if (at > ceiling) at = ceiling
      if (at < floor) at = floor
      if (heldRows.has(row.id)) heldAt.set(row.id, at)
      return at
    }
    /** A request row in openforge's shape, at its held time, with the copy it read among `copied` ({@link copies}). */
    const shape = (
      row: PacerWire.Row,
      sender: PacerWire.Sender,
      context: PacerWire.Context,
      copied: ReadonlyMap<number, NonNullable<Pacer.Request["copy"]>>,
    ): Pacer.Request => ({
      ...PacerWire.request(row, sender, context, row.cache_copy == null ? undefined : copied.get(row.cache_copy)),
      at: rowAt(row, context),
    })

    const oneRow = (request: string | number) =>
      get(
        `/pacer/v1/monitor/requests?request=${encodeURIComponent(String(request))}&limit=1&from=0&totals=0`,
        PacerWire.Rows,
      ).pipe(
        Effect.map((answer) => {
          const found = PacerWire.rows(answer.items)
          keepRows(found)
          return found[0]
        }),
      )

    /** The row a what-changed is compared with: held, else read; none when it can't be read. */
    const baseRow = (id: number) => {
      const held = heldRows.get(id)
      return held ? Effect.succeed(held) : oneRow(id).pipe(Effect.orElseSucceed(() => undefined))
    }

    /**
     * The older requests whose prompts the `provider` misses among `rows` read (`cache_copy`), by CPP's number, at their
     * held times: among `rows`, held, else read. CPP names them only by number, and a miss's words say when that
     * request was; one that can't be read is left out.
     */
    const copies = Effect.fnUntraced(function* (rows: ReadonlyArray<PacerWire.Row>, context: PacerWire.Context) {
      const among = new Map(rows.map((row) => [row.id, row]))
      const found = yield* Effect.forEach(
        new Set(rows.flatMap((row) => (row.cache_copy == null ? [] : [row.cache_copy]))),
        (id) => {
          const row = among.get(id)
          return row ? Effect.succeed(row) : baseRow(id)
        },
        { concurrency: READERS },
      )
      return new Map(
        found.flatMap((row) =>
          row ? [[row.id, { id: PacerWire.requestID(row), at: rowAt(row, context) }] as const] : [],
        ),
      )
    })

    const readSettings = get("/pacer/v1/settings", PacerWire.Settings).pipe(
      Effect.map(PacerWire.settings),
      Effect.mapError(unavailable),
    )

    return Service.of({
      busy: () =>
        Effect.sync(
          () =>
            queued.size > 0 ||
            running.size > 0 ||
            calls > 0 ||
            reads.some((read) => (read.asked && !read.resting) || read.running),
        ),
      wakes: () => Effect.sync(() => ({ told: new Map(toldWakes), taken: wakesTaken })),
      status: () =>
        Effect.sync(() => (on() && link.contact !== undefined ? { ...link.status, asOf: link.contact } : link.status)),
      accounts: () => Effect.sync(() => link.accounts),
      models: () => Effect.sync(() => served),
      chat: (sessionID) =>
        Effect.sync(() => {
          const chat = touch(sessionID)
          // The held view at once; one read beside it, through the chats' queue, when it may be out of date or none is
          // held. It comes as `pacer.chat.updated` when it changed. One asked for while a read is under way waits for it
          // and runs after it when the view went out of date meanwhile (a step streamed): that read's answer is older.
          if (on() && !chat.missing && (chat.stale || (!chat.view && !chat.reading))) {
            chat.read = true
            mark(chat)
          }
          return chat.view
        }),
      update: (sessionID, input) =>
        Effect.gen(function* () {
          yield* requireOn
          const chat = touch(sessionID)
          const view = yield* fresh(
            chat,
            send(
              "patch",
              sessionPath(chat),
              {
                ...(input.warming !== undefined ? { "pings.enabled": input.warming } : {}),
                ...(input.compactBeforeCold !== undefined
                  ? { [PacerWire.settingNames.compactBeforeCold]: input.compactBeforeCold }
                  : {}),
                ...(input.compactColdFirst !== undefined
                  ? { [PacerWire.settingNames.compactColdFirst]: input.compactColdFirst }
                  : {}),
              },
              PacerWire.View,
            ),
          ).pipe(Effect.mapError(unavailable))
          yield* hold(chat, view)
          return chat.view ?? PacerWire.chat(view, sessionID, { ...(yield* context()), alias })
        }),
      settings: () => requireOn.pipe(Effect.andThen(readSettings)),
      updateSettings: (input) =>
        Effect.gen(function* () {
          yield* requireOn
          const change = {
            ...(input.compactBeforeCold !== undefined
              ? { [PacerWire.settingNames.compactBeforeCold]: input.compactBeforeCold }
              : {}),
            ...(input.compactColdFirst !== undefined
              ? { [PacerWire.settingNames.compactColdFirst]: input.compactColdFirst }
              : {}),
            ...(input.summaryWriter !== undefined
              ? { [PacerWire.settingNames.summaryWriter]: PacerWire.writers[input.summaryWriter] }
              : {}),
            ...(input.keepUserMessages !== undefined
              ? { [PacerWire.settingNames.keepUserMessages]: input.keepUserMessages }
              : {}),
          }
          if (Object.keys(change).length === 0) return yield* readSettings
          // What CPP applies without the key's own decides whether a value is stored or the key's own cleared.
          const current = yield* get("/pacer/v1/settings", PacerWire.Settings).pipe(Effect.mapError(unavailable))
          const listing = yield* send(
            "patch",
            "/pacer/v1/settings",
            PacerWire.keyChange(current, change),
            PacerWire.Settings,
          ).pipe(Effect.mapError(unavailable))
          // A chat without its own switch follows the key's; CPP's `settings` notice says so too, a moment later.
          staleViews()
          return PacerWire.settings(listing)
        }),
      requests: (sessionID, input) =>
        Effect.gen(function* () {
          yield* requireOn
          const chat = touch(sessionID)
          if (chat.storeID === undefined && !chat.missing) yield* readView(chat)
          const now = yield* context()
          if (chat.storeID === undefined) return { items: [], asOf: now.now }
          // A list kept current asks for the rows stored from one it holds on: CPP's number for that row, held here for
          // the rows read last (a web tool call's ID carries it). CPP numbers a request as it ends and lists it by when
          // it began, so a row above that one may have a lower number: the lowest is asked from, and every row above is
          // read again, that one too.
          const named =
            input.after === undefined || input.cursor !== undefined
              ? undefined
              : Pacer.promptless(input.after)
                ? Number(input.after.slice("row:".length))
                : heldIDs.get(input.after)
          const since = named === undefined ? undefined : heldRows.get(named)?.at
          const after =
            named === undefined
              ? undefined
              : heldRows
                  .values()
                  .reduce(
                    (least, row) => (since !== undefined && row.at >= since ? Math.min(least, row.id) : least),
                    named,
                  ) - 1
          const query = new URLSearchParams({
            session: String(chat.storeID),
            children: "1",
            from: "0",
            limit: String(Math.min(Math.max(input.limit ?? 50, 1), 500)),
            ...(input.cursor ? { cursor: input.cursor } : {}),
            ...(after !== undefined && Number.isSafeInteger(after) ? { after: String(after) } : {}),
            ...(input.filter === "misses" ? { verdict: "miss,partial" } : {}),
            totals: "0",
          })
          const answer = yield* get(`/pacer/v1/monitor/requests?${query}`, PacerWire.Rows).pipe(
            Effect.mapError(unavailable),
          )
          const listed = PacerWire.rows(answer.items)
          keepRows(listed)
          const sender = yield* senders(chat, listed)
          const copied = yield* copies(listed, now)
          return {
            items: listed.map((row) => shape(row, sender(row), now, copied)),
            ...(answer.next ? { cursor: answer.next } : {}),
            ...(query.has("after") ? { after: input.after } : {}),
            asOf: now.now,
          }
        }),
      prompt: (requestID) =>
        Effect.gen(function* () {
          // A request that goes by its row sent no prompt; CPP's reads by request ID can't name it.
          if (Pacer.promptless(requestID)) return undefined
          const answered = prompts.get(requestID)
          if (answered) {
            remember(requestID, answered)
            return answered
          }
          yield* requireOn
          // What it is compared with is the request its row names (`cache_base`), else the one its prompt names
          // (`previous`): that read needs one of their answers. A request the chat's pages listed names it before
          // anything is read, so that row is read beside its prompt in one round trip, or not at all when it was listed
          // too. Its own row is the one listed, with what its prompt's answer says of it now: CPP may refine a verdict
          // after listing it. Only a request no page listed costs a read of its row.
          const listed = heldIDs.get(requestID)
          const held = listed === undefined ? undefined : heldRows.get(listed)
          const early = held?.cache_base ?? undefined
          const [prompt, own, guessed] = yield* Effect.all(
            [
              get(`/pacer/v1/prompts/${encodeURIComponent(requestID)}?rows=1`, PacerWire.Prompt).pipe(
                Effect.catchTag("PacerHttp.NotFound", () => Effect.succeed(undefined)),
              ),
              held ? Effect.succeed(held) : oneRow(requestID),
              early === undefined ? Effect.succeed(undefined) : baseRow(early),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.mapError(unavailable))
          if (!own) return undefined
          const row = PacerWire.row({ ...own, ...prompt?.request }) ?? own
          keepRows([row])
          const compared = row.cache_base ?? prompt?.previous ?? undefined
          const base = compared === undefined ? undefined : compared === early ? guessed : yield* baseRow(compared)
          const sessionID = row.session_ext ? byUuid.get(row.session_ext.toLowerCase()) : undefined
          const sender = yield* senders(sessionID && chats.get(sessionID), [row])
          const now = yield* context()
          const change = PacerWire.promptChange(
            prompt,
            shape(row, sender(row), now, yield* copies([row], now)),
            base && { id: PacerWire.requestID(base), at: rowAt(base, now) },
            now,
          )
          // CPP may store a prompt just after its request's row: an answer without one is not kept.
          if (change.kept !== "none") remember(requestID, change)
          return change
        }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    PacerEndpoint.node,
    PacerHttp.node,
    PacerModels.node,
    PacerEnv.node,
    PacerNotices.node,
    PacerAttention.node,
    PacerReviews.node,
    PushList.node,
    PacerBadges.node,
    PacerStatus.node,
    PacerWarmth.node,
    PacerNews.node,
    SubagentCaps.node,
    PhoneAttention.node,
    Bus.node,
    Job.node,
    Session.node,
    PacerWakes.node,
  ],
})

/** The chat a background job counts for: a subagent's parent, else its own. */
function owner(job: Job.Recovery) {
  return job.kind === "subagent" ? job.parentSessionID : job.sessionID
}

/** A CPP before the activity events refuses their type: 400, its message naming the types it knows. */
function unknownType(error: PacerHttp.Error) {
  return error._tag === "PacerHttp.Unexpected" && error.status === 400 && error.reason.startsWith("type is ")
}

/** At most `bytes` bytes of UTF-8, cut at a character. */
function truncate(text: string, bytes: number) {
  const encoded = new TextEncoder().encode(text)
  if (encoded.length <= bytes) return text
  return new TextDecoder().decode(encoded.subarray(0, bytes)).replace(/\uFFFD$/u, "")
}

function sameModel(a: Model.Ref, b: Model.Ref) {
  return a.id === b.id && a.providerID === b.providerID && a.variant === b.variant
}
