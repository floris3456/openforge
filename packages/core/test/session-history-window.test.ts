import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionBlob } from "@opencode/core/session/blob"
import { SessionHistory } from "@opencode/core/session/history"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionMessage } from "@opencode/core/session/message"
import {
  LegacyBlobRefTable,
  LegacyBlobTable,
  SessionMessageTable,
  SessionPartTable,
  SessionTable,
} from "@opencode/core/session/sql"
import { SessionStored } from "@opencode/core/session/stored"
import { Model } from "@opencode/schema/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Effect, Fiber, Schema } from "effect"
import { testEffect } from "./lib/effect"

// Each step of a chat reloads its history window in one transaction (`SessionHistory.entriesForRunner`), and the
// database has one connection behind a semaphore: every other request that reads the database waits for that
// transaction. In TheorySnap's copy (task 6aghfbm2zdq2) the Planner's window, 572 messages since its last compaction,
// held it for 20-50 ms a step on a quiet machine and up to about 130 ms on a busy one, about half of it decoding the
// rows. The fixture is a chat of that shape: the Planner's steps, mostly subagent calls, with their reasoning, the
// subagents' reports as synthetic messages, idle markers, a summary compaction that keeps messages before it and sends
// those no request carried after it, an instruction update the baseline already holds, a few pictures, and a provider
// compaction that cannot replay, so history reads on from the summary before it.

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node]), []))

const model = Schema.decodeUnknownSync(Model.Ref)({ id: "fixture", providerID: "fixture" })

/** `length` characters of prose that differ by `seed`, not all ASCII, as the copy's were. */
const prose = (seed: number, length: number) =>
  `Step ${seed}: `
    .concat(
      "the lead reports the tile — and its edge — back to the planner, who checks the order. ".repeat(length / 80 + 1),
    )
    .slice(0, length)

/** A reasoning signature's worth of base64 characters that differ by `seed`. */
const signature = (seed: number) =>
  Buffer.from(Array.from({ length: 1_500 }, (_, index) => (index * 7 + seed * 13) & 255)).toString("base64")

/** A small picture's bytes that differ by `seed`, and the hash its blob is stored under. */
const picture = (seed: number) => {
  const data = Buffer.from(new Uint8Array(20_000).map((_, index) => (index * 31 + seed * 17) & 255))
  return { data, hash: SessionBlob.hashBytes(data) }
}

type Stored = {
  readonly type: SessionMessage.Type
  readonly data: Record<string, unknown>
  readonly parts?: ReadonlyArray<Record<string, unknown>>
  readonly picture?: ReturnType<typeof picture>
}

/**
 * One step of the Planner's: its answer, mostly a subagent call, with reasoning on every second and text on three in
 * seven; a subagent's report on every second; an idle marker on every third. The sizes are the copy's Planner's means.
 */
const exchange = (seed: number): ReadonlyArray<Stored> => {
  const shown = seed % 40 === 7 ? picture(seed) : undefined
  return [
    {
      type: "assistant",
      data: {
        agent: Agent.defaultID,
        model,
        content: [],
        tokens: { input: 90_000, output: 400, reasoning: 120, cache: { read: 80_000, write: 0 } },
        cost: 0.04,
        time: { created: seed * 10, firstToken: seed * 10 + 1, streamed: seed * 10 + 2, completed: seed * 10 + 3 },
      },
      parts: [
        ...(seed % 2 === 0
          ? [
              {
                type: "reasoning",
                text: prose(seed, 500),
                native: { signature: signature(seed) },
                time: { created: seed * 10, completed: seed * 10 + 1 },
              },
            ]
          : []),
        ...(seed % 7 < 3 ? [{ type: "text", text: prose(seed + 1, 750) }] : []),
        ...(seed % 8 === 0
          ? []
          : [
              {
                type: "tool",
                id: `call_${seed}`,
                name: "subagent",
                executed: true,
                state: {
                  status: "completed",
                  input: { agent: "lead", description: `Tile ${seed}`, background: true, prompt: prose(seed + 2, 500) },
                  content: [
                    { type: "text", text: prose(seed + 3, seed % 20 === 0 ? 4_000 : 1_000) },
                    ...(shown ? [{ type: "file", mime: "image/png", uri: SessionStored.ref(shown.hash) }] : []),
                  ],
                  metadata: { sessionID: `ses_child_${seed}`, status: "running", truncated: false },
                },
                time: { created: seed * 10 + 1, ran: seed * 10 + 2, completed: seed * 10 + 3 },
              },
            ]),
      ],
      ...(shown ? { picture: shown } : {}),
    },
    ...(seed % 2 === 0
      ? [
          {
            type: "synthetic" as const,
            data: {
              text: prose(seed + 4, 2_300),
              description: `Lead ${seed} reported`,
              metadata: { source: "subagent", childID: `ses_child_${seed}`, agent: "lead", state: "completed" },
              time: { created: seed * 10 + 4 },
            },
          },
        ]
      : []),
    ...(seed % 3 === 0
      ? [{ type: "idle" as const, data: { outcome: "succeeded", time: { created: seed * 10 + 5 } } }]
      : []),
  ]
}

const messageID = (name: string, seq: number) => SessionMessage.ID.make(`msg_${name}_${String(seq).padStart(5, "0")}`)

/**
 * A Planner's history: `kept` calls the summary keeps, two messages no request carried, the summary, an instruction
 * update before the baseline, `window` calls, a provider compaction whose window does not decode, and a few calls after
 * it. Returns the chat's ID.
 */
const storeChat = Effect.fnUntraced(function* (name: string, kept: number, window: number) {
  const id = Session.ID.make(`ses_window_${name}`)
  const db = (yield* Database.Service).db
  const keptRows = Array.from({ length: kept }, (_, index) => exchange(index)).flat()
  const prompted = picture(90_000)
  const unsent: ReadonlyArray<Stored> = [
    {
      type: "user",
      data: {
        text: "Go on with the next tile.",
        files: [
          { mime: "image/png", source: { type: "inline" }, name: "tile.png", uri: SessionStored.ref(prompted.hash) },
        ],
        time: { created: 90_000 },
      },
      picture: prompted,
    },
    {
      type: "synthetic",
      data: { text: prose(90_001, 400), description: "A lead finished", time: { created: 90_001 } },
    },
  ]
  const compactionSeq = keptRows.length + unsent.length + 1
  const rows: ReadonlyArray<Stored> = [
    ...keptRows,
    ...unsent,
    {
      type: "compaction",
      data: {
        status: "completed",
        reason: "auto",
        summary: prose(90_002, 6_000),
        model,
        metadata: { keepID: messageID(name, 1), unsentID: messageID(name, keptRows.length + 1), recentInputs: "cut" },
        time: { created: 90_002 },
      },
    },
    {
      type: "system",
      data: {
        text: prose(90_003, 600),
        description: "Instructions changed",
        metadata: { notice: "instructions" },
        time: { created: 90_003 },
      },
    },
    ...Array.from({ length: window }, (_, index) => exchange(kept + index)).flat(),
    {
      type: "compaction",
      data: {
        status: "completed",
        reason: "manual",
        summary: "",
        model,
        native: { messages: "not a window" },
        time: { created: 99_000 },
      },
    },
    ...Array.from({ length: 4 }, (_, index) => exchange(kept + window + index)).flat(),
  ]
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
  yield* Effect.forEach(
    rows,
    (row, index) =>
      Effect.gen(function* () {
        const seq = index + 1
        const rowID = messageID(name, seq)
        yield* db
          .insert(SessionMessageTable)
          .values({
            id: rowID,
            session_id: id,
            type: row.type,
            seq,
            time_created: 0,
            data: row.data as (typeof SessionMessageTable.$inferInsert)["data"],
          })
          .run()
        if (row.parts)
          yield* db
            .insert(SessionPartTable)
            .values(
              row.parts.map((part, ordinal) => ({
                message_id: rowID,
                session_id: id,
                ordinal,
                type: part.type as (typeof SessionPartTable.$inferInsert)["type"],
                call_id: part.type === "tool" ? (part.id as string) : null,
                time_created: 0,
                time_updated: 0,
                data: part as (typeof SessionPartTable.$inferInsert)["data"],
              })),
            )
            .run()
        if (row.picture) {
          yield* db
            .insert(LegacyBlobTable)
            .values({
              hash: row.picture.hash,
              mime: "image/png",
              bytes: row.picture.data.byteLength,
              data: row.picture.data,
              time_created: 0,
            })
            .onConflictDoNothing()
            .run()
          yield* db
            .insert(LegacyBlobRefTable)
            .values({ session_id: id, message_id: rowID, hash: row.picture.hash, seq })
            .run()
        }
      }).pipe(Effect.orDie),
    { discard: true },
  )
  // The baseline starts after the instruction update, so it holds it.
  yield* InstructionState.initialize(db, id, compactionSeq + 2, {})
  return id
})

/** The window as the runner gets it, encoded: what the model's request is built from. */
const encodeWindow = (history: Effect.Success<ReturnType<typeof SessionHistory.entriesForRunner>>) => {
  const encoded = JSON.stringify({
    initial: history.initial,
    entries: history.entries.map((entry) => ({
      seq: entry.seq,
      message: Schema.encodeSync(SessionMessage.Info)(entry.message),
    })),
  })
  return {
    entries: history.entries.length,
    bytes: Buffer.byteLength(encoded),
    sha256: new Bun.CryptoHasher("sha256").update(encoded).digest("hex"),
  }
}

/**
 * The longest a request that reads the database waited while the runner loaded the chat's history window, and how
 * long the load took.
 */
const longestWait = Effect.fnUntraced(function* (id: Session.ID) {
  const db = (yield* Database.Service).db
  const state = { loading: true, longest: 0 }
  const request = db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, id)).get()
  // A request every millisecond, timed from when it was due, as a client sees it: while the connection is held, it
  // waits for the event loop to run it, then for the connection.
  const reader = yield* Effect.gen(function* () {
    while (state.loading) {
      const due = performance.now() + 1
      yield* Effect.sleep("1 millis")
      yield* request.pipe(Effect.orDie)
      state.longest = Math.max(state.longest, performance.now() - due)
    }
  }).pipe(Effect.forkChild)
  // A full collection first, so a collection of what came before does not land in the measurement.
  Bun.gc(true)
  yield* Effect.sleep("5 millis")
  const start = performance.now()
  yield* SessionHistory.entriesForRunner(db, id, [], { ref: model })
  const load = performance.now() - start
  state.loading = false
  yield* Fiber.join(reader)
  return { wait: state.longest, load }
})

it.live("the runner's history window is the one main read, byte for byte", () =>
  Effect.gen(function* () {
    const id = yield* storeChat("fixed", 60, 120)
    const history = yield* SessionHistory.entriesForRunner((yield* Database.Service).db, id, [], { ref: model })
    const messages = history.entries.map((entry) => entry.message)
    // What the fixture covers: the summary rebuilds its recent text and sends the two messages no request carried
    // after it, the prompt's picture read whole; the window's pictures are read whole too; the instruction update and
    // the compaction that cannot replay are left out. No asymmetric matchers: Bun's `toMatchObject` writes them into
    // the object it checks.
    expect(messages.slice(0, 3).map((message) => message.type)).toEqual(["compaction", "user", "synthetic"])
    expect(messages[0]?.metadata?.moved).toBe(2)
    expect(String(messages[0]?.metadata?.recent)).toContain("[Assistant tool call]: subagent")
    const prompt = messages[1]
    expect(prompt?.type === "user" ? prompt.files?.map((file) => ("data" in file ? file.data.length : 0)) : []).toEqual(
      [26_668],
    )
    const inlined = messages.flatMap((message) =>
      message.type === "assistant"
        ? message.content.flatMap((part) =>
            part.type === "tool" && part.state.status === "completed"
              ? part.state.content.filter(
                  (item) => item.type === "file" && item.uri.startsWith("data:image/png;base64,"),
                )
              : [],
          )
        : [],
    )
    expect(inlined).toHaveLength(3)
    expect(messages.filter((message) => message.type === "system" || message.type === "compaction")).toHaveLength(1)
    // Taken from main, which decoded the window inside the transaction.
    expect(encodeWindow(history)).toEqual({
      entries: 231,
      bytes: 931_819,
      sha256: "0ce7a5d568dd3cd7507fa1d35936cd108dd5e27e9a87b7b46c27b2eaf21c4ae8",
    })
  }),
)

// The Planner's window: 300 steps since its summary, which kept 25. Main and 0.0.112 held the connection for the whole
// load, so a request due as it began waited all of it: 14-21 ms, 0.94-1.05 of the load. With only the reads in the
// transaction it waits for those, 7-10 ms, 0.37-0.57 of the load: decoding, the rest, runs after it and gives the event
// loop turns, since the window is long (`EventLoop.LONG_UNITS`).
// The budget is a share of the load, since how long both take follows the machine's speed and load and the share does
// not. The best of three, so a moment when the system takes the CPU away does not fail it.
it.live("a request that reads the database waits under 0.7 of a long chat's history load", () =>
  Effect.gen(function* () {
    const id = yield* storeChat("long", 25, 300)
    // Once on warm code, as a long-running service runs it.
    yield* SessionHistory.entriesForRunner((yield* Database.Service).db, id, [], { ref: model })
    const runs = [yield* longestWait(id), yield* longestWait(id), yield* longestWait(id)]
    expect(Math.min(...runs.map((run) => run.wait / run.load))).toBeLessThan(0.7)
  }),
)
