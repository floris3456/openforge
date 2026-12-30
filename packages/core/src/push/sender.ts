export * as PushSender from "./sender.js"

import { Clock, Context, Effect, Layer, Option, Schema, Scope, Semaphore } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import type { Push } from "@opencode/schema/push"
import { SessionMessage } from "@opencode/schema/session-message"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { KV } from "../kv.js"
import { PushCrypto } from "./crypto.js"
import { PushList } from "./list.js"

export interface Notification {
  /** What a later `clear` names: the permission request, the form, the session for a finished turn, the message for a reply for the person, a pacer key, a review key, or a plugin's id. */
  readonly id: string
  readonly type: "turn" | "form" | "permission" | "pacer" | "review" | "plugin"
  /** The session to open: the top-level one, or the one a plugin named (empty for `pacer` and `review`). And the folder it works in. */
  readonly sessionID: string
  readonly directory: string
  /** When the event happened, in ms since the epoch. */
  readonly time: number
  /** Semantic notification kind (`done`, `reply`, `subagent_done`, `question`, `permission`, `error`, `pacer`, and a reply for the person's). */
  readonly kind?: string
  /** Deterministic event key for phone-side deduplication. */
  readonly key?: string
  readonly title: string
  readonly body: string
  readonly data: Push.Data
  /** True when the notification needs the person. Phones at the `attention` level get only these. */
  readonly attention: boolean
  /** The person sits at the PC, which tells them too: the phone shows it without a sound. */
  readonly quiet?: true
}

/** What is asked of one notification reaches a phone in the order it was asked for. */
export interface Interface {
  /** Sends to every phone that wants it, in the background. */
  readonly send: (notification: Notification) => Effect.Effect<void>
  /** Removes the notifications sent under these ids from the phones that got them, in the background. */
  readonly clear: (ids: ReadonlyArray<string>, time: number) => Effect.Effect<void>
  /** Removes those of a session's finished turns and of its replies for the person: it was opened or written in. */
  readonly clearTurns: (sessionID: string, time: number) => Effect.Effect<void>
  /** Removes every notification sent for this session, for when the session is deleted. */
  readonly clearSession: (sessionID: string, time: number) => Effect.Effect<void>
  /**
   * Removes the permissions and forms an earlier service sent and this one didn't. For when that service's turns go on:
   * they ask again what still waits, and nothing would ever clear what they don't.
   */
  readonly clearLeft: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PushSender") {}

/** Whether a notification sent under `id` for `sessionID` is of a finished turn of `chat` or of its reply for the person. */
export const ofTurn = (id: string, sessionID: string, chat: string) =>
  id === chat || (sessionID === chat && isReply(id))
const isReply = Schema.is(SessionMessage.ID)

const maxMessageBytes = 2600
const maxBodyChars = 200
/** How much of a turn's answer goes with its notification, from its start. */
export const TEXT_CHARS = 600
const attempts = 3
// Which phones were sent a notification, so a clear goes only to them.
const Sent = Schema.Struct({ sessionID: Schema.String, devices: Schema.Array(Schema.String) })
const decodeSent = Schema.decodeUnknownOption(Sent)
const sentKey = (id: string) => `push:sent:${id}`
const sentPrefix = "push:sent:"

/**
 * Drops characters from the end of `text` until its JSON is at least `bytes` shorter, then adds "…". Undefined when
 * nothing is left.
 */
const shorten = (text: string, bytes: number) => {
  const chars = Array.from(text)
  let dropped = 0
  while (chars.length > 0 && dropped < bytes + 3) {
    dropped += Buffer.byteLength(JSON.stringify(chars.pop()), "utf8") - 2
  }
  if (chars.length === 0) return undefined
  return chars.join("") + "…"
}

type Over = (data: Push.Data) => number
/** One cut, applied while the message is still too big. */
type Step = (data: Push.Data, over: Over) => Push.Data

/** Keeps resources in order while they fit. The first that doesn't is shortened if that fits, and the rest are dropped. */
const cutResources: Step = (data, over) => {
  const all = data.resources
  if (!all) return data
  const cut = (kept: ReadonlyArray<string>): Push.Data => ({
    ...data,
    resources: kept,
    ...(kept.length < all.length && { resourceCount: all.length }),
    truncated: true,
  })
  const kept: string[] = []
  for (const item of all) {
    const bytes = over(cut([...kept, item]))
    if (bytes > 0) {
      const short = shorten(item, bytes)
      return cut(short === undefined ? kept : [...kept, short])
    }
    kept.push(item)
  }
  return cut(kept)
}

/** A cut to the form's field. `change` returns undefined when it has nothing to cut. */
const cutField =
  (change: (field: Push.Field, over: (field: Push.Field) => number) => Push.Field | undefined): Step =>
  (data, over) => {
    const [field] = data.fields ?? []
    const cut = (field: Push.Field): Push.Data => ({ ...data, fields: [field], truncated: true })
    const next = field && change(field, (field) => over(cut(field)))
    return next ? cut(next) : data
  }

// In the order of specs/v2/push.md: bulk goes before small facts.
const steps: ReadonlyArray<Step> = [
  (data) => (data.inlineReply ? { ...data, inlineReply: undefined, truncated: true } : data),
  (data, over) => {
    if (data.error?.message === undefined) return data
    const marked: Push.Data = { ...data, truncated: true }
    return { ...marked, error: { ...data.error, message: shorten(data.error.message, over(marked)) } }
  },
  cutResources,
  cutField((field) =>
    field.options?.some((option) => option.description !== undefined)
      ? { ...field, options: field.options.map((option) => ({ label: option.label, value: option.value })) }
      : undefined,
  ),
  cutField((field, over) =>
    field.description === undefined ? undefined : { ...field, description: shorten(field.description, over(field)) },
  ),
  (data, over) => {
    if (data.text === undefined) return data
    const marked: Push.Data = { ...data, truncated: true }
    return { ...marked, text: shorten(data.text, over(marked)) }
  },
]

/**
 * The JSON the phone decrypts, cut so the box stays within the relay's limit. Anything cut or left out of `data` sets
 * `truncated: true`. Ids, the title and the body are never cut. The format is described in specs/v2/push.md.
 */
export const message = (notification: Notification) => {
  const chars = Array.from(notification.body)
  const body = chars.length > maxBodyChars ? chars.slice(0, maxBodyChars - 1).join("") + "…" : notification.body
  const make = (data: Push.Data, directory?: string) =>
    JSON.stringify({
      v: 1,
      type: notification.type,
      id: notification.id,
      time: notification.time,
      sessionID: notification.sessionID,
      directory,
      ...(notification.attention && { attention: true }),
      ...(notification.quiet && { quiet: true }),
      ...(notification.kind && { kind: notification.kind }),
      ...(notification.key && { key: notification.key }),
      title: notification.title,
      body,
      data,
    })
  const initial = make(notification.data, notification.directory)
  if (Buffer.byteLength(initial, "utf8") <= maxMessageBytes) return initial
  const over: Over = (data) => Buffer.byteLength(make(data, notification.directory), "utf8") - maxMessageBytes
  let data = notification.data
  for (const step of steps) {
    const next = step(data, over)
    if (next === data) continue
    data = next
    const serialized = make(data, notification.directory)
    if (Buffer.byteLength(serialized, "utf8") <= maxMessageBytes) return serialized
  }
  return make({
    requestID: data.requestID,
    formID: data.formID,
    replySessionID: data.replySessionID,
    chatTitle: data.chatTitle,
    kind: data.kind,
    fieldCount: data.fieldCount,
    decisions: data.decisions,
    outcome: data.outcome,
    messageID: data.messageID,
    idleMessageID: data.idleMessageID,
    background: data.background,
    page: data.page,
    params: data.params,
    ref: data.ref,
    task: data.task,
    taskTitle: data.taskTitle,
    kinds: data.kinds,
    round: data.round,
    item: data.item,
    truncated: true,
  })
}

export const level = (device: PushList.Stored, sessions: Record<string, Push.Bell>, sessionID: string) =>
  device.sessions[sessionID]?.level ?? sessions[sessionID]?.level ?? device.settings.default

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const list = yield* PushList.Service
    const kv = yield* KV.Service
    const http = yield* HttpClient.HttpClient
    const scope = yield* Scope.Scope

    // The relay delivers a silent box without an alert: it only wakes the app.
    const post = (url: string, box: string, silent: boolean) =>
      http
        .execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(silent ? { box, silent } : { box })))
        .pipe(
          Effect.flatMap((response) => response.text.pipe(Effect.ignore, Effect.as(response.status))),
          Effect.timeout("10 seconds"),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.orElseSucceed(() => undefined),
        )

    // Sends and clears are worked out one after the other, as they were asked for: a clear finds what the send before it
    // recorded. The relays are no part of that turn, only of the one a phone has for each notification, so that a clear
    // follows a send still being tried again and a slow relay holds up nothing else.
    const turn = Semaphore.makeUnsafe(1)
    const turns = KeyedMutex.makeUnsafe<string>()
    const started = yield* Clock.currentTimeMillis
    // What this service sent and hasn't cleared.
    const own = new Set<string>()
    const inTurn = (work: Effect.Effect<void>) =>
      turn.withPermit(work).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
    const queue = (device: PushList.Stored, id: string, text: string, silent: boolean) =>
      push(device, text, silent).pipe(
        Effect.ignoreCause({
          log: "Warn",
          message: silent ? "Failed to clear a push notification" : "Failed to send a push notification",
        }),
        turns.withLock(`${device.id} ${id}`),
        Effect.forkIn(scope, { startImmediately: true }),
      )

    const push = Effect.fn("PushSender.push")(function* (device: PushList.Stored, text: string, silent: boolean) {
      const box = PushCrypto.seal(device.secret, device.id, text)
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const status = yield* post(device.callbackURL, box, silent)
        if (status === 404 || status === 410) return yield* list.removeGone(device.id, device.callbackURL)
        if (status !== undefined && status < 300) return
        if (status !== undefined && status < 500)
          return yield* Effect.logWarning("relay rejected a push notification", { deviceID: device.id, status })
        if (attempt < attempts) yield* Effect.sleep("1 second")
      }
      yield* Effect.logWarning("gave up sending a push notification", { deviceID: device.id, attempts })
    })

    const getSent = Effect.fn("PushSender.getSent")(function* (id: string) {
      return Option.getOrUndefined(decodeSent(yield* kv.get(sentKey(id))))
    })

    const deliver = Effect.fn("PushSender.deliver")(function* (notification: Notification) {
      const targets = yield* list.targets()
      if (targets.settings.paused) return
      const devices = targets.devices.filter((device) => {
        if (device.paused) return false
        const wanted = level(device, targets.sessions, notification.sessionID)
        if (wanted === "none") return false
        if (wanted === "attention" && !notification.attention) return false
        return true
      })
      if (devices.length === 0) return
      if (notification.sessionID || notification.type === "review" || notification.type === "plugin") {
        const previous = yield* getSent(notification.id)
        own.add(notification.id)
        // Recorded before pushing, so a clear that comes while the pushes are in flight still reaches these phones.
        yield* kv.set(sentKey(notification.id), {
          sessionID: notification.sessionID,
          devices: Array.from(new Set([...(previous?.devices ?? []), ...devices.map((device) => device.id)])),
        })
      }
      const text = message(notification)
      yield* Effect.forEach(devices, (device) => queue(device, notification.id, text, false), { discard: true })
    })

    const clear = Effect.fn("PushSender.clear")(function* (ids: ReadonlyArray<string>, time: number) {
      const cleared: (typeof Sent.Type & { id: string })[] = []
      for (const id of ids) {
        own.delete(id)
        // openforge (task hwhy5dzpn3xr): asked first, since nearly every prompt finds none, and the read goes along
        // with the prompt's event.
        const sent = (yield* getSent(id)) && Option.getOrUndefined(decodeSent(yield* kv.take(sentKey(id))))
        if (sent) cleared.push({ id, ...sent })
      }
      if (cleared.length === 0) return
      const targets = yield* list.targets()
      yield* Effect.forEach(
        cleared.flatMap((item) =>
          targets.devices
            .filter((device) => item.devices.includes(device.id))
            .map((device) =>
              queue(device, item.id, JSON.stringify({ v: 1, type: "clear", ids: [item.id], time }), true),
            ),
        ),
        (pushed) => pushed,
        { discard: true },
      )
    })

    const sentIDs = Effect.fn("PushSender.sentIDs")(function* (of: (id: string, sessionID: string) => boolean) {
      return (yield* KV.scanAll(kv, sentPrefix, 1000)).flatMap((entry) => {
        const id = entry.key.slice(sentPrefix.length)
        const sent = decodeSent(entry.value)
        return Option.isSome(sent) && of(id, sent.value.sessionID) ? [id] : []
      })
    })

    return Service.of({
      send: (notification) => inTurn(deliver(notification)),
      clear: (ids, time) => (ids.length === 0 ? Effect.void : inTurn(clear(ids, time))),
      clearTurns: (sessionID, time) =>
        inTurn(sentIDs((id, sent) => ofTurn(id, sent, sessionID)).pipe(Effect.flatMap((ids) => clear(ids, time)))),
      clearSession: (sessionID, time) =>
        inTurn(sentIDs((_, sent) => sent === sessionID).pipe(Effect.flatMap((ids) => clear(ids, time)))),
      // A finished turn's id is its session's, a reply's for the person its message's; a review has no sessionID. All
      // three must stay across restarts.
      clearLeft: inTurn(
        sentIDs((id, sessionID) => sessionID !== "" && id !== sessionID && !isReply(id) && !own.has(id)).pipe(
          Effect.flatMap((ids) => clear(ids, started)),
        ),
      ),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PushList.node, KV.node, httpClient] })
