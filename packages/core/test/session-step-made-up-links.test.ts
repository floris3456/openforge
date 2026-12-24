import { expect } from "bun:test"
import { ai, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStep } from "@opencode/core/session/runner/step"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

// What the agent reads of a call that asked for a short link the model made up (`PacerLinks`): the result as it is, or
// the failure as it is, and then what was wrong with the link.

const it = testEffect(
  Layer.mergeAll(
    AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node]), [
      Location.node.replace(tempLocationLayer),
    ]),
    TestLLM.layer(),
    SessionContinuity.noopLayer,
  ),
)

// Put together from parts: a whole one in this file would be read, and perhaps changed, by the server on its way.
const link = "\u2039" + "url:" + "github.com/f7d4htd" + "\u203a"
const NAMED = `The short link ${link} stands for no address this chat was given`

/** Runs one step with these calls on a model of `provider`, and gives their stored states. */
const step = (
  provider: string,
  calls: ReadonlyArray<{ readonly name: string; readonly input: Record<string, unknown> }>,
  executeTool: (name: string) => Effect.Effect<Tool.NormalizedResult, Tool.Error>,
) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(Snapshot.ID.make("same")),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      languageModel({
        id: "test-model",
        provider,
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    yield* llm.push(
      TestLLM.complete(
        { reason: "tool-calls" },
        ...calls.map((call, index) => StreamEvent.toolCall({ id: `call-${index}`, ...call })),
      ),
    )
    yield* steps.attempt({
      isLocationClosed: () => false,
      sessionID,
      assistantMessageID,
      step: 1,
      agent: Agent.defaultID,
      model,
      prepared: {
        retry: () => Effect.void,
        request: ai.request({ model: model.model, prompt: "Go" }),
        options: {},
        executeTool: (call) => executeTool(call.call.name),
      },
      retry: () => Effect.succeed({ retry: false }),
      recoverContinuation: true,
      recoverOverflow: Effect.succeed(false),
      recoverSignature: Effect.succeed(false),
    })
    const [message] = yield* SessionHistory.withParts(
      db,
      yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    const data = message!.data as Extract<typeof message.data, { content: ReadonlyArray<unknown> }>
    return data.content.map((part) => (part as SessionMessage.AssistantTool).state)
  })

const text = (value: string): Tool.NormalizedResult => ({ content: [{ type: "text", text: value }] })

it.effect("a result ends with the made-up link, also one that is cut to size", () =>
  Effect.gen(function* () {
    const [short, long] = yield* step(
      "cliproxypacer",
      [
        { name: "shell", input: { command: `git ls-remote ${link}.git; true` } },
        { name: "webfetch", input: { url: link } },
      ],
      (name) => Effect.succeed(text(name === "shell" ? "fatal: no such place" : "a line of the page\n".repeat(20_000))),
    )
    expect(short).toMatchObject({
      status: "completed",
      content: [
        { type: "text", text: "fatal: no such place" },
        { type: "text", text: expect.stringContaining(NAMED) },
      ],
    })
    const content = long?.status === "completed" ? long.content : []
    expect(content.at(-1)).toEqual({ type: "text", text: expect.stringContaining(NAMED) })
    expect(JSON.stringify(content).length).toBeLessThan(80_000)
  }),
)

it.effect("so does a failure", () =>
  Effect.gen(function* () {
    const [state] = yield* step("cliproxypacer", [{ name: "webfetch", input: { url: link } }], () =>
      Effect.fail(new Tool.Error({ message: "Invalid URL" })),
    )
    expect(state).toMatchObject({
      status: "error",
      error: { message: expect.stringContaining(`Invalid URL\n\n${NAMED}`) },
    })
  }),
)

it.effect("nothing is added to a call with a full address, one that only writes the link, or on another provider", () =>
  Effect.gen(function* () {
    const done = { status: "completed", content: [{ type: "text", text: "done" }] }
    const calls = [
      { name: "webfetch", input: { url: "https://github.com/anomalyco/opencode" } },
      { name: "write", input: { path: "a.ts", content: `const link = "${link}"` } },
    ]
    const run = () => Effect.succeed(text("done"))
    expect(yield* step("cliproxypacer", calls, run)).toMatchObject([done, done])
    expect(yield* step("test", [{ name: "webfetch", input: { url: link } }], run)).toMatchObject([done])
  }),
)
