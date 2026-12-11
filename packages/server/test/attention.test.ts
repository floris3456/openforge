import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client"
import type { Attention } from "@opencode/schema/attention"
import { SessionID } from "@opencode/schema/session-id"
import { Effect, Schedule } from "effect"
import { HttpServer } from "effect/http"
import { it } from "../../core/test/lib/effect"
import { createFirsts, UNKEYED_MS } from "../src/handlers/attention"
import { ServerProcess } from "../src/process"

const authorization = `Basic ${btoa("opencode:secret")}`
const occurrence = {
  kind: "done",
  sessionID: "ses_attention",
  title: "Fix the build",
  message: "Session done",
  notify: true,
  sound: { name: "done" },
  focused: false,
} as const

const start = ServerProcess.start<never, never>({
  hostname: "127.0.0.1",
  port: 0,
  password: "secret",
  app: { version: "test-version" },
  database: { path: ":memory:" },
})

// A player follows the service; the TUI's report says which players are connected, so it leaves its sound and, for a
// player that shows desktop notifications, its own notification to them.
it.live("a report reaches every following player and says which kinds of player are connected", () =>
  Effect.gen(function* () {
    const server = yield* start
    const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
    // Each report is another event's occurrence, also each time a repeat runs it again.
    let events = 0
    const next = () => ({ ...occurrence, key: `ses_attention/evt_${++events}` })
    const report = (item?: ReturnType<typeof next>) =>
      Effect.promise(() => api.experimental.attention.occurrence(item ?? next()))

    expect(yield* report()).toEqual({ sound: false, desktop: false })

    const stop = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => stop.abort()))
    const follow = (desktop: boolean) =>
      api.experimental.attention.follow({ desktop }, { signal: stop.signal })[Symbol.asyncIterator]()
    const quiet = follow(false)
    expect((yield* Effect.promise(() => quiet.next())).value).toEqual({ type: "following", version: "test-version" })
    const second = next()
    expect(yield* report(second)).toEqual({ sound: true, desktop: false })
    expect((yield* Effect.promise(() => quiet.next())).value).toEqual({ type: "occurrence", occurrence: second })

    const desktop = follow(true)
    expect((yield* Effect.promise(() => desktop.next())).value).toMatchObject({ type: "following" })
    const third = next()
    expect(yield* report(third)).toEqual({ sound: true, desktop: true })
    for (const player of [quiet, desktop])
      expect((yield* Effect.promise(() => player.next())).value).toEqual({ type: "occurrence", occurrence: third })

    expect(yield* Effect.promise(() => api.experimental.attention.test({ kind: "question" }))).toEqual({
      sound: true,
      desktop: true,
    })
    for (const player of [quiet, desktop])
      expect((yield* Effect.promise(() => player.next())).value).toEqual({
        type: "occurrence",
        test: true,
        occurrence: {
          kind: "question",
          title: "openforge test",
          message: "A question waits for an answer",
          notify: true,
          sound: { name: "question" },
          focused: false,
        },
      })

    // A player that goes away no longer counts, once the service sees its stream close.
    stop.abort()
    const deadline = Date.now() + 10_000
    const answer = yield* report().pipe(
      Effect.repeat({
        until: (players) => !players.sound || Date.now() > deadline,
        schedule: Schedule.spaced("20 millis"),
      }),
    )
    expect(answer).toEqual({ sound: false, desktop: false })
  }),
)

// The owner, 2026-12-10: the ones that are open notify "from every single open instance, so that results in a sound
// duplicated however many clients I have open". Every TUI on a chat reports its occurrence, keyed by the event that
// caused it: the first is told to play and show it, the others that it is handled, and a player gets it once.
it.live("two TUIs' reports of one event give one play", () =>
  Effect.gen(function* () {
    const server = yield* start
    const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
    const report = (item: Parameters<typeof api.experimental.attention.occurrence>[0]) =>
      Effect.promise(() => api.experimental.attention.occurrence(item))
    const handled = { sound: true, desktop: true, handled: true } as const

    // No player: the first TUI plays and shows it itself, the second neither.
    const first = { ...occurrence, key: "ses_attention/evt_one" }
    expect(yield* report(first)).toEqual({ sound: false, desktop: false })
    expect(yield* report({ ...first, focused: true, notify: false })).toEqual(handled)

    // A player follows: it gets the event once, whichever TUIs report it.
    const stop = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => stop.abort()))
    const player = api.experimental.attention.follow({ desktop: true }, { signal: stop.signal })[Symbol.asyncIterator]()
    expect((yield* Effect.promise(() => player.next())).value).toMatchObject({ type: "following" })
    const second = { ...occurrence, key: "ses_attention/evt_two" }
    expect(yield* report(second)).toEqual({ sound: true, desktop: true })
    expect(yield* report(second)).toEqual(handled)
    const third = { ...occurrence, key: "ses_attention/evt_three" }
    expect(yield* report(third)).toEqual({ sound: true, desktop: true })
    expect((yield* Effect.promise(() => player.next())).value).toEqual({ type: "occurrence", occurrence: second })
    expect((yield* Effect.promise(() => player.next())).value).toEqual({ type: "occurrence", occurrence: third })
  }),
)

// The owner's PC, 2026-12-11: one chat shown by a TUI in Ghostty and by one in tmux, whose terminal shows no
// notification. When the one in tmux reported first, it was told to show the notification, which it can't, and the one
// in Ghostty that it was handled: no notification came. The sound goes to the first report, the notification to the
// first that can show one.
it.live("the notification goes to the first TUI that can show one, the sound to the first", () =>
  Effect.gen(function* () {
    const server = yield* start
    const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
    const report = (item: Parameters<typeof api.experimental.attention.occurrence>[0]) =>
      Effect.promise(() => api.experimental.attention.occurrence(item))
    const handled = { sound: true, desktop: true, handled: true } as const

    // No player. The TUI in tmux plays the sound; the TUI in Ghostty shows the notification and plays nothing; a third
    // does neither.
    const first = { ...occurrence, key: "ses_attention/evt_tmux" }
    expect(yield* report({ ...first, canShow: false })).toEqual({ sound: false, desktop: false })
    expect(yield* report({ ...first, canShow: true })).toEqual({ sound: true, desktop: false, handled: true })
    expect(yield* report({ ...first, canShow: true })).toEqual(handled)

    // The first that can show one has it, also when it shows none because its window is focused.
    const focused = { ...occurrence, key: "ses_attention/evt_focused" }
    expect(yield* report({ ...focused, notify: false, focused: true, canShow: true })).toEqual({
      sound: false,
      desktop: false,
    })
    expect(yield* report({ ...focused, canShow: true })).toEqual(handled)

    // A report from a TUI before this field counts as able to show one, as before.
    const older = { ...occurrence, key: "ses_attention/evt_older" }
    expect(yield* report(older)).toEqual({ sound: false, desktop: false })
    expect(yield* report({ ...older, canShow: true })).toEqual(handled)

    // A player with --desktop shows it: no TUI does, and the player gets the occurrence once.
    const stop = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => stop.abort()))
    const player = api.experimental.attention.follow({ desktop: true }, { signal: stop.signal })[Symbol.asyncIterator]()
    expect((yield* Effect.promise(() => player.next())).value).toMatchObject({ type: "following" })
    const followed = { ...occurrence, key: "ses_attention/evt_followed" }
    expect(yield* report({ ...followed, canShow: false })).toEqual({ sound: true, desktop: true })
    expect(yield* report({ ...followed, canShow: true })).toEqual(handled)
    const next = { ...occurrence, key: "ses_attention/evt_next" }
    expect(yield* report(next)).toEqual({ sound: true, desktop: true })
    expect((yield* Effect.promise(() => player.next())).value).toMatchObject({
      type: "occurrence",
      occurrence: { key: "ses_attention/evt_followed" },
    })
    expect((yield* Effect.promise(() => player.next())).value).toMatchObject({
      type: "occurrence",
      occurrence: { key: "ses_attention/evt_next" },
    })
  }),
)

// A plugin's request has no key: the same kind, chat, title and message within a few seconds are one occurrence.
test("without a key, the same occurrence within a few seconds is one; later, or saying something else, another", () => {
  const first = createFirsts()
  const plugin: Attention.Occurrence = { ...occurrence, sessionID: SessionID.make(occurrence.sessionID) }
  expect(first(plugin, 0)).toBe(true)
  expect(first({ ...plugin, focused: true, notify: false }, UNKEYED_MS - 1)).toBe(false)
  expect(first({ ...plugin, message: "Session replied" }, 1)).toBe(true)
  expect(first({ ...plugin, title: "Another chat" }, 1)).toBe(true)
  expect(first({ ...plugin, sessionID: undefined }, 1)).toBe(true)
  expect(first(plugin, UNKEYED_MS)).toBe(true)
  // A key is the event's, long after: a TUI that reports it late is still told it is handled.
  const keyed = { ...plugin, key: "ses_attention/evt_late" }
  expect(first(keyed, 0)).toBe(true)
  expect(first(keyed, 5 * 60_000)).toBe(false)
  expect(first({ ...plugin, key: "ses_attention/evt_other" }, 1)).toBe(true)
})

it.live("a report with a field out of its bounds is refused", () =>
  Effect.gen(function* () {
    const server = yield* start
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/attention/occurrence", HttpServer.formatAddress(server.address)), {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ ...occurrence, message: "x".repeat(1001) }),
      }),
    )
    expect(response.status).toBe(400)
  }),
)

// A CLIProxyPacer batch is claimed by the TUI that raises it; a batch the service never told (or told and already
// claimed) is no one's.
it.live("a claim of a batch the service didn't tell is refused", () =>
  Effect.gen(function* () {
    const server = yield* start
    const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
    expect(yield* Effect.promise(() => api.experimental.attention.claim({ batch: "nobody-told-it" }))).toBe(false)
  }),
)
