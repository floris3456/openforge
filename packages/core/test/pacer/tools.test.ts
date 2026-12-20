import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer, Logger, SubscriptionRef } from "effect"
import { TestClock } from "effect/testing"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionID } from "@opencode/schema/session-id"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { PacerTools } from "@opencode/core/pacer/tools"
import { SessionEvent } from "@opencode/core/session/event"
import { testEffect } from "../lib/effect"
import {
  catalogOf,
  endpointOf,
  fakeCpp,
  listOf,
  only,
  ownerClaude,
  ownerList,
  settle,
  startTools,
  until,
} from "./fake-tools"

const it = testEffect(Layer.empty)

const chat = SessionID.make("ses_web_tools_chat")
const child = SessionID.make("ses_web_tools_child")
const other = SessionID.make("ses_web_tools_other")
const step = (sessionID: SessionID, model = "claude-haiku-5-5", parentID?: SessionID): PacerTools.ListInput => ({
  sessionID,
  ...(parentID ? { parentID } : {}),
  model,
  agent: "build",
  codemode: true,
  step: true,
  continues: false,
})
/** A step of a chat with earlier steps, as after a restart. */
const resumed = (sessionID: SessionID): PacerTools.ListInput => ({ ...step(sessionID), continues: true })
const busy = () => Response.json({ error: { type: "busy", message: "every store turn busy" } }, { status: 503 })
/** Runs `body` with every warning logged meanwhile in hand, as `[message, annotations]`. */
const logged = <A, E, R>(body: (warnings: ReadonlyArray<ReadonlyArray<unknown>>) => Effect.Effect<A, E, R>) => {
  const warnings: Array<ReadonlyArray<unknown>> = []
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message as ReadonlyArray<unknown>)
  })
  return body(warnings).pipe(Effect.provide(Logger.layer([logger])))
}
const compaction = (sessionID: SessionID, model = "claude-haiku-5-5"): PacerTools.ListInput => ({
  ...step(sessionID, model),
  step: false,
})
const ended = (sessionID: SessionID) =>
  [
    SessionEvent.Compaction.Ended,
    {
      sessionID,
      reason: "auto" as const,
      model: { id: Model.ID.make("claude-haiku-5-5"), providerID: Provider.ID.make("cliproxypacer") },
      text: "summary",
    },
  ] as const
/** The definitions as the claude shape writes them, to compare with CPP's bytes. */
const claude = (list: PacerTools.List | undefined) =>
  JSON.stringify(
    list?.definitions.map((item) => ({
      name: item.name,
      description: item.description,
      input_schema: item.inputSchema,
    })),
  )

describe("PacerTools.list", () => {
  it.effect("reads the chat's list at its first request, with the chat's headers and model, and then holds it", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))

      const first = yield* tools.list(step(child, "claude-haiku-5-5", chat))
      expect(cpp.lists()).toHaveLength(1)
      const read = cpp.lists()[0]!
      expect(read.method).toBe("GET")
      expect(read.query.get("model")).toBe("claude-haiku-5-5")
      // The memory tools too, while the chat has memory (workspace reference `docs/reference/cpp-tools-api.md`).
      expect(read.query.get("include")).toBe("memory")
      expect(read.headers.get("authorization")).toBe("Bearer client-key-test")
      expect(read.headers.get("x-pacer-session")).toBe(PacerSessionID.make(child))
      expect(read.headers.get("x-pacer-parent-session")).toBe(PacerSessionID.make(chat))
      expect(read.headers.get("x-pacer-kind")).toBeNull()
      expect(first?.version).toBe(ownerList.version)
      expect(first?.definitions.map((item) => item.name)).toEqual([
        "web_search",
        "web_extract",
        "web_crawl",
        "web_research",
      ])
      // Name, description and schema as CPP wrote them, byte for byte.
      expect(claude(first)).toBe(ownerClaude)
      // Each tool's meta beside it, which the endpoint's known tools now hold.
      expect(Object.fromEntries(first!.meta)).toEqual(ownerList.meta)
      expect(Object.fromEntries(yield* tools.known())).toEqual(ownerList.meta)

      // The same objects on every request until the list is read again.
      const again = yield* tools.list(step(child, "claude-haiku-5-5", chat))
      expect(again).toBe(first!)
      expect(cpp.lists()).toHaveLength(1)
    }),
  )

  it.effect("tells CPP whether the chat runs Code Mode, and keeps its instructions for agents", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const instructions = { text: "CLIProxyPacer holds the person's memory and tasks.", version: "7" }
      cpp.answers.list = () => Response.json({ ...ownerList, instructions })
      const { tools } = yield* startTools(endpointOf(cpp.origin))

      const first = yield* tools.list(step(chat))
      expect(cpp.lists()[0]!.query.get("codemode")).toBe("1")
      expect(first?.instructions).toEqual(instructions)

      // A chat whose `execute` permission is denied runs no Code Mode, and a list that carries no instructions has none.
      cpp.answers.list = () => Response.json(listOf("7e57000000000009", ownerList.tools.claude))
      const direct = yield* tools.list({ ...step(other, "gpt-6-luna"), codemode: false })
      expect(cpp.lists()[1]!.query.get("codemode")).toBeNull()
      expect(direct?.instructions).toBeUndefined()
    }),
  )

  it.effect("answers what a chat holds without asking CPP, and nothing for a chat that holds none", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      expect(tools.held(chat)).toBeUndefined()
      const read = yield* tools.list(step(chat))
      expect(tools.held(chat)).toBe(read!)
      // Reading for another chat asks once and leaves this one's held list alone.
      yield* tools.list(step(other))
      expect(tools.held(other)).not.toBeUndefined()
      expect(tools.held(chat)).toBe(read!)
      expect(cpp.lists()).toHaveLength(2)
    }),
  )

  it.effect("reads it again when the step's model changes, not for a compaction or generation on another model", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      const first = yield* tools.list(step(chat, "claude-haiku-5-5"))

      // A compaction on a cheaper model carries the steps' list, so its prompt starts as theirs.
      expect(yield* tools.list(compaction(chat, "gpt-6-luna"))).toBe(first!)
      expect(cpp.lists()).toHaveLength(1)

      yield* tools.list(step(chat, "gpt-6-luna"))
      expect(cpp.lists().map((item) => item.query.get("model"))).toEqual(["claude-haiku-5-5", "gpt-6-luna"])
      yield* tools.list(step(chat, "gpt-6-luna"))
      expect(cpp.lists()).toHaveLength(2)
    }),
  )

  it.effect("reads it again with the new agent's name when the step's agent changes, not for a compaction", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      const first = yield* tools.list(step(chat))
      expect(tools.held(chat, "build")).toBe(first!)

      // A compaction run as another agent carries the steps' list.
      expect(yield* tools.list({ ...compaction(chat), agent: "compaction" })).toBe(first!)
      expect(cpp.lists()).toHaveLength(1)
      // What the chat holds was read for build: none for explore until its own read.
      expect(tools.held(chat, "explore")).toBeUndefined()
      expect(tools.held(chat)).toBe(first!)

      yield* tools.list({ ...step(chat), agent: "explore" })
      yield* tools.list({ ...step(chat), agent: "explore" })
      expect(cpp.lists().map((read) => read.headers.get("x-pacer-agent"))).toEqual(["build", "explore"])
      expect(tools.held(chat, "explore")).not.toBeUndefined()
      // Who asks is named only by the agent: the chat is X-Pacer-Session's.
      expect(cpp.lists()[1]!.headers.get("x-pacer-chat")).toBeNull()
    }),
  )

  it.effect("reads it again with the new project's headers when the chat enters or leaves a folder of another", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, forgotten } = yield* startTools(endpointOf(cpp.origin))
      const home = { "X-Pacer-Project": "home-project", "X-Pacer-Project-Vcs": "git" }
      const inside = { "X-Pacer-Project": "inside-project", "X-Pacer-Project-Vcs": "git" }
      const first = yield* tools.list({ ...step(chat), project: home })
      expect(tools.held(chat, "build", home)).toBe(first!)
      // What the chat holds was read for its home's project: none for the folder's until its own read.
      expect(tools.held(chat, "build", inside)).toBeUndefined()

      // A compaction carries the steps' list, whatever project it names.
      yield* tools.list({ ...compaction(chat), project: inside })
      expect(cpp.lists()).toHaveLength(1)
      yield* tools.list({ ...step(chat), project: inside })
      yield* tools.list({ ...step(chat), project: inside })
      // CPP names the chat's project by its model requests: the colour is read again once one answered there.
      expect(forgotten).toEqual([])
      tools.seen(chat, undefined)
      yield* settle
      expect(forgotten).toEqual([chat])
      tools.seen(chat, undefined)
      yield* settle
      expect(forgotten).toEqual([chat])
      yield* tools.list({ ...step(chat), project: home })
      tools.seen(chat, undefined)
      yield* settle
      expect(cpp.lists().map((read) => read.headers.get("x-pacer-project"))).toEqual([
        "home-project",
        "inside-project",
        "home-project",
      ])
      expect(forgotten).toEqual([chat, chat])
    }),
  )

  it.effect("tells CPP the pins the agent sets itself on the list read, and nothing without them", () =>
    logged((warnings) =>
      Effect.gen(function* () {
        const cpp = yield* fakeCpp
        const { tools } = yield* startTools(endpointOf(cpp.origin))
        const pins = {
          web_search: { pinned: true, from: ".opencode/agent/build.md" },
          recall: { pinned: false, from: "opencode.json" },
        }
        const pinned = yield* tools.list({ ...step(chat), pins })
        yield* tools.list(step(other))
        yield* tools.list({ ...step(child), pins: {} })
        const told = cpp.lists().map((read) => read.headers.get("x-pacer-pins"))
        expect(JSON.parse(decodeURIComponent(told[0]!))).toEqual(pins)
        expect(told.slice(1)).toEqual([null, null])
        // CPP only records them: the chat gets the same list.
        expect(pinned?.version).toBe(ownerList.version)
        expect(claude(pinned)).toBe(ownerClaude)
        expect(warnings).toEqual([])
      }),
    ),
  )

  it.effect("cuts the pins to CPP's limits on a read that still gets the list, and logs that once", () =>
    logged((warnings) =>
      Effect.gen(function* () {
        const cpp = yield* fakeCpp
        const { tools } = yield* startTools(endpointOf(cpp.origin))
        const pins = Object.fromEntries(
          Array.from({ length: 40 }, (_, index) => [`pin_${String(index).padStart(2, "0")}`, { pinned: true }]),
        )
        const first = yield* tools.list({ ...step(chat), pins })
        yield* tools.list({ ...step(other), pins })
        const told = cpp.lists().map((read) => read.headers.get("x-pacer-pins"))
        expect(told.map((sent) => sent && Object.keys(JSON.parse(decodeURIComponent(sent))))).toEqual([
          Object.keys(pins).slice(0, 32),
          Object.keys(pins).slice(0, 32),
        ])
        expect(claude(first)).toBe(ownerClaude)
        expect(warnings).toEqual([
          [
            "cut the Code Mode pins told to CLIProxyPacer to its limits",
            { agent: "build", set: 40, limits: "32 tools, 4096 bytes, 300 characters of a file" },
          ],
        ])
      }),
    ),
  )

  it.effect("reads it for a compaction or generation only when the chat holds none", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      expect((yield* tools.list(compaction(chat)))?.version).toBe(ownerList.version)
      expect(cpp.lists()).toHaveLength(1)
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(1)
    }),
  )

  it.effect("reads it again at the chat's cold point, once, also when another comes during that read", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, bus } = yield* startTools(endpointOf(cpp.origin))
      yield* tools.list(step(chat))

      // A compaction's end alone reads nothing: the step at the chat's cold point, which `SessionContext` tells, does.
      yield* bus.publish(...ended(chat))
      yield* settle
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(1)
      tools.cold(chat)
      // A compaction's own request still carries the list it summarizes with.
      yield* tools.list(compaction(chat))
      expect(cpp.lists()).toHaveLength(1)
      // The step's read before its instructions reads it; its request's own finds it read.
      yield* tools.list(step(chat))
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(2)

      // A cold point that comes while the list is read: the answer may be CPP's copy from before it.
      tools.cold(chat)
      cpp.hold()
      const reading = yield* tools.list(step(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the third read", () => cpp.lists().length === 3)
      tools.cold(chat)
      cpp.gate.release()
      expect((yield* Fiber.join(reading))?.version).toBe(ownerList.version)
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(4)
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(4)
    }),
  )

  it.effect("reads it again when a model answer's X-Pacer-Tools names another version, not the same or none", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      yield* tools.list(step(chat))

      tools.seen(chat, ownerList.version)
      tools.seen(chat, undefined)
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(1)

      tools.seen(chat, "0123456789abcdef")
      yield* tools.list(compaction(chat))
      expect(cpp.lists()).toHaveLength(1)
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(2)
      // A chat it holds nothing for reads at its first request anyway.
      tools.seen(other, "0123456789abcdef")
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(2)
    }),
  )

  it.effect("shares one read among the chat's requests that need it at once", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.hold()
      const first = yield* tools.list(step(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      const second = yield* tools.list(compaction(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the read", () => cpp.lists().length === 1)
      yield* settle
      expect(cpp.lists()).toHaveLength(1)
      cpp.gate.release()
      const lists = [yield* Fiber.join(first), yield* Fiber.join(second)]
      expect(lists[0]?.version).toBe(ownerList.version)
      expect(lists[1]).toBe(lists[0]!)
    }),
  )

  it.effect("waits at most 5 s for a read, then goes without the list and reads no held list again for 30 s", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      const held = yield* tools.list(step(other))
      tools.seen(other, "0123456789abcdef")
      cpp.hold()
      const reading = yield* tools.list(step(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the read", () => cpp.lists().length === 2)
      yield* TestClock.adjust("4999 millis")
      yield* settle
      expect(reading.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      expect(yield* Fiber.join(reading)).toBeUndefined()
      cpp.gate.release()

      // A held list is not read again during the pause.
      expect(yield* tools.list(step(other))).toBe(held!)
      yield* TestClock.adjust("29999 millis")
      expect(yield* tools.list(step(other))).toBe(held!)
      expect(cpp.lists()).toHaveLength(2)
      yield* TestClock.adjust("1 millis")
      yield* tools.list(step(other))
      expect(cpp.lists()).toHaveLength(3)
    }),
  )

  it.effect("reads the list of a chat that holds none during the pause, as every chat's right after a restart", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin), undefined)
      cpp.answers.list = () =>
        Response.json({ error: { type: "busy", message: "every store turn busy" } }, { status: 503 })
      expect(yield* tools.list(step(chat))).toBeUndefined()

      cpp.answers.list = () => Response.json(ownerList)
      expect((yield* tools.list(step(other)))?.version).toBe(ownerList.version)
      // The chat whose read failed holds none either: its next request reads again.
      expect((yield* tools.list(step(chat)))?.version).toBe(ownerList.version)
      expect(cpp.lists().map((read) => read.headers.get("x-pacer-session"))).toEqual([
        PacerSessionID.make(chat),
        PacerSessionID.make(other),
        PacerSessionID.make(chat),
      ])
    }),
  )

  it.effect("a chat with steps and no list reads again at +3 s, then every 5 s, and goes without at 60 s", () =>
    logged((warnings) =>
      Effect.gen(function* () {
        const cpp = yield* fakeCpp
        const { tools } = yield* startTools(endpointOf(cpp.origin))
        cpp.answers.list = busy
        const waiting = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
        yield* until("the first read", () => cpp.lists().length === 1)
        // Each read starts 3 s, then 5 s, after the last one ended; the last starts at 58 s, as one at 63 s would not.
        let at = 0
        for (const [index, gap] of [3, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5].entries()) {
          yield* settle
          yield* TestClock.adjust(`${gap * 1000 - 1} millis`)
          yield* settle
          expect(cpp.lists()).toHaveLength(index + 1)
          yield* TestClock.adjust("1 millis")
          at += gap
          yield* until(`the read at ${at} s`, () => cpp.lists().length === index + 2)
        }
        expect(at).toBe(58)
        expect(yield* Fiber.join(waiting)).toBeUndefined()
        expect(warnings).toEqual([
          [
            "went on without CLIProxyPacer's tools: no answer to their list",
            {
              sessionID: chat,
              waited: "58s",
              reason: "CLIProxyPacer is unreachable: every store turn busy",
            },
          ],
        ])
        yield* TestClock.adjust("1 minute")
        yield* settle
        expect(cpp.lists()).toHaveLength(13)
      }),
    ),
  )

  it.effect("a chat with steps and no list sends the list its third read gets, without a warning", () =>
    logged((warnings) =>
      Effect.gen(function* () {
        const cpp = yield* fakeCpp
        const { tools } = yield* startTools(endpointOf(cpp.origin))
        cpp.answers.list = () => (cpp.lists().length < 3 ? busy() : Response.json(ownerList))
        const waiting = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
        yield* until("the first read", () => cpp.lists().length === 1)
        yield* settle
        yield* TestClock.adjust("3 seconds")
        yield* until("the second read", () => cpp.lists().length === 2)
        yield* settle
        yield* TestClock.adjust("5 seconds")
        expect((yield* Fiber.join(waiting))?.version).toBe(ownerList.version)
        expect(cpp.lists()).toHaveLength(3)
        expect(warnings).toEqual([])
        // Requests of the same chat meanwhile share its reads, and later ones get the list it holds.
        expect((yield* tools.list(resumed(chat)))?.version).toBe(ownerList.version)
        expect(cpp.lists()).toHaveLength(3)
      }),
    ),
  )

  it.effect("a chat whose wait went without takes that outcome for 30 s, then reads once at a time", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.answers.list = busy
      const waiting = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the first read", () => cpp.lists().length === 1)
      while (waiting.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 second")
        yield* settle
      }
      expect(yield* Fiber.join(waiting)).toBeUndefined()
      const reads = cpp.lists().length
      // The step's request after its instructions' read, and its retries meanwhile: no read, no wait.
      const reused = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* settle
      expect(reused.pollUnsafe()).toBeDefined()
      expect(yield* Fiber.join(reused)).toBeUndefined()
      expect(cpp.lists()).toHaveLength(reads)
      // Then one read at a time, which does not wait when it gets no answer.
      yield* TestClock.adjust("30 seconds")
      const once = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the read after 30 s", () => cpp.lists().length === reads + 1)
      yield* settle
      expect(once.pollUnsafe()).toBeDefined()
      expect(yield* Fiber.join(once)).toBeUndefined()
      cpp.answers.list = () => Response.json(ownerList)
      expect((yield* tools.list(resumed(chat)))?.version).toBe(ownerList.version)
      expect(cpp.lists()).toHaveLength(reads + 2)
    }),
  )

  it.effect("a chat without steps reads once and goes without", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.answers.list = busy
      expect(yield* tools.list(step(chat))).toBeUndefined()
      yield* TestClock.adjust("1 minute")
      yield* settle
      expect(cpp.lists()).toHaveLength(1)
    }),
  )

  it.effect("takes a 429 and a timeout for no answer, and waits on", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.answers.list = () => Response.json({ error: { type: "rate_limited", message: "slow down" } }, { status: 429 })
      const waiting = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the first read", () => cpp.lists().length === 1)
      cpp.hold()
      yield* settle
      yield* TestClock.adjust("3 seconds")
      yield* until("the second read", () => cpp.lists().length === 2)
      // It times out at 8 s; the next read starts 5 s after that.
      yield* TestClock.adjust("5 seconds")
      yield* settle
      cpp.answers.list = () => Response.json(ownerList)
      cpp.gate.release()
      yield* TestClock.adjust("4999 millis")
      yield* settle
      expect(cpp.lists()).toHaveLength(2)
      yield* TestClock.adjust("1 millis")
      expect((yield* Fiber.join(waiting))?.version).toBe(ownerList.version)
      expect(cpp.lists()).toHaveLength(3)
    }),
  )

  it.effect("ends the wait at once on a 404 that is not CPP's, or a refused key", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, endpoints, catalogs } = yield* startTools(endpointOf(cpp.origin))
      // No catalog read yet: a 404 that is not CPP's own is this endpoint's answer, not a failed read.
      yield* SubscriptionRef.set(catalogs, undefined)
      yield* settle
      cpp.answers.list = () => Response.json({ error: { type: "unauthorized", message: "no" } }, { status: 401 })
      expect(yield* tools.list(resumed(chat))).toBeUndefined()
      expect(cpp.lists()).toHaveLength(1)

      cpp.answers.list = () => new Response("404 page not found", { status: 404 })
      expect(yield* tools.list(resumed(other))).toBeUndefined()
      expect(cpp.lists()).toHaveLength(2)
      yield* TestClock.adjust("1 minute")
      yield* settle
      expect(cpp.lists()).toHaveLength(2)

      // CPP's own 404 is about this chat: it ends its wait too, and leaves the others theirs.
      yield* SubscriptionRef.set(endpoints, endpointOf(cpp.origin, "client-key-other"))
      yield* settle
      cpp.answers.list = () => Response.json({ error: { type: "not_found", message: "not found" } }, { status: 404 })
      expect(yield* tools.list(resumed(chat))).toBeUndefined()
      cpp.answers.list = () => Response.json(ownerList)
      expect((yield* tools.list(resumed(other)))?.version).toBe(ownerList.version)
      expect(cpp.lists()).toHaveLength(4)
    }),
  )

  it.effect("ends the wait when the chat is interrupted, or at once when the endpoint changes", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, endpoints } = yield* startTools(endpointOf(cpp.origin))
      cpp.answers.list = busy
      const interrupted = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the first read", () => cpp.lists().length === 1)
      yield* settle
      yield* Fiber.interrupt(interrupted)
      yield* TestClock.adjust("1 minute")
      yield* settle
      expect(cpp.lists()).toHaveLength(1)

      const waiting = yield* tools.list(resumed(other)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the other chat's read", () => cpp.lists().length === 2)
      yield* settle
      yield* SubscriptionRef.set(endpoints, endpointOf(cpp.origin, "client-key-other"))
      expect(yield* Fiber.join(waiting)).toBeUndefined()
      yield* TestClock.adjust("1 minute")
      yield* settle
      expect(cpp.lists()).toHaveLength(2)
    }),
  )

  it.effect("waits for one chat without holding up another's read", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.answers.list = (request) =>
        request.headers.get("x-pacer-session") === PacerSessionID.make(chat) ? busy() : Response.json(ownerList)
      const waiting = yield* tools.list(resumed(chat)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the first read", () => cpp.lists().length === 1)
      expect((yield* tools.list(resumed(other)))?.version).toBe(ownerList.version)
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(waiting)
    }),
  )

  it.effect("keeps a held list through a failed read", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      const held = yield* tools.list(step(chat))
      cpp.answers.list = () =>
        Response.json({ error: { type: "busy", message: "every store turn busy" } }, { status: 503 })
      tools.seen(chat, "0123456789abcdef")
      expect(yield* tools.list(step(chat))).toBe(held!)
      expect(cpp.lists()).toHaveLength(2)
      // And through the pause; a read that does not decode is a failure too.
      expect(yield* tools.list(step(chat))).toBe(held!)
      expect(cpp.lists()).toHaveLength(2)
      cpp.answers.list = () => Response.json({ version: 7 })
      yield* TestClock.adjust("30 seconds")
      expect(yield* tools.list(step(chat))).toBe(held!)
      expect(cpp.lists()).toHaveLength(3)
    }),
  )

  it.effect("holds the last 1000 chats, and reads a chat pushed out again at its next request", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.answers.list = () => Response.json(listOf("00000000000000aa", only("web_search")))
      const id = (index: number) => SessionID.make(`ses_web_tools_lru_${index}`)
      for (let index = 0; index <= PacerTools.CHATS; index++) yield* tools.list(step(id(index)))
      expect(cpp.lists()).toHaveLength(PacerTools.CHATS + 1)

      // The first chat was pushed out by the 1001st; a chat used again moves to the end.
      yield* tools.list(step(id(1)))
      expect(cpp.lists()).toHaveLength(PacerTools.CHATS + 1)
      yield* tools.list(step(id(0)))
      expect(cpp.lists()).toHaveLength(PacerTools.CHATS + 2)
      // That pushed out the least recently used one, id(2), not id(1).
      yield* tools.list(step(id(1)))
      expect(cpp.lists()).toHaveLength(PacerTools.CHATS + 2)
      yield* tools.list(step(id(2)))
      expect(cpp.lists()).toHaveLength(PacerTools.CHATS + 3)
    }),
  )

  it.effect("makes one list per version, shared by its chats, and forgets a version no chat holds", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      const a = yield* tools.list(step(chat))
      const b = yield* tools.list(step(other))
      expect(cpp.lists()).toHaveLength(2)
      expect(b).toBe(a!)

      cpp.answers.list = () => Response.json(listOf("00000000000000bb", only("web_search")))
      tools.seen(chat, "00000000000000bb")
      tools.seen(other, "00000000000000bb")
      const next = yield* tools.list(step(chat))
      expect(yield* tools.list(step(other))).toBe(next!)
      expect(next?.definitions.map((item) => item.name)).toEqual(["web_search"])

      // No chat holds the first version now: reading it again makes it anew.
      cpp.answers.list = () => Response.json(ownerList)
      tools.seen(chat, ownerList.version)
      const back = yield* tools.list(step(chat))
      expect(back).not.toBe(a!)
      expect(claude(back)).toBe(claude(a))
    }),
  )

  it.effect("starts over when the endpoint changes, and drops a read of the old one", () =>
    Effect.gen(function* () {
      const first = yield* fakeCpp
      const second = yield* fakeCpp
      const { tools, endpoints } = yield* startTools(endpointOf(first.origin))
      yield* tools.list(step(chat))
      expect(first.lists()).toHaveLength(1)

      yield* SubscriptionRef.set(endpoints, endpointOf(second.origin))
      yield* settle
      yield* tools.list(step(chat))
      expect(second.lists()).toHaveLength(1)

      second.hold()
      const reading = yield* tools.list(step(other)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the read", () => second.lists().length === 2)
      // The same server with another key is another client: what the old one read is not its.
      yield* SubscriptionRef.set(endpoints, endpointOf(second.origin, "client-key-other"))
      yield* settle
      second.gate.release()
      expect(yield* Fiber.join(reading)).toBeUndefined()
      yield* tools.list(step(other))
      yield* tools.list(step(chat))
      expect(second.lists().map((item) => item.headers.get("authorization"))).toEqual([
        "Bearer client-key-test",
        "Bearer client-key-test",
        "Bearer client-key-other",
        "Bearer client-key-other",
      ])
    }),
  )

  it.effect("keeps each chat's list when the endpoint moves to another address of the pair", () =>
    Effect.gen(function* () {
      const first = yield* fakeCpp
      const second = yield* fakeCpp
      const home = endpointOf(first.origin)
      const { tools, endpoints } = yield* startTools(home)
      const held = yield* tools.list(step(chat))
      expect(first.lists()).toHaveLength(1)

      const moved = endpointOf(second.origin)
      yield* SubscriptionRef.set(endpoints, { ...moved, home: home.root })
      yield* settle
      // The chat's list is the same object; nothing is read again for it, and a new chat reads at the new address.
      expect(yield* tools.list(resumed(chat))).toBe(held)
      yield* tools.list(step(other))
      expect(first.lists()).toHaveLength(1)
      expect(second.lists()).toHaveLength(1)
    }),
  )

  it.effect("reads nothing without an endpoint, or while the catalog says the server has no web tools", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, catalogs, endpoints } = yield* startTools(endpointOf(cpp.origin), catalogOf(false))
      expect(yield* tools.list(step(chat))).toBeUndefined()
      yield* SubscriptionRef.set(catalogs, catalogOf("no pacer"))
      expect(yield* tools.list(step(chat))).toBeUndefined()
      expect(cpp.lists()).toHaveLength(0)

      // A catalog not read yet, as right after a restart, reads anyway.
      yield* SubscriptionRef.set(catalogs, undefined)
      expect((yield* tools.list(step(chat)))?.version).toBe(ownerList.version)
      yield* SubscriptionRef.set(catalogs, catalogOf(true))
      yield* SubscriptionRef.set(endpoints, undefined)
      yield* settle
      expect(yield* tools.list(step(other))).toBeUndefined()
      expect(cpp.lists()).toHaveLength(1)
    }),
  )

  it.effect("takes a 404 for no web tools at this endpoint, until the catalog changes", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, catalogs } = yield* startTools(endpointOf(cpp.origin))
      // No catalog read yet: a 404 is this endpoint's answer, not a failed read.
      yield* SubscriptionRef.set(catalogs, undefined)
      yield* settle
      cpp.answers.list = () => new Response("404 page not found", { status: 404 })
      expect(yield* tools.list(step(chat))).toBeUndefined()
      expect(yield* tools.list(step(other))).toBeUndefined()
      expect(cpp.lists()).toHaveLength(1)

      cpp.answers.list = () => Response.json(ownerList)
      yield* SubscriptionRef.set(catalogs, catalogOf(true))
      yield* settle
      expect((yield* tools.list(step(other)))?.version).toBe(ownerList.version)
      expect(cpp.lists()).toHaveLength(2)
    }),
  )

  it.effect("takes a 404 for a failed read, not for no tools, while the catalog says the server has them", () =>
    logged((warnings) =>
      Effect.gen(function* () {
        const cpp = yield* fakeCpp
        const { tools } = yield* startTools(endpointOf(cpp.origin))
        const held = yield* tools.list(step(chat))
        expect(held?.version).toBe(ownerList.version)

        // A proxy in front of CPP answers its list's path with a plain 404: that is no answer of this server's.
        cpp.answers.list = () => new Response("404 page not found", { status: 404 })
        tools.seen(chat, "0123456789abcdef")
        expect(yield* tools.list(step(chat))).toBe(held!)
        expect(warnings.map((item) => item[0])).toEqual(["could not read CLIProxyPacer's tools"])

        // The endpoint still has the tools: a chat holding none reads at its next request.
        cpp.answers.list = () => Response.json(ownerList)
        expect((yield* tools.list(step(other)))?.version).toBe(ownerList.version)
        expect(cpp.lists()).toHaveLength(3)
      }),
    ),
  )

  it.effect("warns once when a 404 without a catalog makes this endpoint absent", () =>
    logged((warnings) =>
      Effect.gen(function* () {
        const cpp = yield* fakeCpp
        const { tools, catalogs } = yield* startTools(endpointOf(cpp.origin))
        yield* SubscriptionRef.set(catalogs, undefined)
        yield* settle
        cpp.answers.list = () => new Response("404 page not found", { status: 404 })
        expect(yield* tools.list(step(chat))).toBeUndefined()
        expect(yield* tools.list(step(other))).toBeUndefined()
        expect(cpp.lists()).toHaveLength(1)
        expect(warnings).toEqual([
          ["took CLIProxyPacer for no tools: its list answered 404", { reason: "This proxy has no pacer: HTTP 404" }],
        ])
      }),
    ),
  )

  it.effect("forgets a deleted chat", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, bus } = yield* startTools(endpointOf(cpp.origin))
      yield* tools.list(step(chat))
      yield* bus.publish(SessionEvent.Deleted, { sessionID: chat })
      yield* settle
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(2)
    }),
  )
})

describe("PacerTools.call", () => {
  it.effect(
    "posts the model's arguments unchanged with the chat's headers, and answers CPP's text, data and error",
    () =>
      Effect.gen(function* () {
        const cpp = yield* fakeCpp
        const { tools } = yield* startTools(endpointOf(cpp.origin))
        const args = { query: "rust 1.95 «release» notes", max_results: 5, include_domains: ["blog.rust-lang.org"] }

        const answer = yield* tools.call({ sessionID: child, parentID: chat, name: "web_search", args })
        expect(answer).toEqual({
          text: "answered /pacer/v1/tools/web_search",
          data: { tool: "web_search", provider: "tavily", cost_nano_usd: 8_000_000 },
          metadata: { provider: "Tavily" },
        })
        const sent = cpp.calls()[0]!
        expect(sent.method).toBe("POST")
        expect(sent.body).toBe(JSON.stringify(args))
        expect(sent.headers.get("authorization")).toBe("Bearer client-key-test")
        expect(sent.headers.get("x-pacer-session")).toBe(PacerSessionID.make(child))
        expect(sent.headers.get("x-pacer-parent-session")).toBe(PacerSessionID.make(chat))

        // A failed call is still a 200.
        cpp.answers.call = () =>
          Response.json({
            text: "Web search failed: no search can serve this call now. Go on without it.",
            data: { tool: "web_search", rule: "search.default", attempts: [] },
            error: { code: "unavailable", message: "no search can serve this call now" },
          })
        expect(yield* tools.call({ sessionID: chat, name: "web_search", args })).toEqual({
          text: "Web search failed: no search can serve this call now. Go on without it.",
          data: { tool: "web_search", rule: "search.default", attempts: [] },
          error: { code: "unavailable", message: "no search can serve this call now" },
          metadata: {},
        })
        expect(cpp.calls()[1]?.headers.get("x-pacer-parent-session")).toBeNull()
      }),
  )

  it.effect("fails naming CPP's problems on a 400", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.answers.call = () =>
        Response.json(
          { error: { type: "invalid_request", message: "web_search has no colour; query is required" } },
          { status: 400 },
        )
      const error = yield* tools
        .call({ sessionID: chat, name: "web_search", args: { colour: "red" } })
        .pipe(Effect.flip)
      expect(error.reason).toBe("invalid")
      expect(error.message).toBe(
        "CLIProxyPacer refused the arguments of web_search: web_search has no colour; query is required",
      )
    }),
  )

  it.effect("fails on a 404, and the chat's list is read again at its next step", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      yield* tools.list(step(chat))
      cpp.answers.call = () =>
        Response.json({ error: { type: "not_found", message: "no tool web_crawl" } }, { status: 404 })
      const error = yield* tools
        .call({ sessionID: chat, name: "web_crawl", args: { url: "https://a.test" } })
        .pipe(Effect.flip)
      expect(error.reason).toBe("unknown")
      expect(error.message).toBe("CLIProxyPacer has no tool web_crawl")
      yield* tools.list(step(chat))
      expect(cpp.lists()).toHaveLength(2)
    }),
  )

  it.effect("fails saying CPP could not be reached when refused or unanswered for 2 minutes", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools, endpoints } = yield* startTools(endpointOf(cpp.origin))
      cpp.hold()
      const calling = yield* tools
        .call({ sessionID: chat, name: "web_research", args: { question: "q" } })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
      yield* until("the call", () => cpp.calls().length === 1)
      yield* TestClock.adjust("119999 millis")
      yield* settle
      expect(calling.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      const timedOut = yield* Fiber.join(calling)
      expect(timedOut.reason).toBe("unreachable")
      expect(timedOut.message).toBe("CLIProxyPacer could not be reached: no answer within 2m")
      cpp.gate.release()

      // Nothing listens on the port of a server that stopped.
      const closed = cpp.origin
      yield* Effect.promise(() => cpp.server.stop(true))
      yield* SubscriptionRef.set(endpoints, endpointOf(closed, "client-key-closed"))
      const refused = yield* tools
        .call({ sessionID: chat, name: "web_search", args: { query: "q" } })
        .pipe(Effect.flip, TestClock.withLive)
      expect(refused.reason).toBe("unreachable")
      expect(refused.message).toStartWith("CLIProxyPacer could not be reached: ")
    }),
  )

  it.effect("stops the call when the chat is interrupted", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const { tools } = yield* startTools(endpointOf(cpp.origin))
      cpp.hold()
      const calling = yield* tools
        .call({ sessionID: chat, name: "web_crawl", args: { url: "https://a.test" } })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* until("the call", () => cpp.calls().length === 1)
      yield* Fiber.interrupt(calling)
      yield* until("the request closed", () => cpp.gate.aborted === 1)
      cpp.gate.release()
    }),
  )
})
