import { expect } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { and, eq } from "drizzle-orm"
import { StreamEvent } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { createStreamEventPublisher } from "@opencode/core/session/runner/publish-stream-event"
import { SessionThinkingRoute } from "@opencode/core/session/thinking-route"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

// A reasoning part's time is the model's thinking: from when it could begin thinking to its reasoning's end or its first
// other output, for every provider. Reasoning that streams as the model thinks (Claude) begins when the step's answer
// began, or where the part before it ended. A step's first reasoning that comes whole once the thinking is done (Gemini
// 4 Neon's summary) began when the request reached the model: when it was sent, plus the wait the proxy reports for
// itself (its pacing, the account's selection), which is no thinking. So did one that comes after the fact in pieces.

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)

/** A recorded stream: each event at its milliseconds since the request went. */
type Recorded = ReadonlyArray<readonly [number, StreamEvent]>

/** Plays `stream` through a step's publisher into the store; the step's answer began at `responded`, and its request
 *  reached the model at `reached`. The reasoning parts' times, relative to the request's start. */
const play = (sessionID: Session.ID, stream: Recorded, responded?: number, reached?: number, late?: boolean) =>
  record(sessionID, stream, responded, reached, late).pipe(Effect.map((step) => step.times))

/** The same with what else the step recorded: `late` for a route known to think after the fact, `shown` when screens
 *  heard that it thinks as its request went. */
const record = (
  sessionID: Session.ID,
  stream: Recorded,
  responded?: number,
  reached?: number,
  late?: boolean,
  shown?: boolean,
) =>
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
    const came: { tokens: number; came: SessionThinkingRoute.Came | undefined }[] = []
    const publisher = createStreamEventPublisher(bus, {
      sessionID,
      assistantMessageID,
      agent: Agent.defaultID,
      model: { id: Model.ID.make("test-model"), providerID: Provider.ID.opencode },
      metadataKey: "openai",
      started,
      ...(responded === undefined ? {} : { responded: () => started + responded }),
      ...(reached === undefined ? {} : { reached: () => started + reached }),
      ...(late === undefined ? {} : { lateThinking: late }),
      sawThinking: (tokens, how) => Effect.sync(() => void came.push({ tokens, came: how })),
    })
    if (shown) SessionThinkingRoute.begin(sessionID, assistantMessageID, started)
    for (const [at, event] of stream) {
      yield* TestClock.setTime(started + at)
      yield* publisher.publish(event)
      // As the step does once it has a message.
      if (publisher.hasStarted()) SessionThinkingRoute.end(sessionID, assistantMessageID)
    }
    const [message] = yield* SessionHistory.withParts(
      database.db,
      yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    // The stored row, as the store encodes it: times in milliseconds.
    const data = message?.data as {
      time: { thinking?: number }
      content: Array<{ type: string; time?: { created: number; completed?: number } }>
    }
    const [opened] = yield* database.db
      .select({ data: EventTable.data })
      .from(EventTable)
      .where(and(eq(EventTable.aggregate_id, sessionID), eq(EventTable.type, "session.reasoning.started.1")))
      .all()
    return {
      times: data.content.flatMap((part) =>
        part.type === "reasoning"
          ? [{ created: part.time!.created - started, completed: part.time!.completed! - started }]
          : [],
      ),
      /** When the step says its thinking could begin, and what a screen counts from while its first reasoning runs. */
      thinking: data.time.thinking === undefined ? undefined : data.time.thinking - started,
      running: opened ? Number(opened.data.since) - started : undefined,
      late: came.map((seen) => SessionThinkingRoute.judge(seen.tokens, seen.came)),
    }
  })

const finish = StreamEvent.finish({
  reason: "stop",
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
        [5_041, StreamEvent.reasoningStart({ id: "rs_0" })],
        [5_041, StreamEvent.reasoningDelta({ id: "rs_0", text: "**Counting the sheep**\n\nNine remain..." })],
        [5_042, StreamEvent.reasoningEnd({ id: "rs_0" })],
        [5_042, StreamEvent.textStart({ id: "msg_1" })],
        [5_042, StreamEvent.textDelta({ id: "msg_1", text: "The farmer has 18 sheep." })],
        [5_063, StreamEvent.textEnd({ id: "msg_1" })],
        [5_064, finish],
      ],
      4_696,
      600,
    )
    expect(times).toEqual([{ created: 600, completed: 5_042 }])
  }),
)

it.effect(
  "late thinking whose part opened with the answer and whose summary came later is timed from the arrival",
  () =>
    Effect.gen(function* () {
      // Gemini 4 Neon through CLIProxyPacer's Responses route, 20 Dec 2026 (0.0.148 live): the reasoning part opened with
      // the answer at 3,874 ms, its summary of 308 thinking tokens came whole at 4,408 ms, and the reply right after.
      const times = yield* play(
        Session.ID.make("ses_reasoning_neon_opened"),
        [
          [3_874, StreamEvent.reasoningStart({ id: "rs_0" })],
          [4_408, StreamEvent.reasoningDelta({ id: "rs_0", text: "**Counting the sheep**\n\nNine remain..." })],
          [4_410, StreamEvent.reasoningEnd({ id: "rs_0" })],
          [4_410, StreamEvent.textStart({ id: "msg_1" })],
          [4_431, StreamEvent.textEnd({ id: "msg_1" })],
          [4_433, finish],
        ],
        3_874,
        600,
        true,
      )
      expect(times).toEqual([{ created: 600, completed: 4_410 }])
    }),
)

it.effect("streamed reasoning keeps the answer's start, whatever the proxy's wait", () =>
  Effect.gen(function* () {
    const times = yield* play(
      Session.ID.make("ses_reasoning_claude_reached"),
      [
        [1_200, StreamEvent.reasoningStart({ id: "thinking" })],
        [1_200, StreamEvent.reasoningDelta({ id: "thinking", text: "Let me count" })],
        [3_500, StreamEvent.reasoningDelta({ id: "thinking", text: " the sheep." })],
        [6_000, StreamEvent.reasoningEnd({ id: "thinking" })],
        [6_100, StreamEvent.textStart({ id: "text" })],
        [6_200, StreamEvent.textEnd({ id: "text" })],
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
        [1_000, StreamEvent.textStart({ id: "t1" })],
        [1_500, StreamEvent.textEnd({ id: "t1" })],
        [7_000, StreamEvent.reasoningStart({ id: "r" })],
        [7_000, StreamEvent.reasoningDelta({ id: "r", text: "Whole." })],
        [7_001, StreamEvent.reasoningEnd({ id: "r" })],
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
        [30_304, StreamEvent.reasoningStart({ id: "rs_0" })],
        [30_304, StreamEvent.reasoningDelta({ id: "rs_0", text: "**Checking the cubes**\n\nTrying each x..." })],
        [30_304, StreamEvent.reasoningEnd({ id: "rs_0" })],
        [30_305, StreamEvent.textStart({ id: "msg_1" })],
        [30_305, StreamEvent.textDelta({ id: "msg_1", text: "(3, 0), (0, -3)" })],
        [30_408, StreamEvent.textEnd({ id: "msg_1" })],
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
        [1_200, StreamEvent.reasoningStart({ id: "thinking" })],
        [1_200, StreamEvent.reasoningDelta({ id: "thinking", text: "Let me count" })],
        [3_500, StreamEvent.reasoningDelta({ id: "thinking", text: " the sheep." })],
        [6_000, StreamEvent.reasoningEnd({ id: "thinking" })],
        [6_100, StreamEvent.textStart({ id: "text" })],
        [6_100, StreamEvent.textDelta({ id: "text", text: "Eight." })],
        [6_200, StreamEvent.textEnd({ id: "text" })],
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
        [1_000, StreamEvent.reasoningStart({ id: "r1" })],
        [1_000, StreamEvent.reasoningDelta({ id: "r1", text: "First." })],
        [2_000, StreamEvent.reasoningEnd({ id: "r1" })],
        [2_000, StreamEvent.textStart({ id: "t1" })],
        [2_000, StreamEvent.textDelta({ id: "t1", text: "Looking." })],
        [2_500, StreamEvent.textEnd({ id: "t1" })],
        // The second thought comes whole at 9,000 ms: the model thought from 2,500 ms on.
        [9_000, StreamEvent.reasoningStart({ id: "r2" })],
        [9_000, StreamEvent.reasoningDelta({ id: "r2", text: "Second." })],
        // Its reply begins before the provider closes the reasoning.
        [9_100, StreamEvent.textStart({ id: "t2" })],
        [9_100, StreamEvent.textDelta({ id: "t2", text: "Done." })],
        [9_400, StreamEvent.reasoningEnd({ id: "r2" })],
        [9_500, StreamEvent.textEnd({ id: "t2" })],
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
      [4_000, StreamEvent.reasoningStart({ id: "r" })],
      [4_000, StreamEvent.reasoningDelta({ id: "r", text: "Done thinking." })],
      [4_000, StreamEvent.reasoningEnd({ id: "r" })],
      [4_001, finish],
    ])
    expect(times).toEqual([{ created: 0, completed: 4_000 }])
  }),
)

const counted = (reasoningTokens: number) =>
  StreamEvent.finish({
    reason: "stop",
    usage: { inputTokens: 10, outputTokens: reasoningTokens + 40, reasoningTokens },
  })
const piece =
  "**Counting the sheep**\n\nThe farmer starts with seventeen and all but nine run away, so I check what is left. "

// Gemini 4 Neon with a server that hands its summaries on as they come: the first 4 s after the request, then one every
// few seconds. It sums up thinking already done.
const pieces: Recorded = [
  [4_000, StreamEvent.reasoningStart({ id: "rs_0" })],
  [4_001, StreamEvent.reasoningDelta({ id: "rs_0", text: piece })],
  [8_500, StreamEvent.reasoningDelta({ id: "rs_0", text: piece })],
  [13_000, StreamEvent.reasoningDelta({ id: "rs_0", text: piece })],
  [15_000, StreamEvent.reasoningEnd({ id: "rs_0" })],
  [15_001, StreamEvent.textStart({ id: "msg_1" })],
  [16_000, StreamEvent.textEnd({ id: "msg_1" })],
  [16_001, counted(1_800)],
]
// The same from a server that holds them back until the thinking is over.
const whole: Recorded = [
  [15_000, StreamEvent.reasoningStart({ id: "rs_0" })],
  [15_000, StreamEvent.reasoningDelta({ id: "rs_0", text: piece + piece + piece })],
  [15_002, StreamEvent.reasoningEnd({ id: "rs_0" })],
  [15_002, StreamEvent.textStart({ id: "msg_1" })],
  [16_000, StreamEvent.textEnd({ id: "msg_1" })],
  [16_001, counted(1_800)],
]
// Claude: the block opens as it begins to think, its text streams.
const streamed: Recorded = [
  [1_200, StreamEvent.reasoningStart({ id: "thinking" })],
  [2_400, StreamEvent.reasoningDelta({ id: "thinking", text: "Let me count" })],
  [4_500, StreamEvent.reasoningDelta({ id: "thinking", text: " the sheep." })],
  [6_000, StreamEvent.reasoningEnd({ id: "thinking" })],
  [6_100, StreamEvent.textStart({ id: "text" })],
  [6_200, StreamEvent.textEnd({ id: "text" })],
  [6_200, counted(600)],
]

for (const [how, stream, end] of [
  ["in pieces", pieces, 15_000],
  ["whole", whole, 15_002],
] as const) {
  it.effect(`late thinking that comes ${how} counts from the request's arrival, while it runs and after`, () =>
    Effect.gen(function* () {
      const step = yield* record(Session.ID.make(`ses_late_${end}`), stream, 3_900, 600, true)
      expect(step).toEqual({
        times: [{ created: 600, completed: end }],
        thinking: 600,
        running: 600,
        late: [true],
      })
    }),
  )

  it.effect(`a route tells that its thinking is late the first time it comes ${how}`, () =>
    Effect.gen(function* () {
      const step = yield* record(Session.ID.make(`ses_first_${end}`), stream, 3_900, 600)
      expect(step).toMatchObject({ times: [{ created: 600, completed: end }], thinking: undefined, late: [true] })
    }),
  )
}

for (const [how, stream, responded, reached, times] of [
  ["came after the fact", pieces, 3_900, 600, { created: 600, completed: 15_000 }],
  ["showed as it was thought", streamed, 1_190, 300, { created: 1_190, completed: 6_000 }],
] as const) {
  it.effect(`a route's first thinking, on a screen since its request went, runs on; its end says that it ${how}`, () =>
    Effect.gen(function* () {
      const step = yield* record(
        Session.ID.make(`ses_first_shown_${responded}`),
        stream,
        responded,
        reached,
        undefined,
        true,
      )
      expect(step).toMatchObject({ running: reached, times: [times] })
    }),
  )
}

it.effect("late thinking is never shortened: a request that seems to arrive after its answer changes nothing", () =>
  Effect.gen(function* () {
    const step = yield* record(Session.ID.make("ses_late_clock"), pieces, 3_900, 9_000, true)
    expect(step).toMatchObject({ times: [{ created: 3_900, completed: 15_000 }], running: 3_900 })
  }),
)

it.effect("thinking that shows as it is thought keeps its block's start, and says so of its route", () =>
  Effect.gen(function* () {
    const step = yield* record(Session.ID.make("ses_streamed"), streamed, 1_190, 300)
    expect(step).toEqual({
      times: [{ created: 1_190, completed: 6_000 }],
      thinking: undefined,
      running: 1_190,
      late: [false],
    })
  }),
)

it.effect("thinking whose text comes in one piece at its end keeps its block's start: it opened as it began", () =>
  Effect.gen(function* () {
    // Claude Opus 5.6 through CLIProxyPacer, 23 Dec 2026 (run/evidence/kpdaqaayna23/live/opus-1.json): the block opened
    // at 1,031 ms, its summary of 667 thinking tokens came with its end.
    const stream: Recorded = [
      [1_031, StreamEvent.reasoningStart({ id: "thinking" })],
      [7_480, StreamEvent.reasoningDelta({ id: "thinking", text: piece })],
      [7_489, StreamEvent.reasoningEnd({ id: "thinking" })],
      [7_490, StreamEvent.textStart({ id: "text" })],
      [7_547, StreamEvent.textEnd({ id: "text" })],
      [7_547, counted(667)],
    ]
    const step = yield* record(Session.ID.make("ses_one_piece"), stream, 1_030, 14)
    expect(step).toEqual({
      times: [{ created: 1_030, completed: 7_489 }],
      thinking: undefined,
      running: 1_030,
      late: [false],
    })
  }),
)

// It came at once after 4 s, but the busy computer took 90 ms to read it.
const slowly: Recorded = [
  [4_000, StreamEvent.reasoningStart({ id: "r" })],
  [4_060, StreamEvent.reasoningDelta({ id: "r", text: "Two and two are four." })],
  [4_090, StreamEvent.reasoningEnd({ id: "r" })],
  [4_100, counted(400)],
]

it.effect("on a route nothing is known of, thinking that only arrived after a long wait counts the wait", () =>
  Effect.gen(function* () {
    const step = yield* record(Session.ID.make("ses_slowly_unknown"), slowly, 3_990, 10)
    expect(step.times).toEqual([{ created: 10, completed: 4_090 }])
  }),
)

it.effect("a short thought after a long wait stays short on a route that shows its thinking", () =>
  Effect.gen(function* () {
    const step = yield* record(Session.ID.make("ses_slowly_shown"), slowly, 3_990, 10, false)
    expect(step.times).toEqual([{ created: 3_990, completed: 4_090 }])
  }),
)

it.effect("a step whose thinking only its count shows records when it could begin, and tells the same", () =>
  Effect.gen(function* () {
    const silent: Recorded = [
      [9_000, StreamEvent.textStart({ id: "msg_1" })],
      [9_500, StreamEvent.textEnd({ id: "msg_1" })],
      [9_501, counted(900)],
    ]
    const step = yield* record(Session.ID.make("ses_silent"), silent, 8_990, 600, true)
    expect(step).toMatchObject({ times: [], thinking: 600, late: [true] })
    expect(step.running).toBeUndefined()
  }),
)
