import { PhoneAttention } from "@opencode/core/attention/phone"
import { PacerAttention } from "@opencode/core/pacer/attention"
import { InvalidRequestError } from "@opencode/protocol/errors"
import { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import { Clock, Deferred, Effect, Option, Queue, Stream } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import type { EventFeed } from "../event-feed"
import { ServerInfo } from "../server-info"

// A player that falls this far behind loses the newest occurrences rather than holding up the TUI that reports them.
const PLAYER_BACKLOG = 64

// How long the service knows an occurrence by its key. The TUIs on a chat report it within moments of each other.
const KEYED_MS = 10 * 60_000
// An occurrence without a key (a plugin's request) is the same as one of its kind, chat, title and message this recent.
export const UNKEYED_MS = 3_000
// The most occurrences it knows at once, should TUIs report very many; the oldest goes first.
const REMEMBERED = 1_000

// How long a player may take to say whether a key was pressed at its computer; one that says nothing counts as not.
const WHERE_MS = 1_000
// How long the one computer may take to send what its clipboard holds: a large picture over a slow line.
const CONTENT_MS = 30_000
// How long it may take to say whether its browser got an address.
const OPEN_MS = 5_000

type Reply = Attention.ClipboardReply | Attention.BrowserReply
type Question =
  | { readonly type: "clipboard"; readonly ask: "where" | "content" }
  | { readonly type: "browser"; readonly url?: string }

// A test reads as one: its title is "openforge test".
const TEST_MESSAGES: Record<Attention.TestKind, string> = {
  done: "A chat is done",
  look: "A chat has something to see",
  blocked: "A chat can't go on without you",
  reply: "A chat replied",
  subagent_done: "A subagent is done",
  question: "A question waits for an answer",
  permission: "A permission waits for an answer",
  error: "A chat failed",
}

/**
 * `attention.*` in the `server.experimental` group: TUIs report the notifications they show, and the players that
 * follow this service (`openforge notify`) get each one. Every TUI that shows a chat reports its occurrences: the first
 * report of one plays its sound, the first from a TUI that can show a notification shows it, the others are told it
 * is handled, and the players get it once. Only the connected players and the occurrences of the last minutes are
 * kept, in memory; with no player, a report costs nothing but its answer.
 */
export const makeAttention = Effect.gen(function* () {
  const pacer = yield* PacerAttention.Service
  const phone = yield* PhoneAttention.Service
  const first = createFirsts()
  // Whose the notification is: a player's that shows them, else the first TUI's that can show one. A TUI in tmux
  // without its terminal's sequence can't, and must not take it from one in a terminal that can.
  const shown = createFirsts()
  // Each player's queue, whether it shows desktop notifications, and the computer whose clipboard it can read or on
  // which it can open an address.
  const players = new Map<
    Queue.Queue<string>,
    { readonly desktop: boolean; readonly clipboard?: string; readonly browser?: string }
  >()
  // What players were asked about their computer, until they answer.
  const asked = new Map<string, Deferred.Deferred<Reply>>()
  const ask = (player: Queue.Queue<string>, question: Question, ms: number) =>
    Effect.gen(function* () {
      const id = crypto.randomUUID()
      const reply = yield* Deferred.make<Reply>()
      asked.set(id, reply)
      Queue.offerUnsafe(player, frame({ ...question, id }))
      return yield* Deferred.await(reply).pipe(
        Effect.timeoutOption(ms),
        Effect.ensuring(Effect.sync(() => asked.delete(id))),
      )
    })
  /** The one computer of those that `can` at which the person just pressed a key; none when it isn't sure which. */
  const sitsAt = Effect.fnUntraced(function* (can: "clipboard" | "browser", question: Question, terminals: number) {
    const able = [...players].flatMap(([queue, player]) => {
      const computer = player[can]
      return computer === undefined ? [] : [{ queue, computer }]
    })
    const replies = yield* Effect.forEach(
      able,
      (player) =>
        ask(player.queue, question, WHERE_MS).pipe(
          Effect.map((reply) =>
            Option.isSome(reply) && reply.value.type === "where" ? [{ ...player, ...reply.value }] : [],
          ),
        ),
      { concurrency: "unbounded" },
    )
    const told = replies.flat()
    const here = told.filter((reply) => reply.here)
    // Two players of one computer are one computer.
    const computers = [...new Set(here.map((player) => player.computer))]
    const each = new Map<string, number>()
    for (const reply of told) each.set(reply.computer, Math.max(reply.terminals, each.get(reply.computer) ?? 0))
    const unseen = [...each.values()].reduce((sum, count) => sum + count, 0) < terminals
    const one = here[0]
    if (one !== undefined && computers.length === 1 && !unseen) return one
    yield* Effect.logDebug(`${can} asked for, no single computer`, { players: able.length, computers, unseen })
    return {
      type: "unknown" as const,
      computers,
      players: able.length,
      ...(unseen && computers.length > 0 ? { unseen: true as const } : {}),
    }
  })
  const connected = (): Attention.Players => ({
    sound: players.size > 0,
    desktop: Array.from(players.values()).some((player) => player.desktop),
  })
  const deliver = (event: Attention.FollowEvent) => {
    if (players.size === 0) return
    const encoded = frame(event)
    for (const queue of players.keys()) Queue.offerUnsafe(queue, encoded)
  }

  // A CLIProxyPacer notification no TUI claimed (none is open): the players get it with its event's defaults, a
  // notification and its sound. It goes as a `default` occurrence with the sound's ID, which every player reads (one
  // before 2026-11-19 knows no other kind for it).
  yield* pacer.unclaimed((raised) =>
    Effect.gen(function* () {
      const silent = (yield* phone.at("pacer")) === "phone"
      deliver({
        type: "occurrence",
        occurrence: {
          kind: "default",
          title: raised.title,
          message: raised.message,
          notify: true,
          ...(silent ? {} : { sound: { name: "default", id: PacerAttention.SOUND } }),
          focused: false,
          key: raised.key,
        },
      })
      if (!silent && players.size > 0) yield* phone.sounded(`pacer/${raised.batch}`)
    }),
  )

  // A player tells the other services of its computer where the person is by this one's clients.
  const front = (word: PhoneAttention.Word | undefined) =>
    Effect.map(
      Clock.currentTimeMillis,
      (now): Attention.FollowEvent => ({
        type: "front",
        ...(word && { at: word.at, ago: now - word.time, ...(word.kinds && { kinds: word.kinds }) }),
      }),
    )
  yield* phone.onOwn((word) => Effect.map(front(word), deliver))

  return {
    claim: (batch: string) => Effect.map(pacer.claim(batch), (data) => ({ data })),
    watch: (payload: Attention.Watch) =>
      Effect.gen(function* () {
        if ((payload.stream !== undefined) === (payload.client !== undefined)) {
          return yield* new InvalidRequestError({ message: "Exactly one of stream or client is required" })
        }
        yield* phone.watch(payload)
        return HttpApiSchema.NoContent.make()
      }),
    front: (payload: Attention.Front) => phone.front(payload).pipe(Effect.as(HttpApiSchema.NoContent.make())),
    occurrence: (occurrence: Attention.Occurrence) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const mine = first(occurrence, now)
        const players = connected()
        const player = mine && players.desktop
        // A TUI that says nothing of it (before 0.0.126) counts as able to show one.
        const shows = (player || occurrence.canShow !== false) && shown(occurrence, now)
        yield* Effect.logDebug("attention occurrence reported", {
          kind: occurrence.kind,
          sessionID: occurrence.sessionID,
          key: occurrence.key,
          answer: mine ? "play" : "handled",
          notification: player
            ? "player"
            : shows
              ? "reporter"
              : occurrence.canShow === false
                ? "cannot_show"
                : "handled",
        })
        // `sound` and `desktop` say so to a TUI that knows no `handled` too.
        if (!mine) return { data: { sound: true, desktop: !shows, handled: true as const } }
        // The app in front of the person tells it: here it makes no sound, as if a player played it.
        // CLIProxyPacer's have a kind of their own on the phone only.
        const kind = occurrence.key?.startsWith("pacer/") ? "pacer" : occurrence.kind
        const silent = occurrence.sound !== undefined && (yield* phone.at(kind)) === "phone"
        if (!silent && occurrence.sound !== undefined && occurrence.key !== undefined)
          yield* phone.sounded(occurrence.key)
        // Every service on the person's computer tells of the same thing on CLIProxyPacer: its players know it by this key.
        const shared = kind === "pacer" ? yield* pacer.keyOf(occurrence.key!.slice("pacer/".length)) : undefined
        deliver({
          type: "occurrence",
          occurrence: { ...occurrence, ...(silent && { sound: undefined }), ...(shared && { key: shared }) },
        })
        return { data: silent ? { ...players, sound: true } : players }
      }),
    test: (kind: Attention.TestKind) =>
      Effect.sync(() => {
        deliver({
          type: "occurrence",
          test: true,
          occurrence: {
            kind,
            title: `${Product.name} test`,
            message: TEST_MESSAGES[kind],
            notify: true,
            sound: { name: kind },
            focused: false,
          },
        })
        return { data: connected() }
      }),
    clipboard: (terminals: number) =>
      Effect.gen(function* () {
        const found = yield* sitsAt("clipboard", { type: "clipboard", ask: "where" }, terminals)
        if (found.type === "unknown") return { data: found }
        const { computer } = found
        const reply = yield* ask(found.queue, { type: "clipboard", ask: "content" }, CONTENT_MS)
        const answer = Option.getOrUndefined(reply)
        // Never what it holds.
        yield* Effect.logDebug("clipboard asked for", { computer, answer: answer?.type ?? "timed_out" })
        if (answer?.type === "content") return { data: { ...answer, computer } }
        const why = answer === undefined ? "timed_out" : answer.type === "nothing" ? answer.why : "failed"
        return { data: { type: "nothing" as const, computer, why } }
      }),
    browser: (input: Attention.BrowserAsk) =>
      Effect.gen(function* () {
        const found = yield* sitsAt("browser", { type: "browser" }, input.terminals)
        if (found.type === "unknown") return { data: found }
        const { computer } = found
        const reply = yield* ask(found.queue, { type: "browser", url: input.url }, OPEN_MS)
        const opened = Option.isSome(reply) && reply.value.type === "opened"
        // Never the address.
        yield* Effect.logDebug("browser asked for", { computer, opened })
        return { data: { type: opened ? ("opened" as const) : ("failed" as const), computer } }
      }),
    reply: (id: string, reply: Reply) =>
      Effect.gen(function* () {
        const waiting = asked.get(id)
        return { data: waiting !== undefined && (yield* Deferred.succeed(waiting, reply)) }
      }),
    follow: (desktop: boolean, computer: { readonly clipboard?: string; readonly browser?: string }) =>
      Effect.gen(function* () {
        const info = yield* ServerInfo.Service
        const stream = crypto.randomUUID()
        const events = Stream.unwrap(
          Effect.acquireRelease(
            Queue.dropping<string>(PLAYER_BACKLOG).pipe(
              Effect.tap((queue) =>
                Effect.gen(function* () {
                  players.set(queue, { desktop, clipboard: computer.clipboard, browser: computer.browser })
                  yield* phone.openPlayer(stream)
                  const word = yield* phone.own
                  if (word) Queue.offerUnsafe(queue, frame(yield* front(word)))
                }),
              ),
            ),
            (queue) =>
              Effect.sync(() => players.delete(queue)).pipe(
                Effect.andThen(phone.closePlayer(stream)),
                Effect.andThen(Queue.shutdown(queue)),
                Effect.asVoid,
              ),
          ).pipe(
            Effect.map((queue) =>
              Stream.make(frame({ type: "following", version: info.app.version ?? "unknown", stream })).pipe(
                Stream.concat(Stream.fromQueue(queue)),
              ),
            ),
          ),
        )
        const heartbeat = Stream.tick("15 seconds").pipe(Stream.map(() => ": heartbeat\n\n"))
        return HttpServerResponse.stream(
          events.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
          {
            contentType: "text/event-stream",
            headers: {
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            },
          },
        )
      }),
  }
})

/** Lets a TUI name the chat it shows for as long as its `/api/event` stream is open. */
export const phoneWatchExtension: Effect.Effect<EventFeed.Extension, never, PhoneAttention.Service> = Effect.gen(
  function* () {
    const phone = yield* PhoneAttention.Service
    return {
      open: (stream) => Effect.acquireRelease(phone.openStream(stream), () => phone.unwatchStream(stream)),
    } satisfies EventFeed.Extension
  },
)

function frame(event: Attention.FollowEvent) {
  return `data: ${JSON.stringify(event)}\n\n`
}

/** Whether a call at `now` (ms) is the first of its occurrence: by its key, else by what it says, for a while. */
export function createFirsts() {
  // Each occurrence the service knows, until when.
  const known = new Map<string, number>()
  return (occurrence: Attention.Occurrence, now: number) => {
    for (const [id, until] of known) if (until <= now) known.delete(id)
    const id =
      occurrence.key === undefined
        ? JSON.stringify([occurrence.kind, occurrence.sessionID ?? null, occurrence.title, occurrence.message])
        : `key:${occurrence.key}`
    if (known.has(id)) return false
    const oldest = known.keys().next()
    if (known.size >= REMEMBERED && !oldest.done) known.delete(oldest.value)
    known.set(id, now + (occurrence.key === undefined ? UNKEYED_MS : KEYED_MS))
    return true
  }
}
