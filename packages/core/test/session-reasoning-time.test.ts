import { expect } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { eq } from "drizzle-orm"
import { LLMEvent } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { createLLMEventPublisher } from "@opencode/core/session/runner/publish-llm-event"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

// A reasoning part's time is the model's thinking: from when it could begin thinking to its reasoning's end or its first
// other output, for every provider. Reasoning that streams as the model thinks (Claude) begins when the step's answer
// began, or where the part before it ended. A step's first reasoning that comes whole once the thinking is done (Gemini
// 4 Neon's summary) began when the request reached the model: when it was sent, plus the wait the proxy reports for
// itself (its pacing, the account's selection), which is no thinking.

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)

/** A recorded stream: each event at its milliseconds since the request went. */
type Recorded = ReadonlyArray<readonly [number, LLMEvent]>

/** Plays `stream` through a step's publisher into the store; the step's answer began at `responded`, and its request
 *  reached the model at `reached`. The reasoning parts' times, relative to the request's start. */
const play = (sessionID: Session.ID, stream: Recorded, responded?: number, reached?: number) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* database.db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: sessionID, directory: "/project", version: "test" })
      .run()
    const assistantMessageID = SessionMessage.ID.create()
    const started = 1_000_000
    yield* TestClock.setTime(started)
    const publisher = createLLMEventPublisher(bus, {
      sessionID,
      assistantMessageID,
      agent: Agent.defaultID,
      model: { id: Model.ID.make("test-model"), providerID: Provider.ID.opencode },
      providerMetadataKey: "openai",
      started,
      ...(responded === undefined ? {} : { responded: () => started + responded }),
      ...(reached === undefined ? {} : { reached: () => started + reached }),
    })
    for (const [at, event] of stream) {
      yield* TestClock.setTime(started + at)
      yield* publisher.publish(event)
    }
    const [message] = yield* SessionHistory.withParts(
      database.db,
      yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    // The stored row, as the store encodes it: times in milliseconds.
    const content = (
      message?.data as { content: Array<{ type: string; time?: { created: number; completed?: number } }> }
    ).content
    return content.flatMap((part) =>
      part.type === "reasoning"
        ? [{ created: part.time!.created - started, completed: part.time!.completed! - started }]
        : [],
    )
  })

const finish = LLMEvent.stepFinish({
  index: 0,
  reason: { normalized: "stop" },
  usage: { inputTokens: 10, outputTokens: 5121 },
})

it.effect("a summary that comes in one burst is timed from when the request reached the model", () =>
  Effect.gen(function* () {
    // Gemini 4 Neon through CLIProxyPacer, 20 Dec 2026 (run/evidence/swp7343d6pq5/live): the request went at 0, CPP
    // says its own wait ended at 600 ms, its answer's headers came at 4,696 ms, and the summary of 278 thinking tokens,
    // with the reply right after, at 5,041 ms.
    const times = yield* play(
      Session.ID.make("ses_reasoning_neon_reached"),
      [
        [5_041, LLMEvent.reasoningStart({ id: "rs_0" })],
        [5_041, LLMEvent.reasoningDelta({ id: "rs_0", text: "**Counting the sheep**\n\nNine remain..." })],
        [5_042, LLMEvent.reasoningEnd({ id: "rs_0" })],
        [5_042, LLMEvent.textStart({ id: "msg_1" })],
        [5_042, LLMEvent.textDelta({ id: "msg_1", text: "The farmer has 18 sheep." })],
        [5_063, LLMEvent.textEnd({ id: "msg_1" })],
        [5_064, finish],
      ],
      4_696,
      600,
    )
    expect(times).toEqual([{ created: 600, completed: 5_042 }])
  }),
)

it.effect("a part opened when the answer began, whose summary then comes in one burst, is timed from the arrival", () =>
  Effect.gen(function* () {
    // Gemini 4 Neon through CLIProxyPacer's Responses route, 20 Dec 2026 (0.0.148 live): the reasoning part opened with
    // the answer at 3,874 ms, its summary of 308 thinking tokens came whole at 4,408 ms, and the reply right after.
    const times = yield* play(
      Session.ID.make("ses_reasoning_neon_opened"),
      [
        [3_874, LLMEvent.reasoningStart({ id: "rs_0" })],
        [4_408, LLMEvent.reasoningDelta({ id: "rs_0", text: "**Counting the sheep**\n\nNine remain..." })],
        [4_410, LLMEvent.reasoningEnd({ id: "rs_0" })],
        [4_410, LLMEvent.textStart({ id: "msg_1" })],
        [4_431, LLMEvent.textEnd({ id: "msg_1" })],
        [4_433, finish],
      ],
      3_874,
      600,
    )
    expect(times).toEqual([{ created: 600, completed: 4_410 }])
  }),
)

it.effect("streamed reasoning keeps the answer's start, whatever the proxy's wait", () =>
  Effect.gen(function* () {
    const times = yield* play(
      Session.ID.make("ses_reasoning_claude_reached"),
      [
        [1_200, LLMEvent.reasoningStart({ id: "thinking" })],
        [1_200, LLMEvent.reasoningDelta({ id: "thinking", text: "Let me count" })],
        [3_500, LLMEvent.reasoningDelta({ id: "thinking", text: " the sheep." })],
        [6_000, LLMEvent.reasoningEnd({ id: "thinking" })],
        [6_100, LLMEvent.textStart({ id: "text" })],
        [6_200, LLMEvent.textEnd({ id: "text" })],
        [6_200, finish],
      ],
      900,
      300,
    )
    expect(times).toEqual([{ created: 900, completed: 6_000 }])
  }),
)

it.effect("a burst after another part starts where that part ended, not when the request reached the model", () =>
  Effect.gen(function* () {
    const times = yield* play(
      Session.ID.make("ses_reasoning_burst_after"),
      [
        [1_000, LLMEvent.textStart({ id: "t1" })],
        [1_500, LLMEvent.textEnd({ id: "t1" })],
        [7_000, LLMEvent.reasoningStart({ id: "r" })],
        [7_000, LLMEvent.reasoningDelta({ id: "r", text: "Whole." })],
        [7_001, LLMEvent.reasoningEnd({ id: "r" })],
        [7_002, finish],
      ],
      900,
      300,
    )
    expect(times).toEqual([{ created: 1_500, completed: 7_001 }])
  }),
)

it.effect("a summary that comes in one burst, without the request's arrival, is timed from the answer's start", () =>
  Effect.gen(function* () {
    // Gemini 4 Neon through CLIProxyPacer, 19 Dec 2026 (run/evidence/swp7343d6pq5/record/neon-2.jsonl): the answer's
    // headers at 3,804 ms, 5,108 reasoning tokens, then the thought summary and the reply together at 30,304 ms.
    const times = yield* play(
      Session.ID.make("ses_reasoning_neon"),
      [
        [30_304, LLMEvent.reasoningStart({ id: "rs_0" })],
        [30_304, LLMEvent.reasoningDelta({ id: "rs_0", text: "**Checking the cubes**\n\nTrying each x..." })],
        [30_304, LLMEvent.reasoningEnd({ id: "rs_0" })],
        [30_305, LLMEvent.textStart({ id: "msg_1" })],
        [30_305, LLMEvent.textDelta({ id: "msg_1", text: "(3, 0), (0, -3)" })],
        [30_408, LLMEvent.textEnd({ id: "msg_1" })],
        [30_409, finish],
      ],
      3_804,
    )
    expect(times).toEqual([{ created: 3_804, completed: 30_304 }])
  }),
)

it.effect("reasoning that streams as the model thinks keeps its span from the answer's start", () =>
  Effect.gen(function* () {
    // Claude streams its thinking: headers at 900 ms, thinking from 1,200 ms to 6,000 ms, then the reply.
    const times = yield* play(
      Session.ID.make("ses_reasoning_claude"),
      [
        [1_200, LLMEvent.reasoningStart({ id: "thinking" })],
        [1_200, LLMEvent.reasoningDelta({ id: "thinking", text: "Let me count" })],
        [3_500, LLMEvent.reasoningDelta({ id: "thinking", text: " the sheep." })],
        [6_000, LLMEvent.reasoningEnd({ id: "thinking" })],
        [6_100, LLMEvent.textStart({ id: "text" })],
        [6_100, LLMEvent.textDelta({ id: "text", text: "Eight." })],
        [6_200, LLMEvent.textEnd({ id: "text" })],
        [6_200, finish],
      ],
      900,
    )
    expect(times).toEqual([{ created: 900, completed: 6_000 }])
  }),
)

it.effect("interleaved thinking starts where the part before it ended, and ends at the first other output", () =>
  Effect.gen(function* () {
    const times = yield* play(
      Session.ID.make("ses_reasoning_interleaved"),
      [
        [1_000, LLMEvent.reasoningStart({ id: "r1" })],
        [1_000, LLMEvent.reasoningDelta({ id: "r1", text: "First." })],
        [2_000, LLMEvent.reasoningEnd({ id: "r1" })],
        [2_000, LLMEvent.textStart({ id: "t1" })],
        [2_000, LLMEvent.textDelta({ id: "t1", text: "Looking." })],
        [2_500, LLMEvent.textEnd({ id: "t1" })],
        // The second thought comes whole at 9,000 ms: the model thought from 2,500 ms on.
        [9_000, LLMEvent.reasoningStart({ id: "r2" })],
        [9_000, LLMEvent.reasoningDelta({ id: "r2", text: "Second." })],
        // Its reply begins before the provider closes the reasoning.
        [9_100, LLMEvent.textStart({ id: "t2" })],
        [9_100, LLMEvent.textDelta({ id: "t2", text: "Done." })],
        [9_400, LLMEvent.reasoningEnd({ id: "r2" })],
        [9_500, LLMEvent.textEnd({ id: "t2" })],
        [9_500, finish],
      ],
      500,
    )
    expect(times).toEqual([
      { created: 500, completed: 2_000 },
      { created: 2_500, completed: 9_100 },
    ])
  }),
)

it.effect("without the answer's start, a step's first reasoning is timed from the request", () =>
  Effect.gen(function* () {
    const times = yield* play(Session.ID.make("ses_reasoning_no_answer_time"), [
      [4_000, LLMEvent.reasoningStart({ id: "r" })],
      [4_000, LLMEvent.reasoningDelta({ id: "r", text: "Done thinking." })],
      [4_000, LLMEvent.reasoningEnd({ id: "r" })],
      [4_001, finish],
    ])
    expect(times).toEqual([{ created: 0, completed: 4_000 }])
  }),
)
