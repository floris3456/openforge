export * as PhoneAttention from "./phone.js"

import { Clock, Context, Effect, Fiber, Layer, Option, Schema, Scope, Stream } from "effect"
import type { Attention } from "@opencode/schema/attention"
import { Form } from "@opencode/schema/form"
import { Pacer } from "@opencode/schema/pacer"
import { Permission } from "@opencode/schema/permission"
import type { PersonReply } from "@opencode/schema/person-reply"
import { Product } from "@opencode/schema/product"
import { SessionError } from "@opencode/schema/session-error"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ReplyHeader } from "@opencode/util/reply-header"
import { Bus } from "../bus.js"
import { StepReads } from "../database/step-reads.js"
import { Job } from "../job.js"
import { KV } from "../kv.js"
import { PacerReviews } from "../pacer/reviews.js"
import { PushList } from "../push/list.js"
import { Session } from "../session.js"
import { SessionBackground } from "../session/background.js"

// Service-side attention rules for phone push notifications (workspace task gq0vfw19ktpv): one set of rules matching
// the TUI's `attention-events.ts`, watched for chats shown by any TUI (attached or detached) and chats opened in the
// phone app. Feeds `PushWatcher` without touching the desktop follow stream or counting as a player.

/** Matches `packages/tui/src/attention-events.ts`: lets a TUI's autoaccept answer before notifying the phone. */
export const PERMISSION_GRACE = 2_000
/** Matches desktop `attention.events.subagent_done.levels` default. */
export const SUBAGENT_LEVELS = 1

const KEYED_MS = 10 * 60_000
const REMEMBERED = 1_000
const TITLE_LIMIT = 80
const MESSAGE_LIMIT = 240
// A client with the session already open reports the view the moment the turn ends, whether or not anyone is
// looking. Only a later view counts as the user having seen it.
const VIEWED_AFTER = 5_000
const WATCH_PREFIX = "attention:watch:"

const StoredSessions = Schema.Array(Session.ID)
const decodeStoredSessions = Schema.decodeUnknownOption(StoredSessions)

export type Kind =
  | PersonReply.Kind
  | "reply"
  | "subagent_done"
  | "question"
  | "permission"
  | "error"
  | "pacer"
  | "review"

export type NoticeDetail =
  | {
      readonly type: "turn"
      readonly session: Session.Info
      readonly root: Session.Info
      readonly outcome: "succeeded" | "failed"
      readonly ran: boolean
      readonly idleMessageID: SessionMessage.ID
      readonly running: readonly SessionBackground.OutstandingItem[]
      readonly error?: SessionError.Error
      /** The reply the turn ended with is for the person. */
      readonly reply?: PersonReply.Info
    }
  | {
      readonly type: "form"
      readonly form: Form.Info
      readonly root: Session.Info
    }
  | {
      readonly type: "permission"
      readonly request: Permission.Request
      readonly root: Session.Info
    }
  | {
      readonly type: "pacer"
      readonly raised: Pacer.AttentionRaised
    }
  | {
      readonly type: "review"
      readonly waiting: PacerReviews.WaitingRound
    }

export interface Notice {
  readonly kind: Kind
  readonly key: string
  readonly title: string
  readonly message: string
  readonly sessionID?: Session.ID
  readonly rootSessionID?: Session.ID
  readonly formID?: string
  readonly permissionID?: string
  readonly page?: string
  readonly params?: Readonly<Record<string, string>>
  readonly ref?: string
  readonly time: number
  readonly detail: NoticeDetail
}

export type NoticeListener = (notice: Notice) => Effect.Effect<void>
/**
 * What a phone no longer needs to show: the notifications with these ids, those of a chat's turns and of its replies for
 * the person, or everything of a top-level chat.
 */
export type Clear =
  | { readonly turns: Session.ID; readonly time: number }
  | { readonly ids: ReadonlyArray<string>; readonly time: number }
  | { readonly chat: Session.ID; readonly time: number }
export type ClearListener = (clear: Clear) => Effect.Effect<void>

export interface Interface {
  /** Sets the watched chats for a TUI `stream` (ephemeral) or a phone `client` (replaces its list, persisted). */
  readonly watch: (input: Attention.Watch) => Effect.Effect<void>
  /** The top-level chats the TUIs show now. */
  readonly shown: Effect.Effect<ReadonlySet<Session.ID>>
  /** Lets an `/api/event` stream that just opened name the chats it shows; `watch` ignores any other stream. */
  readonly openStream: (stream: string) => Effect.Effect<void>
  /** Drops an ephemeral TUI stream's watched chats when its `/api/event` stream closes. */
  readonly unwatchStream: (stream: string) => Effect.Effect<void>
  /** Subscribes a push consumer (`PushWatcher`) to the evaluated notices. */
  readonly onNotice: (listener: NoticeListener) => Effect.Effect<() => void>
  /** Subscribes a push consumer (`PushWatcher`) to what makes a notice stale, told after the notice itself. */
  readonly onClear: (listener: ClearListener) => Effect.Effect<() => void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PhoneAttention") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const kv = yield* KV.Service
    const pushList = yield* PushList.Service
    const pacerReviews = yield* PacerReviews.Service
    const scope = yield* Scope.Scope

    const streams = new Map<string, ReadonlySet<Session.ID>>()
    const clients = new Map<string, ReadonlySet<Session.ID>>()
    const listeners = new Set<NoticeListener>()
    const clearListeners = new Set<ClearListener>()

    const first = createFirsts()
    const stepped = new Set<Session.ID>()
    const ended = new Set<Session.ID>()
    const turns = new Map<Session.ID, number>()
    const forms = new Set<string>()
    const permissions = new Set<string>()
    const waiting = new Map<string, Fiber.Fiber<void, never>>()

    // Load persisted phone watches across restarts.
    let after: string | undefined
    while (true) {
      const page = yield* kv.scan({ prefix: WATCH_PREFIX, after, limit: 1000 })
      for (const entry of page.entries) {
        const client = entry.key.slice(WATCH_PREFIX.length)
        const decoded = decodeStoredSessions(entry.value)
        if (client && Option.isSome(decoded) && decoded.value.length > 0) {
          clients.set(client, new Set(decoded.value))
        }
      }
      if (!page.next) break
      after = page.next
    }

    const sessionLookup = (id: Session.ID) => sessions.get(id).pipe(Effect.option, Effect.map(Option.getOrUndefined))

    const resolveSession = Effect.fn("PhoneAttention.resolveSession")(function* (sessionID: Session.ID) {
      const target = yield* sessionLookup(sessionID)
      if (!target) return undefined
      let current = target
      let depth = 0
      const seen = new Set<Session.ID>([current.id])
      while (current.parentID && !seen.has(current.parentID)) {
        seen.add(current.parentID)
        const parent = yield* sessionLookup(current.parentID)
        if (!parent) break
        current = parent
        depth += 1
      }
      return { session: target, root: current, depth }
    })

    const rootIDOf = Effect.fn("PhoneAttention.rootIDOf")(function* (sessionID: Session.ID) {
      const resolved = yield* resolveSession(sessionID)
      return resolved ? resolved.root.id : sessionID
    })

    const isWatched = (rootID: Session.ID) => {
      for (const set of streams.values()) if (set.has(rootID)) return true
      for (const set of clients.values()) if (set.has(rootID)) return true
      return false
    }

    const hasReceivers = Effect.fn("PhoneAttention.hasReceivers")(function* () {
      if (listeners.size === 0) return false
      return yield* pushList.hasDevices()
    })

    const emit = Effect.fn("PhoneAttention.emit")(function* (notice: Notice) {
      const now = yield* Clock.currentTimeMillis
      if (!first.take(notice.key, now)) return
      for (const listener of listeners) {
        yield* listener(notice).pipe(Effect.ignoreCause({ log: "Warn", message: "PhoneAttention listener failed" }))
      }
    })

    const clear = Effect.fn("PhoneAttention.clear")(function* (stale: Clear) {
      for (const listener of clearListeners) {
        yield* listener(stale).pipe(
          Effect.ignoreCause({ log: "Warn", message: "PhoneAttention clear listener failed" }),
        )
      }
    })

    const watch = Effect.fn("PhoneAttention.watch")(function* (input: Attention.Watch) {
      const roots = new Set<Session.ID>()
      for (const id of input.sessionIDs) roots.add(yield* rootIDOf(id))
      if (input.stream !== undefined) {
        // A write resent after a release switch names a stream of the service before: nothing would ever drop it.
        if (streams.has(input.stream)) streams.set(input.stream, roots)
        return
      }
      if (input.client === undefined) return
      const key = `${WATCH_PREFIX}${input.client}`
      if (roots.size === 0) {
        clients.delete(input.client)
        yield* kv.remove(key)
        return
      }
      clients.set(input.client, roots)
      yield* kv.set(key, Array.from(roots))
    })

    const shown = Effect.sync(() => new Set(Array.from(streams.values()).flatMap((set) => Array.from(set))))

    const openStream = (stream: string) => Effect.sync(() => void streams.set(stream, new Set()))

    const unwatchStream = (stream: string) => Effect.sync(() => void streams.delete(stream))

    const prune = Effect.fn("PhoneAttention.prune")(function* (sessionID: Session.ID) {
      for (const [stream, set] of streams) {
        if (!set.has(sessionID)) continue
        const next = new Set(set)
        next.delete(sessionID)
        streams.set(stream, next)
      }
      for (const [client, set] of clients) {
        if (!set.has(sessionID)) continue
        const next = new Set(set)
        next.delete(sessionID)
        const key = `${WATCH_PREFIX}${client}`
        if (next.size === 0) {
          clients.delete(client)
          yield* kv.remove(key)
        } else {
          clients.set(client, next)
          yield* kv.set(key, Array.from(next))
        }
      }
    })

    // A deleted session has nothing left to open, and an archived one has been dealt with.
    const gone = (sessionID: Session.ID, time: number) =>
      clear({ chat: sessionID, time }).pipe(Effect.andThen(prune(sessionID)))

    const permissionEnded = Effect.fn("PhoneAttention.permissionEnded")(function* (id: string) {
      permissions.delete(id)
      const fiber = waiting.get(id)
      if (!fiber) return
      waiting.delete(id)
      yield* Fiber.interrupt(fiber)
    })

    const succeeded = Effect.fn("PhoneAttention.succeeded")(function* (
      sessionID: Session.ID,
      eventID: string,
      time: number,
      said: { readonly reply?: PersonReply.Info; readonly told?: true },
    ) {
      if (said.told) return
      if (!(yield* hasReceivers())) return
      const resolved = yield* resolveSession(sessionID)
      if (!resolved || resolved.depth > SUBAGENT_LEVELS) return
      if (!isWatched(resolved.root.id)) return
      const turn = turns.get(sessionID)
      const running = yield* SessionBackground.outstanding(
        jobs,
        { get: sessionLookup },
        sessionID,
        yield* sessions.active,
      )
      const busy =
        running.some((job) => job.kind === "subagent" || job.kind === "shell") || turns.get(sessionID) !== turn
      const title = normalizeText(resolved.session.title, Product.name, TITLE_LIMIT)
      const key = `${sessionID}/${eventID}`
      const detail: NoticeDetail = {
        type: "turn",
        session: resolved.session,
        root: resolved.root,
        outcome: "succeeded",
        ran: true,
        idleMessageID: SessionMessage.ID.fromEvent(eventID),
        running,
        ...(said.reply && { reply: said.reply }),
      }
      if (said.reply) {
        yield* emit({
          kind: said.reply.kind,
          key: `${sessionID}/${said.reply.messageID}`,
          title,
          message: normalizeText(said.reply.line, ReplyHeader.LABELS[said.reply.kind], MESSAGE_LIMIT),
          sessionID,
          rootSessionID: resolved.root.id,
          time,
          detail,
        })
        return
      }
      if (resolved.depth === 0) {
        const kind = busy ? "reply" : "done"
        const message = busy ? "Session replied" : "Session done"
        yield* emit({
          kind,
          key,
          title,
          message,
          sessionID,
          rootSessionID: resolved.root.id,
          time,
          detail,
        })
        return
      }
      if (busy) return
      yield* emit({
        kind: "subagent_done",
        key,
        title,
        message: "Subagent done",
        sessionID,
        rootSessionID: resolved.root.id,
        time,
        detail,
      })
    })

    const failed = Effect.fn("PhoneAttention.failed")(function* (
      sessionID: Session.ID,
      eventID: string,
      time: number,
      ran: boolean,
      error: SessionError.Error,
    ) {
      if (error.type === "provider.free-limit" || error.type === "provider.go-limit") return
      if (!(yield* hasReceivers())) return
      const resolved = yield* resolveSession(sessionID)
      if (!resolved || resolved.depth > SUBAGENT_LEVELS) return
      if (!isWatched(resolved.root.id)) return
      const running = yield* SessionBackground.outstanding(
        jobs,
        { get: sessionLookup },
        sessionID,
        yield* sessions.active,
      )
      const message = normalizeText(error.message, "Session failed", MESSAGE_LIMIT)
      yield* emit({
        kind: "error",
        key: `${sessionID}/${eventID}`,
        title: normalizeText(resolved.session.title, Product.name, TITLE_LIMIT),
        message,
        sessionID,
        rootSessionID: resolved.root.id,
        time,
        detail: {
          type: "turn",
          session: resolved.session,
          root: resolved.root,
          outcome: "failed",
          ran,
          idleMessageID: SessionMessage.ID.fromEvent(eventID),
          running,
          error,
        },
      })
    })

    const question = Effect.fn("PhoneAttention.question")(function* (form: Form.Info, time: number) {
      if (forms.has(form.id)) return
      forms.add(form.id)
      if (!(yield* hasReceivers())) return
      const parsed = Schema.decodeUnknownOption(Session.ID)(form.sessionID)
      if (Option.isNone(parsed)) return
      const resolved = yield* resolveSession(parsed.value)
      if (!resolved || !isWatched(resolved.root.id)) return
      yield* emit({
        kind: "question",
        key: `${form.sessionID}/${form.id}`,
        title: normalizeText(form.title || resolved.session.title, Product.name, TITLE_LIMIT),
        message: "Input needs response",
        sessionID: parsed.value,
        rootSessionID: resolved.root.id,
        formID: form.id,
        time,
        detail: { type: "form", form, root: resolved.root },
      })
    })

    const permission = Effect.fn("PhoneAttention.permission")(function* (request: Permission.Request, time: number) {
      if (permissions.has(request.id)) return
      permissions.add(request.id)
      const fiber = yield* Effect.sleep(PERMISSION_GRACE).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (!(yield* hasReceivers())) return
            const resolved = yield* resolveSession(request.sessionID)
            if (!resolved || !isWatched(resolved.root.id)) return
            yield* emit({
              kind: "permission",
              key: `${request.sessionID}/${request.id}`,
              title: normalizeText(resolved.session.title, Product.name, TITLE_LIMIT),
              message: "Permission needs input",
              sessionID: request.sessionID,
              rootSessionID: resolved.root.id,
              permissionID: request.id,
              time,
              detail: { type: "permission", request, root: resolved.root },
            })
          }),
        ),
        Effect.ignoreCause({ log: "Warn", message: "PhoneAttention permission timer failed" }),
        Effect.ensuring(Effect.sync(() => void waiting.delete(request.id))),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      waiting.set(request.id, fiber)
    })

    const pacerRaised = Effect.fn("PhoneAttention.pacerRaised")(function* (
      raised: Pacer.AttentionRaised,
      time: number,
    ) {
      if (!(yield* hasReceivers())) return
      const message = normalizeText(raised.message, "", MESSAGE_LIMIT)
      if (!message) return
      yield* emit({
        kind: "pacer",
        key: raised.key ?? `pacer/${raised.batch}`,
        title: normalizeText(raised.title, Product.name, TITLE_LIMIT),
        message,
        page: raised.page,
        params: raised.params,
        time,
        detail: { type: "pacer", raised },
      })
    })

    const unsubWaiting = yield* pacerReviews.onWaiting((waiting) =>
      Effect.gen(function* () {
        if (!(yield* hasReceivers())) return
        yield* emit({
          kind: "review",
          key: waiting.key,
          title: normalizeText(waiting.title, Product.name, TITLE_LIMIT),
          message: normalizeText(waiting.body, "Review waiting", MESSAGE_LIMIT),
          ref: waiting.ref,
          time: waiting.time,
          detail: { type: "review", waiting },
        })
      }),
    )
    // The same task may wait again right after it was answered: that is told anew.
    const unsubSettled = yield* pacerReviews.onSettled((keys, time) =>
      Effect.suspend(() => {
        for (const key of keys) first.forget(key)
        return clear({ ids: keys, time })
      }),
    )
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubWaiting()
        unsubSettled()
      }),
    )

    // One subscription, handled one event after the other: a notification is asked for before what clears it.
    yield* bus
      .subscribe([
        Form.Event.Created,
        Form.Event.Replied,
        Form.Event.Cancelled,
        Permission.Event.Asked,
        Permission.Event.Replied,
        Permission.Event.Cancelled,
        SessionEvent.InboxEnqueued,
        SessionEvent.Viewed,
        SessionEvent.Deleted,
        SessionEvent.Archived,
        SessionEvent.Step.Started,
        SessionEvent.Execution.Started,
        SessionEvent.Execution.Succeeded,
        SessionEvent.Execution.Failed,
        SessionEvent.Execution.Interrupted,
        Pacer.Event.AttentionRaised,
      ])
      .pipe(
        Stream.runForEach((event) =>
          Effect.suspend(() => {
            switch (event.type) {
              case "form.created":
                return question(event.data.form, event.created)
              case "form.replied":
              case "form.cancelled":
                forms.delete(event.data.id)
                return clear({ ids: [event.data.id], time: event.created })
              case "permission.asked":
                return permission(event.data, event.created)
              case "permission.replied":
              case "permission.cancelled":
                return permissionEnded(event.data.requestID).pipe(
                  Effect.andThen(clear({ ids: [event.data.requestID], time: event.created })),
                )
              case "session.inbox.enqueued":
                if (event.data.item.type !== "user") return Effect.void
                return clear({ turns: event.data.sessionID, time: event.created })
              case "session.viewed":
                if (event.created - event.data.idle < VIEWED_AFTER) return Effect.void
                return clear({ turns: event.data.sessionID, time: event.created })
              case "session.step.started":
                return Effect.sync(() => void stepped.add(event.data.sessionID))
              case "session.execution.started":
                return Effect.sync(() => {
                  ended.delete(event.data.sessionID)
                  turns.set(event.data.sessionID, (turns.get(event.data.sessionID) ?? 0) + 1)
                })
              case "session.execution.interrupted":
                return Effect.sync(() => {
                  ended.add(event.data.sessionID)
                  stepped.delete(event.data.sessionID)
                })
              case "session.execution.succeeded": {
                const sessionID = event.data.sessionID
                if (ended.has(sessionID)) return Effect.void
                ended.add(sessionID)
                if (!stepped.delete(sessionID)) return Effect.void
                return succeeded(sessionID, event.id, event.created, event.data)
              }
              case "session.execution.failed": {
                const sessionID = event.data.sessionID
                if (ended.has(sessionID)) return Effect.void
                ended.add(sessionID)
                const ran = stepped.delete(sessionID)
                return failed(sessionID, event.id, event.created, ran, event.data.error)
              }
              case "session.deleted":
                stepped.delete(event.data.sessionID)
                ended.delete(event.data.sessionID)
                turns.delete(event.data.sessionID)
                return gone(event.data.sessionID, event.created)
              case "session.archived":
                return gone(event.data.sessionID, event.created)
              case "pacer.attention.raised":
                return pacerRaised(event.data, event.created)
            }
          }).pipe(
            Effect.ignoreCause({ log: "Warn", message: "PhoneAttention failed to process event" }),
            (reaction) => StepReads.beside(event.id, reaction),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    const onNotice = (listener: NoticeListener) =>
      Effect.sync(() => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      })

    const onClear = (listener: ClearListener) =>
      Effect.sync(() => {
        clearListeners.add(listener)
        return () => void clearListeners.delete(listener)
      })

    return Service.of({
      watch,
      shown,
      openStream,
      unwatchStream,
      onNotice,
      onClear,
    })
  }),
)

function normalizeText(input: string | undefined, fallback: string, limit: number) {
  const text = (input ?? "")
    .replace(/[ \t]*[\r\n]+[ \t]*/g, " ")
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
    .trim()
  const normalized = text.length ? text : fallback
  return Array.from(normalized).slice(0, limit).join("")
}

function createFirsts() {
  const known = new Map<string, number>()
  return {
    take: (key: string, now: number) => {
      for (const [id, until] of known) if (until <= now) known.delete(id)
      if (known.has(key)) return false
      const oldest = known.keys().next()
      if (known.size >= REMEMBERED && !oldest.done) known.delete(oldest.value)
      known.set(key, now + KEYED_MS)
      return true
    },
    forget: (key: string) => void known.delete(key),
  }
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Bus.node, Job.node, KV.node, PacerReviews.node, PushList.node, Session.node],
})
