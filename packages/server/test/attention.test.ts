import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client"
import { PhoneAttention } from "@opencode/core/attention/phone"
import { PacerAttention } from "@opencode/core/pacer/attention"
import type { Attention } from "@opencode/schema/attention"
import { SessionID } from "@opencode/schema/session-id"
import { Effect, Schedule } from "effect"
import { HttpServer, HttpServerResponse } from "effect/http"
import { it } from "../../core/test/lib/effect"
import { createFirsts, makeAttention, UNKEYED_MS } from "../src/handlers/attention"
import { ServerProcess } from "../src/process"
import { ServerInfo } from "../src/server-info"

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
    expect((yield* Effect.promise(() => quiet.next())).value).toEqual({
      type: "following",
      version: "test-version",
      stream: expect.any(String),
    })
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

// A paste reads the clipboard of the computer the person sits at: every player that can read one is asked whether the
// key was pressed there, and only the one computer that says so for what it holds.
it.live("a paste asks one computer for its clipboard, and none when it isn't sure which", () =>
  Effect.gen(function* () {
    const server = yield* start
    const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
    const stop = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => stop.abort()))
    const paste = (terminals = 1) => Effect.promise(() => api.experimental.attention.clipboard({ terminals }))
    const asked: string[] = []
    /** A player on `computer`; `here`: the key was pressed there. */
    const player = (name: string, computer: string | undefined, here: () => boolean, data = "") =>
      Effect.promise(async () => {
        const events = api.experimental.attention
          .follow({ desktop: true, ...(computer && { clipboard: computer }) }, { signal: stop.signal })
          [Symbol.asyncIterator]()
        await events.next()
        void (async () => {
          for (;;) {
            const next = await events.next()
            if (next.done) return
            const event = next.value
            if (event.type !== "clipboard") continue
            asked.push(`${name} ${event.ask}`)
            const reply: Attention.ClipboardReply =
              event.ask === "where"
                ? { type: "where", here: here(), terminals: here() ? 1 : 0 }
                : data === ""
                  ? { type: "nothing", why: "empty" }
                  : { type: "content", mime: "text/plain", data }
            await api.experimental.attention.clipboardReply({ id: event.id, reply })
          }
        })().catch(() => {})
      })

    expect(yield* paste()).toEqual({ type: "unknown", computers: [], players: 0 })
    // A player that reads no clipboard isn't asked.
    yield* player("older", undefined, () => true)
    expect(yield* paste()).toEqual({ type: "unknown", computers: [], players: 0 })

    const sits = { at: "desk" }
    // 3 MB, more than one chunk of a request.
    const large = Buffer.alloc(3 * 1024 * 1024, "a").toString("base64")
    yield* player("desk", "desk", () => sits.at !== "nowhere", large)
    // The same computer's second player, as two services' players on one PC would be.
    yield* player("desk again", "desk", () => sits.at !== "nowhere", large)
    yield* player("laptop", "laptop", () => sits.at === "both")
    const content = yield* paste()
    expect(content).toMatchObject({ type: "content", computer: "desk", mime: "text/plain" })
    expect(content.type === "content" && content.data === large).toBe(true)
    expect(asked.filter((line) => line.endsWith("content"))).toHaveLength(1)
    expect(asked).toContain("laptop where")

    asked.length = 0
    sits.at = "both"
    const both = yield* paste()
    expect(both).toMatchObject({ type: "unknown", players: 3 })
    expect(both.type === "unknown" && both.computers.toSorted()).toEqual(["desk", "laptop"])
    sits.at = "nowhere"
    expect(yield* paste()).toEqual({ type: "unknown", computers: [], players: 3 })
    // A second terminal here had a key, and no player's computer has it: the paste may come from there.
    sits.at = "desk"
    expect(yield* paste(2)).toEqual({ type: "unknown", computers: ["desk"], players: 3, unseen: true })
    // No clipboard was read for any of these.
    expect(asked.filter((line) => line.endsWith("content"))).toEqual([])

    // An answer nobody waits for.
    const late = { id: "gone", reply: { type: "where", here: true, terminals: 1 } } as const
    expect(yield* Effect.promise(() => api.experimental.attention.clipboardReply(late))).toBe(false)
  }),
)

it.live(
  "with a helper that offers no clipboard connected, notifications reach it and a clipboard ask reads nothing",
  () =>
    Effect.gen(function* () {
      const server = yield* start
      const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
      const stop = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => stop.abort()))

      const events = api.experimental.attention
        .follow({ desktop: true }, { signal: stop.signal })
        [Symbol.asyncIterator]()
      expect((yield* Effect.promise(() => events.next())).value).toEqual({
        type: "following",
        version: "test-version",
        stream: expect.any(String),
      })

      const first = { ...occurrence, key: "ses_attention/no_clip_1" }
      expect(yield* Effect.promise(() => api.experimental.attention.occurrence(first))).toEqual({
        sound: true,
        desktop: true,
      })
      expect((yield* Effect.promise(() => events.next())).value).toEqual({ type: "occurrence", occurrence: first })

      expect(yield* Effect.promise(() => api.experimental.attention.clipboard({ terminals: 1 }))).toEqual({
        type: "unknown",
        computers: [],
        players: 0,
      })

      // The next event on the helper's stream is the next occurrence, never a clipboard question.
      const second = { ...occurrence, key: "ses_attention/no_clip_2" }
      expect(yield* Effect.promise(() => api.experimental.attention.occurrence(second))).toEqual({
        sound: true,
        desktop: true,
      })
      expect((yield* Effect.promise(() => events.next())).value).toEqual({ type: "occurrence", occurrence: second })
    }),
)

// A link opens on the computer the person sits at: every player that can open one is asked whether the click was there,
// and only the one computer that says so ever gets the address.
it.live("an address goes to the one computer the person sits at, and to none when it isn't sure which", () =>
  Effect.gen(function* () {
    const server = yield* start
    const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
    const stop = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => stop.abort()))
    const url = "https://example.com/page"
    const open = (terminals = 1) => Effect.promise(() => api.experimental.attention.browser({ url, terminals }))
    const asked: string[] = []
    const player = (name: string, computer: string | undefined, here: () => boolean, opens = true) =>
      Effect.promise(async () => {
        const events = api.experimental.attention
          .follow({ desktop: true, clipboard: name, ...(computer && { browser: computer }) }, { signal: stop.signal })
          [Symbol.asyncIterator]()
        await events.next()
        void (async () => {
          for (;;) {
            const next = await events.next()
            if (next.done) return
            const event = next.value
            asked.push(`${name} ${event.type} ${event.type === "browser" ? (event.url ?? "where") : ""}`)
            if (event.type !== "browser") continue
            const reply: Attention.BrowserReply =
              event.url === undefined
                ? { type: "where", here: here(), terminals: here() ? 1 : 0 }
                : { type: opens ? "opened" : "failed" }
            await api.experimental.attention.browserReply({ id: event.id, reply })
          }
        })().catch(() => {})
      })

    // A player that can open none isn't asked, though it reads a clipboard.
    yield* player("older", undefined, () => true)
    expect(yield* open()).toEqual({ type: "unknown", computers: [], players: 0 })
    expect(asked).toEqual([])

    const sits = { at: "desk" }
    yield* player("desk", "desk", () => sits.at !== "laptop")
    yield* player("laptop", "laptop", () => sits.at !== "desk", false)
    expect(yield* open()).toEqual({ type: "opened", computer: "desk" })
    expect(asked.toSorted()).toEqual(["desk browser " + url, "desk browser where", "laptop browser where"])

    sits.at = "laptop"
    expect(yield* open()).toEqual({ type: "failed", computer: "laptop" })
    asked.length = 0
    sits.at = "both"
    expect(yield* open(2)).toMatchObject({ type: "unknown", players: 2 })
    sits.at = "desk"
    // A key in a terminal neither accounts for.
    expect(yield* open(2)).toEqual({ type: "unknown", computers: ["desk"], players: 2, unseen: true })
    expect(asked.filter((line) => line.endsWith(url))).toEqual([])
  }),
)

it.live("only an http or https address is taken", () =>
  Effect.gen(function* () {
    const server = yield* start
    for (const url of ["file:///etc/hosts", "javascript:alert(1)", "--version"]) {
      const response = yield* Effect.promise(() =>
        fetch(new URL("/api/experimental/attention/browser", HttpServer.formatAddress(server.address)), {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ url, terminals: 1 }),
        }),
      )
      expect(response.status).toBe(400)
    }
  }),
)

// The page of the one sound per reply (task fjc9tkekv053): in the app, the PC shows a reply and makes no sound for it.
it.live("while the app is in front of the person, no TUI and no player plays a sound", () =>
  Effect.gen(function* () {
    const server = yield* start
    const api = OpenCode.make({ baseUrl: HttpServer.formatAddress(server.address), headers: { authorization } })
    let events = 0
    const report = () =>
      Effect.promise(() =>
        api.experimental.attention.occurrence({ ...occurrence, key: `ses_attention/evt_front_${++events}` }),
      )
    const stop = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => stop.abort()))
    const feed = api.event.subscribe()[Symbol.asyncIterator]()
    const connected = (yield* Effect.promise(() => feed.next())).value
    const stream = connected?.type === "server.connected" ? connected.data.stream : undefined
    if (!stream) throw new Error("no stream ID")
    const front = (front: boolean) =>
      Effect.promise(() => api.experimental.attention.front({ stream, at: "phone", front }))

    yield* front(true)
    expect(yield* report()).toEqual({ sound: true, desktop: false })
    const player = api.experimental.attention.follow({ desktop: true }, { signal: stop.signal })[Symbol.asyncIterator]()
    const following = (yield* Effect.promise(() => player.next())).value
    // The player learns where the person is, to tell the other services it knows of.
    const next = Effect.promise(async () => (await player.next()).value)
    expect(yield* next).toMatchObject({ type: "front", at: "phone", ago: expect.any(Number) })
    expect(yield* report()).toEqual({ sound: true, desktop: true })
    const told = (yield* Effect.promise(() => player.next())).value
    expect(told).toMatchObject({ type: "occurrence", occurrence: { message: "Session done", notify: true } })
    expect(told?.type === "occurrence" && told.occurrence.sound).toBeUndefined()

    // Only for the kinds the app says it sounds for, when it says so (workspace task b0y9pzga7bvz).
    yield* Effect.promise(() => api.experimental.attention.front({ stream, at: "phone", front: true, kinds: ["look"] }))
    expect(yield* next).toMatchObject({ type: "front", at: "phone", kinds: ["look"] })
    yield* report()
    expect(yield* next).toMatchObject({ occurrence: { kind: "done", sound: { name: "done" } } })
    yield* Effect.promise(() =>
      api.experimental.attention.front({ stream, at: "phone", front: true, kinds: ["done", "look"] }),
    )
    expect(yield* next).toMatchObject({ type: "front", kinds: ["done", "look"] })
    expect(yield* report()).toEqual({ sound: true, desktop: true })
    const silent = yield* next
    expect(silent?.type === "occurrence" && silent.occurrence.sound).toBeUndefined()

    yield* front(false)
    expect(yield* next).toEqual({ type: "front" })
    yield* report()
    expect((yield* Effect.promise(() => player.next())).value).toMatchObject({
      occurrence: { sound: { name: "done" } },
    })

    // By another service's word, which the player passes on: this one has no phone to tell, so the PC still sounds.
    const passed = following?.type === "following" ? following.stream : undefined
    if (!passed) throw new Error("no stream ID")
    yield* Effect.promise(() =>
      api.experimental.attention.front({ stream: passed, at: "phone", front: true, ago: 100 }),
    )
    yield* report()
    expect(yield* next).toMatchObject({ occurrence: { sound: { name: "done" } } })

    // The app is gone: its word goes with its stream.
    yield* front(true)
    stop.abort()
    yield* Effect.promise(async () => feed.return?.())
    yield* report().pipe(
      Effect.repeat({ until: (players) => !players.sound, schedule: Schedule.spaced("50 millis"), times: 100 }),
    )
    expect(yield* report()).toEqual({ sound: false, desktop: false })
  }),
)

// Each service on the person's computer tells of the same thing on CLIProxyPacer (workspace task vm0q8yr6b1y8).
it.live("the players get CLIProxyPacer's under the key every service gives it, claimed by a TUI or not", () =>
  Effect.gen(function* () {
    const unclaimed: Parameters<PacerAttention.Interface["unclaimed"]>[0][] = []
    const attention = yield* makeAttention.pipe(
      Effect.provideService(PacerAttention.Service, {
        read: () => Effect.void,
        claim: () => Effect.succeed(true),
        keyOf: (batch) => Effect.succeed(batch === "7-1" ? "pacer/everywhere" : undefined),
        unclaimed: (deliver) => Effect.sync(() => void unclaimed.push(deliver)),
      }),
      Effect.provideService(PhoneAttention.Service, {
        at: () => Effect.succeed(undefined),
        own: Effect.succeed(undefined),
        onOwn: () => Effect.succeed(() => {}),
        openPlayer: () => Effect.void,
        closePlayer: () => Effect.void,
        sounded: () => Effect.void,
      } as unknown as PhoneAttention.Interface),
    )
    const response = yield* attention
      .follow(false, {})
      .pipe(Effect.provide(ServerInfo.layer(() => [], "/tmp", { version: "test-version" })))
    const reader = HttpServerResponse.toWeb(response).body!.getReader()
    const next = Effect.promise(async () => {
      while (true) {
        const text = new TextDecoder().decode((await reader.read()).value)
        // Between them the heartbeat.
        const line = text.split("\n").find((line) => line.startsWith("data: "))
        if (line) return JSON.parse(line.slice("data: ".length)) as Attention.FollowEvent
      }
    })
    expect(yield* next).toMatchObject({ type: "following" })
    yield* attention.occurrence({ ...occurrence, kind: "default", sessionID: undefined, key: "pacer/7-1" })
    expect(yield* next).toMatchObject({ occurrence: { kind: "default", key: "pacer/everywhere" } })
    yield* unclaimed[0]({
      batch: "7-2",
      key: "pacer/another",
      title: "CLIProxyPacer",
      message: "No account",
      link: "",
      page: "providers",
      items: [],
    })
    expect(yield* next).toMatchObject({ occurrence: { kind: "default", key: "pacer/another" } })
    yield* Effect.promise(() => reader.cancel())
  }),
)

// Watching chats for phone notifications never counts as a desktop player, and rejects malformed payloads.
it.live("attention.watch accepts TUI stream and phone client lists without counting as a player", () =>
  Effect.gen(function* () {
    const server = yield* start
    const baseUrl = HttpServer.formatAddress(server.address)
    const api = OpenCode.make({ baseUrl, headers: { authorization } })

    yield* Effect.promise(() => api.experimental.attention.watch({ stream: "stream-1", sessionIDs: ["ses_attention"] }))
    yield* Effect.promise(() => api.experimental.attention.watch({ client: "phone-1", sessionIDs: ["ses_attention"] }))
    yield* Effect.promise(() => api.experimental.attention.watch({ client: "phone-1", sessionIDs: [] }))

    // Desktop player state is completely unaffected by phone watches.
    expect(
      yield* Effect.promise(() =>
        api.experimental.attention.occurrence({ ...occurrence, key: "ses_attention/evt_watch_check" }),
      ),
    ).toEqual({ sound: false, desktop: false })

    for (const bad of [{ sessionIDs: ["ses_attention"] }, { stream: "s", client: "c", sessionIDs: [] }]) {
      const invalid = yield* Effect.promise(() =>
        fetch(new URL("/api/experimental/attention/watch", baseUrl), {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(bad),
        }),
      )
      expect(invalid.status).toBe(400)
    }
  }),
)
