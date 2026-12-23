import { afterAll, expect } from "bun:test"
import { LLMClient } from "@opencode/ai/effect"
import { OpenAICompatible } from "@opencode/ai/providers"
import { EventLoop, RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PacerSummaries } from "@opencode/core/pacer/summaries"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import {
  BlobRefTable,
  BlobTable,
  SessionMessageTable,
  SessionPartTable,
  SessionTable,
} from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionStored } from "@opencode/core/session/stored"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { DateTime, Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { testEffect } from "./lib/effect"

// A compaction of a long chat runs on the service's main thread: it loads and decodes the chat's history, builds the
// summary request, lowers and encodes it, and hands it to fetch. In TheorySnap's copy (task 6aghfbm2zdq2) that kept the
// main thread busy for 76-190 ms per compaction, in two or three stretches without a turn for the event loop, so a
// request to the service waited up to 51-91 ms, and a tree of 41 working chats compacts often. The fixture is a chat of
// that kind on a real client and a fake model server: exchanges each with a tool result of 6,000 characters, a picture
// stored as a blob in every fifth (360 of them make a 20 MB request, as the copy's were), and prose that is not all
// ASCII, as the copy's was, which makes the encoded request a two-byte string.

const summary = "## Objective\n- Keep the fixture's work going.\n## Next Move\n- Continue."
const chunk = (delta: Record<string, unknown>, finish: string | null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-fixture",
    object: "chat.completion.chunk",
    created: 0,
    model: "fixture",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 1_000, completion_tokens: 20, total_tokens: 1_020 } } : {}),
  })}\n\n`

/**
 * The longest stretch of work the main thread did without giving the event loop a turn between `start` and `stop`, in
 * ms of its own CPU time, read from a 1 ms timer that notes each gap between its runs. CPU time, not the clock's: on a
 * busy machine the system takes the CPU from the process for a while, which says nothing about this code, and the
 * clock's gaps reached 152 ms on the busy 5090.
 */
const probe = (() => {
  const state = { timer: undefined as ReturnType<typeof setInterval> | undefined, last: 0, longest: 0 }
  const worked = () => {
    const usage = process.threadCpuUsage()
    return (usage.user + usage.system) / 1000
  }
  const tick = () => {
    const now = worked()
    state.longest = Math.max(state.longest, now - state.last)
    state.last = now
  }
  return {
    start: () => {
      state.last = worked()
      state.longest = 0
      state.timer = setInterval(tick, 1)
    },
    stop: () => {
      if (state.timer === undefined) return
      tick()
      clearInterval(state.timer)
      state.timer = undefined
    },
    longest: () => state.longest,
  }
})()

/** The SHA-256 and length of each request body the fake server got. */
const bodies: Array<{ readonly sha256: string; readonly bytes: number }> = []
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    // The request is out: what follows is the fake server's own work in this process.
    probe.stop()
    const body = await request.arrayBuffer()
    bodies.push({ sha256: new Bun.CryptoHasher("sha256").update(body).digest("hex"), bytes: body.byteLength })
    return new Response(chunk({ role: "assistant", content: summary }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  },
})
afterAll(() => server.stop(true))

const model = SessionRunnerModel.resolved(
  OpenAICompatible.configure({ apiKey: "fixture", baseURL: `http://127.0.0.1:${server.port}/v1` }).model("fixture"),
  {
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    cost: [],
    limit: { context: 1_000_000, output: 128_000 },
  },
)

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
      llmClient,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(
        LLMClient.layer.pipe(Layer.provide(RequestExecutor.layer), Layer.provide(FetchHttpClient.layer)),
      ),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      SessionRunnerModel.node.replace(
        Layer.mock(SessionRunnerModel.Service)({
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () => Effect.succeed(model),
        }),
      ),
      PacerSummaries.node.replace(
        Layer.succeed(PacerSummaries.Service, PacerSummaries.Service.of({ plan: () => Effect.succeed(undefined) })),
      ),
    ],
  ),
)

const messageID = (name: string, index: number) =>
  SessionMessage.ID.make(`msg_${name}_${String(index).padStart(5, "0")}`)
/** `length` characters of prose that differ by `seed`. */
const prose = (seed: number, length: number) =>
  `Exchange ${seed}: `
    .concat(
      "the tile renders its edge — against the next one — and the frame keeps its order. ".repeat(length / 80 + 1),
    )
    .slice(0, length)
/** A PNG's worth of bytes that differ by `seed`, and the hash its blob is stored under. */
const picture = (seed: number) => {
  const data = Buffer.from(new Uint8Array(180_000).map((_, index) => (index * 31 + seed * 17) & 255))
  return { data, hash: new Bun.CryptoHasher("sha256").update(data).digest("hex") }
}

/** `exchanges` of a prompt and an answer that read a file, stored as a chat's history the way the projector stores it. */
const storeChat = Effect.fnUntraced(function* (name: string, exchanges: number, pictured = true) {
  const id = Session.ID.make(`ses_stall_${name}`)
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({ id, project_id: Project.ID.global, slug: id, directory: "/project", title: id, version: "test" })
    .run()
    .pipe(Effect.orDie)
  const pictures = new Map(
    Array.from({ length: exchanges }, (_, index) => index)
      .filter((index) => pictured && index % 5 === 0)
      .map((index) => [index, picture(index)] as const),
  )
  yield* Effect.forEach(
    pictures,
    ([index, item]) =>
      db
        .insert(BlobTable)
        .values({ hash: item.hash, mime: "image/png", bytes: item.data.byteLength, data: item.data, time_created: 0 })
        .onConflictDoNothing()
        .run()
        .pipe(
          Effect.andThen(
            db
              .insert(BlobRefTable)
              .values({
                session_id: id,
                message_id: messageID(name, index * 2 + 1),
                hash: item.hash,
                seq: index * 2 + 2,
              })
              .run(),
          ),
          Effect.orDie,
        ),
    { discard: true },
  )
  const messages = Array.from({ length: exchanges }, (_, index) => {
    const shown = pictures.get(index)
    return [
      SessionMessage.User.make({
        id: messageID(name, index * 2),
        type: "user",
        text: prose(index, 300),
        time: { created: DateTime.makeUnsafe(index) },
      }),
      Schema.decodeUnknownSync(SessionMessage.Assistant)({
        id: messageID(name, index * 2 + 1),
        type: "assistant",
        agent: Agent.defaultID,
        model: model.ref,
        content: [
          { type: "text", text: prose(index, 600) },
          {
            type: "tool",
            id: `call_${index}`,
            name: "read",
            state: {
              status: "completed",
              input: { path: `notes/${index}.txt` },
              content: [
                { type: "text", text: prose(index, 6_000) },
                ...(shown ? [{ type: "file", mime: "image/png", uri: SessionStored.ref(shown.hash) }] : []),
              ],
            },
            time: { created: index },
          },
        ],
        tokens: { input: 2_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: index, completed: index + 1 },
      }),
    ]
  }).flat()
  const encoded = messages.map((message) => Schema.encodeSync(SessionMessage.Info)(message))
  yield* Effect.forEach(
    encoded,
    (message, index) => {
      const { id: rowID, type, ...data } = message
      // An answer's content goes to `session_part` rows, its row keeping an empty list, as the projector writes it.
      const content = "content" in data ? data.content : []
      return db
        .insert(SessionMessageTable)
        .values({
          id: SessionMessage.ID.make(rowID),
          session_id: id,
          type,
          seq: index + 1,
          time_created: 0,
          data: "content" in data ? { ...data, content: [] } : data,
        })
        .run()
        .pipe(
          Effect.andThen(
            content.length === 0
              ? Effect.void
              : db
                  .insert(SessionPartTable)
                  .values(
                    content.map((part, ordinal) => ({
                      message_id: SessionMessage.ID.make(rowID),
                      session_id: id,
                      ordinal,
                      type: part.type,
                      call_id: part.type === "tool" ? part.id : null,
                      time_created: 0,
                      time_updated: 0,
                      data: part,
                    })),
                  )
                  .run(),
          ),
          Effect.orDie,
        )
    },
    { discard: true },
  )
  yield* Bus.reserveSequence(db, id, messages.length)
  const session = yield* (yield* SessionStore.Service).get(id)
  if (!session) return yield* Effect.die(`session missing: ${id}`)
  return session
})

/** Loads the chat's history and compacts it as the runner does when it delivers `/compact`. */
const compact = Effect.fnUntraced(function* (session: Session.Info) {
  const db = (yield* Database.Service).db
  const messages = yield* SessionHistory.load(db, session.id, model.ref)
  const inputID = SessionMessage.ID.make(`msg_compact_${session.id}`)
  yield* (yield* Bus.Service).publish(SessionEvent.Compaction.Started, {
    sessionID: session.id,
    reason: "manual",
    inputID,
  })
  return yield* (yield* SessionCompaction.Service).compact({
    reason: "manual",
    inputID,
    context: {
      session,
      messages,
      model,
      agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
      initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
      tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
    },
  })
})

/** A small chat compacted first, so the measured one runs on warm code, as a long-running service does. */
const warm = Effect.gen(function* () {
  yield* compact(yield* storeChat("warm", 12))
  bodies.length = 0
})

/** The longest time the event loop went without a turn while `session` was loaded and compacted. */
const measure = Effect.fnUntraced(function* (session: Session.Info) {
  // A full collection first, so a collection of what came before does not land in the measurement.
  Bun.gc(true)
  probe.start()
  const outcome = yield* compact(session)
  probe.stop()
  expect(outcome).toEqual({ status: "completed" })
  return probe.longest()
})

it.live("a compaction of a long chat gives the event loop a turn at least every 50 ms", () =>
  Effect.gen(function* () {
    yield* warm
    const first = yield* storeChat("long", 540)
    const second = yield* storeChat("again", 540)
    // 540 exchanges, a 30 MB request: 0.0.112 holds the event loop for 67-83 ms on a quiet machine, main (6e2ceaf980)
    // for 86-121 ms on a busy one, clear of the budget. The better of two compactions, as a collection may still land
    // in one of them. Main fails both.
    const longest = Math.min(yield* measure(first), yield* measure(second))
    expect(bodies).toHaveLength(2)
    // 50 ms is three frames of a 60 Hz terminal: a keypress or an event that waits longer shows as lag. Sliced, the
    // longest stretch without a turn is 23-28 ms on a quiet machine.
    expect(longest).toBeLessThan(50)
  }),
)

// Giving the event loop a turn costs a busy service's fiber its place behind every other ready one, and the sliced
// encoder twice the CPU of one call: release 0.0.111, which gave way and sliced in every step, took 16 % more CPU per
// turn on the main thread in the load check's 200 small chats. So only long work gives way.
it.live("a small chat's history load and request never give way", () =>
  Effect.gen(function* () {
    yield* warm
    const session = yield* storeChat("small", 6, false)
    const db = (yield* Database.Service).db
    yield* InstructionState.initialize(db, session.id, 0, {})
    const calls = EventLoop.counts.calls
    yield* SessionHistory.entriesForRunner(db, session.id, [], model.ref)
    // The summary request goes through the client as a step's request does: prepared, lowered, encoded and sent.
    expect(yield* compact(session)).toEqual({ status: "completed" })
    expect(bodies).toHaveLength(1)
    expect(EventLoop.counts.calls).toBe(calls)
  }),
)

/**
 * What main (6e2ceaf980) sent and stored for the fixture, before this work was sliced: the slices change when the event
 * loop gets a turn, not what is sent or stored. A change that alters the summary request or its record on purpose
 * updates these; since then the request has one line more, which asks what was checked and what was assumed, and the
 * record the mark that its summary is unverified and the summary's size.
 */
const MAIN = {
  body: { sha256: "e1d50dc3f241dfb0e8e905f6170a7042dd5146eaf78ece043e99104625e6e4c1", bytes: 19_980_926 },
  record: "089068ce2155c1d29d4fa9662d16573c9f61e2a96364d5a77ec1ef93a3224243",
}

it.live("a long chat's summary request and its record are the bytes main sent and stored", () =>
  Effect.gen(function* () {
    yield* warm
    const session = yield* storeChat("long", 360)
    expect(yield* compact(session)).toEqual({ status: "completed" })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toEqual(MAIN.body)
    const [record] = yield* (yield* SessionStore.Service).context(session.id)
    // All but the time it was written at.
    const { time: _, ...stored } = { ...record }
    expect(new Bun.CryptoHasher("sha256").update(JSON.stringify(stored)).digest("hex")).toBe(MAIN.record)
  }),
)
