import { describe, expect } from "bun:test"
import { Flag } from "@opencode/core/flag"
import fs from "fs"
import path from "path"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Schedule, Scope } from "effect"
import type { Event } from "@opencode/schema/event"
import { AI } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestAI, TestLLM } from "@opencode/ai/testing"
import { RunnerClient } from "@opencode/runner/client"
import { RunnerPaths } from "@opencode/runner/paths"
import { RunnerServer } from "@opencode/runner/server"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { SessionContinuity } from "@opencode/core/continuity"
import { ServiceClient } from "@opencode/core/service-client"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionShell } from "@opencode/core/session/shell"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Shell } from "@opencode/core/shell"
import { ShellRunner } from "@opencode/core/shell/runner"
import { ShellSelect } from "@opencode/core/shell/select"
import { CallID, durablePhases, Tool } from "@opencode/core/tool"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { Form } from "@opencode/core/form"
import { MemoryQuestionCheck } from "@opencode/core/memory/question-check"
import { PacerModels } from "@opencode/core/pacer/models"
import { SessionOpenQuestions } from "@opencode/core/session/open-questions"
import { App } from "@opencode/core/app"
import { languageModel } from "../../ai/test/lib/model"
import { service as admission, start as turn, type Asked } from "../../runner/test/fixture/admission"
import { record, succeeded, transcript } from "./fixture/continuity"
import { offlineModels } from "./fixture/models"
import { alive, eventually, machine } from "./fixture/runner"
import { testEffect } from "./lib/effect"
import { noToolCalls, registerToolPlugin, toolIdentity } from "./lib/tool"

// Service generations over one database and one machine, whose tool runner outlives them as `openforge runner` does.
// Stopping a generation marks the stop, detaches the shells and closes its scope: what SIGTERM does to the service.

const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") })
const RESTART_NOTICE = "The server restarted while you were working."

const plugins = makeLocationNode({
  name: "test/continuity-shell-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const select = yield* ShellSelect.Service
      yield* select.transform((editor) => editor.configure("sh"))
      yield* registerToolPlugin(ShellTool.Plugin)
      yield* registerToolPlugin(QuestionTool.Plugin)
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        }),
      )
    }),
  ),
  deps: [
    Agent.node,
    Bus.node,
    Location.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Form.node,
    Permission.node,
    Session.node,
    SessionOpenQuestions.node,
    MemoryQuestionCheck.node,
    Job.node,
    PacerModels.node,
    SessionArrivals.node,
    RipgrepBinary.node,
    Shell.node,
    ShellSelect.node,
    SessionContinuity.node,
    Tool.node,
  ],
})

const fixedModel = SessionRunnerModel.node.replace(
  Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: "model",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

// In the server's order: the tool runner is released after the Session executions, which may still use it then.
const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  ShellRunner.node,
  Job.node,
  KV.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  SessionContinuity.node,
  LocationServiceMap.node,
])

const harness = testEffect(Layer.mergeAll(AppNodeBuilder.build(Database.node), TestLLM.layer()))
// Windows has no tool runner: its commands run in the service and end with it.
const it = { live: process.platform === "win32" ? harness.live.skip : harness.live }

type Host = Effect.Success<typeof machine>

/**
 * Starts a service generation; `stop` is its SIGTERM. A `separate` runner is a process of its own, so it can die. A
 * `version` other than the first one's is a new release, with a runner of its own.
 */
const start = (
  host: Host,
  options: {
    readonly paused?: boolean
    readonly separate?: boolean
    readonly version?: string
    readonly launch?: ShellRunner.Options["launch"]
    /** Experiments switched on, as `OPENCODE_FLAGS` names them. */
    readonly flags?: string
  } = {},
) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const llm = yield* TestLLM.Test
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Layer.succeed(Database.Service, database)),
        LayerNodePlatform.aiClient.replace(ServiceClient.llm(Layer.succeed(AI.Service, TestAI.make(llm)))),
        SessionContinuity.node.replace(SessionContinuity.configured({ paused: options.paused })),
        ShellRunner.node.replace(
          ShellRunner.configured({
            launch: options.launch ?? (options.separate ? host.launchSeparate : host.launch),
          }),
        ),
        App.node.replace(App.configured({ version: options.version ?? "test" })),
        // The machine's folders: the runner's, and the shell files it keeps.
        Global.node.replace(host.global),
        PluginSupervisor.node.replace(plugins),
        offlineModels,
        fixedModel,
      ]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, options.flags))),
      scope,
    )
    const events = yield* record(Context.get(context, Bus.Service)).pipe(Scope.provide(scope))
    const continuity = Context.get(context, SessionContinuity.Service)
    const restart = Context.get(context, SessionRestart.Service)
    // As the server does: the restart sweep runs once the gate is open.
    const sweep = yield* continuity.awaitOpen.pipe(
      Effect.andThen(restart.resumeSuspendedSessions),
      Effect.forkIn(scope),
    )
    const locations = Context.get(context, LocationServiceMap.Service)
    return {
      events,
      of: events.of,
      form: (location: Location.Ref) => Form.Service.use(Effect.succeed).pipe(Effect.provide(locations.get(location))),
      bus: Context.get(context, Bus.Service),
      continuity,
      /** Settles once the restart sweep has picked up what the previous generation left. */
      recovered: Fiber.join(sweep),
      sessions: Context.get(context, Session.Service),
      jobs: Context.get(context, Job.Service),
      /** The shell tool's phases in a chat's Location, as a durable call runs them. */
      shellPhases: (location: Location.Ref) =>
        Tool.Service.use((tools) => tools.list()).pipe(
          Effect.map((tools) => durablePhases(tools.find((tool) => tool.id === "shell")!.execute)!),
          Effect.provide(locations.get(location)),
        ),
      kv: Context.get(context, KV.Service),
      // The server marks the stop and leaves its shells to the runner before anything closes.
      stop: continuity.stop.pipe(
        Effect.andThen(Context.get(context, ShellRunner.Service).detach),
        Effect.andThen(Scope.close(scope, Exit.void)),
      ),
    }
  })

type Generation = Effect.Success<ReturnType<typeof start>>

/** A command that counts its runs, then waits for the test before it prints `done`. */
const gated = (directory: string) => {
  const runs = path.join(directory, "runs")
  const release = path.join(directory, "release")
  return {
    command: `echo run >> '${runs}'; while [ ! -e '${release}' ]; do sleep 0.02; done; echo done`,
    runs: () => (fs.existsSync(runs) ? fs.readFileSync(runs, "utf8").split("\n").filter(Boolean).length : 0),
    release: () => fs.writeFileSync(release, ""),
  }
}

/** A chat in a folder of its own, or in `directory`'s Location. */
const setup = Effect.fnUntraced(function* (host: Host, generation: Generation, directory?: string) {
  const folder = directory ?? path.join(host.project, crypto.randomUUID())
  if (!directory) fs.mkdirSync(folder)
  const session = yield* generation.sessions.create({
    location: Location.Ref.make({ directory: AbsolutePath.make(folder) }),
    model,
    title: "continuity shell",
  })
  return { session, directory: folder, command: gated(folder) }
})

/** `count` `!` commands of a chat of its own in `directory`'s Location, each run to its end. */
const endedCommands = Effect.fnUntraced(function* (generation: Generation, directory: string, count: number) {
  const session = yield* generation.sessions.create({
    location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
    model,
    title: "neighbour",
  })
  yield* Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    (index) => generation.sessions.shell({ sessionID: session.id, command: `echo ${index}` }),
    { discard: true },
  )
})

/**
 * An older release's service that ran 25 commands in `directory`'s Location and stopped, leaving its runner alive for
 * a command still running elsewhere; `release` ends that one.
 */
const olderRunner = Effect.fnUntraced(function* (host: Host, directory: string) {
  const older = yield* start(host, { version: "older" })
  const keeper = yield* setup(host, older)
  const running = yield* older.sessions
    .shell({ sessionID: keeper.session.id, command: keeper.command.command })
    .pipe(Effect.forkChild({ startImmediately: true }))
  yield* eventually(() => keeper.command.runs() === 1, "the older runner's running command")
  yield* older.events.waitFor(SessionEvent.Shell.Started)
  yield* endedCommands(older, directory, 25)
  yield* older.stop
  yield* Fiber.interrupt(running)
  return keeper.command
})

/** The model calls the shell tool once, then answers. */
const shellTool = (llm: TestLLM.TestInterface, command: string) =>
  llm.push(TestLLM.toolCall("call_shell", "shell", { command }), TestLLM.text("all done", "t1"))

/** The shell calls of a Session, as the model saw them. */
const shellCalls = (generation: Generation, sessionID: Session.ID) =>
  generation.sessions
    .messages({ sessionID })
    .pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) => (part.type === "tool" && part.name === "shell" ? [part.state] : []))
            : [],
        ),
      ),
    )

/** Resolves once the Session's execution has succeeded `count` times in this generation. */
const succeededTimes = (generation: Generation, sessionID: Session.ID, count: number) =>
  generation.events.waitFor(
    SessionEvent.Execution.Succeeded,
    () =>
      generation.of(SessionEvent.Execution.Succeeded).filter((event) => event.data.sessionID === sessionID).length >=
      count,
  )

const created = (generation: Generation) => generation.of(Shell.Event.Created).map((event) => event.data.info)

describe("a foreground shell tool call across a stop", () => {
  for (const paused of [true, false])
    it.live(
      paused
        ? "after a rested stop it gets its command's real result, which ran once, with the same model requests and no restart notice"
        : "after a stop without a pause (the crash path) it still gets its command's result, with the restart notice",
      () =>
        Effect.gen(function* () {
          const llm = yield* TestLLM.Test
          const host = yield* machine
          const first = yield* start(host)
          const chat = yield* setup(host, first)
          yield* shellTool(llm, chat.command.command)
          yield* first.sessions.prompt({ sessionID: chat.session.id, text: "run it" })
          yield* eventually(() => chat.command.runs() === 1, "the command's start")
          // The command can print before the service has heard that it started.
          const pid = (yield* first.events.waitFor(Shell.Event.Created)).data.info.pid ?? 0

          if (paused) {
            const result = yield* first.continuity.pause()
            expect(result).toEqual({ paused: true, rested: [chat.session.id] })
          }
          yield* first.stop
          expect(pid).toBeGreaterThan(0)
          expect(alive(pid)).toBe(true)

          const second = yield* start(host, { paused })
          if (paused) yield* second.continuity.resume
          yield* second.recovered
          expect(chat.command.runs()).toBe(1)
          chat.command.release()
          yield* succeeded(second.events, chat.session.id)

          expect(chat.command.runs()).toBe(1)
          expect(yield* shellCalls(second, chat.session.id)).toMatchObject([
            { status: "completed", content: [{ type: "text", text: "done\n" }] },
          ])
          const text = yield* transcript(second.sessions, chat.session.id)
          expect(text).toContain("all done")
          // The same requests as without the stop: the call, then the step after its result.
          expect((yield* llm.requests()).length).toBe(2)
          if (paused) expect(text).not.toContain(RESTART_NOTICE)
          else expect(text).toContain(RESTART_NOTICE)
          expect(created(second)).toEqual([])
        }),
      { timeout: 30_000 },
    )

  // As in a release switch: the service is paused and stopped, the command ends while no service runs, and the next
  // release's service starts paused and is resumed. The runners it adopts may also list commands of the chat's Location
  // that ended before: none (its runner has closed), ones started after it in its own runner, or those of an older
  // release's runner that a command still running keeps (theorysnap, 2026-11-25: three such, 256 ended commands each).
  for (const others of ["none", "later", "older runner"] as const)
    it.live(
      `one whose command ends while no service runs gets its real result in the next release, beside ${others === "none" ? "no other command" : others === "later" ? "25 later commands that ended" : "an older runner's 25 ended commands"}`,
      () =>
        Effect.gen(function* () {
          const llm = yield* TestLLM.Test
          const host = yield* machine
          const directory = path.join(host.project, crypto.randomUUID())
          fs.mkdirSync(directory)
          const keeper = others === "older runner" ? yield* olderRunner(host, directory) : undefined
          const first = yield* start(host)
          const chat = yield* setup(host, first, directory)
          const command = `${chat.command.command}; exit 3`
          yield* shellTool(llm, command)
          yield* first.sessions.prompt({ sessionID: chat.session.id, text: "run it" })
          yield* eventually(() => chat.command.runs() === 1, "the command's start")
          const info = (yield* first.events.waitFor(
            Shell.Event.Created,
            (event) => event.data.info.command === command,
          )).data.info
          if (others === "later") yield* endedCommands(first, directory, 25)

          expect(yield* first.continuity.pause()).toMatchObject({ paused: true })
          yield* first.stop
          chat.command.release()
          yield* eventually(() => fs.existsSync(RunnerPaths.exit(info.file)), "the command's exit file")
          if (others === "none") yield* Effect.promise(() => Promise.all(host.runners.map((item) => item.closed)))

          const second = yield* start(host, { paused: true, version: "next" })
          yield* second.continuity.resume
          yield* second.recovered
          yield* succeeded(second.events, chat.session.id)
          keeper?.release()

          expect(chat.command.runs()).toBe(1)
          expect(yield* shellCalls(second, chat.session.id)).toMatchObject([
            {
              status: "completed",
              content: [
                { type: "text", text: "done\n" },
                { type: "text", text: "Exit code: 3" },
              ],
              metadata: { exit: 3 },
            },
          ])
          expect(created(second)).toEqual([])
        }),
      { timeout: 30_000 },
    )

  it.live("a user interrupt of the turn still ends the command", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const host = yield* machine
      const first = yield* start(host)
      const chat = yield* setup(host, first)
      yield* shellTool(llm, chat.command.command)
      yield* first.sessions.prompt({ sessionID: chat.session.id, text: "run it" })
      yield* eventually(() => chat.command.runs() === 1, "the command's start")
      const pid = (yield* first.events.waitFor(Shell.Event.Created)).data.info.pid ?? 0
      expect(alive(pid)).toBe(true)
      yield* first.sessions.interrupt(chat.session.id)
      yield* eventually(() => !alive(pid), "the command's end")
    }),
  )
})

// Upstream's `subagent_join`: a command marked persistent runs on past the call and the turn that started it.
describe("a persistent command across a stop", () => {
  const flags = "subagent_join"

  it.live("keeps running, has its job again after the restart, and reports once when it ends", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const host = yield* machine
      const first = yield* start(host, { flags })
      const chat = yield* setup(host, first)
      yield* llm.push(
        TestLLM.toolCall("call_shell", "shell", { command: chat.command.command, persistent: true }),
        TestLLM.text("started it", "t1"),
      )
      yield* first.sessions.prompt({ sessionID: chat.session.id, text: "start the server" })
      yield* succeeded(first.events, chat.session.id)
      yield* eventually(() => chat.command.runs() === 1, "the command's start")
      const info = (yield* first.events.waitFor(Shell.Event.Created)).data.info
      yield* first.stop
      expect(alive(info.pid ?? 0)).toBe(true)

      const second = yield* start(host, { flags })
      yield* second.recovered
      expect(yield* second.jobs.get(info.id)).toMatchObject({ status: "running", metadata: { persistent: true } })
      yield* llm.push(TestLLM.text("it ended", "t2"))
      chat.command.release()
      yield* succeeded(second.events, chat.session.id)

      expect(chat.command.runs()).toBe(1)
      const text = yield* transcript(second.sessions, chat.session.id)
      // The transcript is JSON, its quotes escaped.
      const told = JSON.stringify(`<background-result kind="shell" id="${info.id}"`).slice(1, -1)
      expect(text.split(told).length - 1).toBe(1)
      expect(text).toContain("it ended")
    }),
  )

  it.live("answers a call that is waited on again with its handle, before the restart's own sweep takes it up", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const first = yield* start(host, { flags })
      const chat = yield* setup(host, first)
      const context: Tool.Context = {
        sessionID: chat.session.id,
        ...toolIdentity,
        id: CallID.make("call_persistent"),
        progress: () => Effect.void,
        tool: noToolCalls,
      }
      const data = yield* (yield* first.shellPhases(chat.session.location)).start(
        { command: chat.command.command, persistent: true },
        context,
      )
      yield* eventually(() => chat.command.runs() === 1, "the command's start")
      const id = (yield* first.events.waitFor(Shell.Event.Created)).data.info.id
      yield* first.stop

      // Paused, so the sweep waits.
      const second = yield* start(host, { flags, paused: true })
      const phases = yield* second.shellPhases(chat.session.location)
      expect((yield* phases.wait(data, context)).output).toMatchObject({ shellID: id, pid: expect.any(Number) })
      expect((yield* second.jobs.pendingBackground).filter((item) => item.id === id)).toMatchObject([
        { recovery: { kind: "shell", persistent: true } },
      ])
      yield* second.continuity.resume
      yield* second.recovered
      expect((yield* second.jobs.backgroundJobs).filter((item) => item.id === id)).toMatchObject([{ persistent: true }])
      expect(chat.command.runs()).toBe(1)
      chat.command.release()
    }),
  )
})

// Questions don't block (the workspace's spec docs/specs/questions-dont-block.md, section 4), with a background command.
describe("a question while the chat's background command runs", () => {
  it.live(
    "returns without an answer when the command ends; the next step sees its result, and the answer reaches the idle chat as a message",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test
        const host = yield* machine
        const generation = yield* start(host)
        const chat = yield* setup(host, generation)
        const question = {
          questions: [{ question: "Continue?", header: "Continue", options: [{ label: "Yes", description: "Go on" }] }],
        }
        yield* llm.push(
          TestLLM.toolCall("call_shell", "shell", { command: chat.command.command, background: true }),
          TestLLM.toolCall("call_question", "question", question),
          TestLLM.text("went on", "t3"),
          TestLLM.text("read the answer", "t4"),
        )
        yield* generation.sessions.prompt({ sessionID: chat.session.id, text: "run it, then ask" })
        const asked = yield* generation.events.waitFor(Form.Event.Created)
        yield* eventually(() => chat.command.runs() === 1, "the command's start")
        expect((yield* llm.requests()).length).toBe(2)

        chat.command.release()
        yield* succeeded(generation.events, chat.session.id)
        const requests = (yield* llm.requests()).map((request) => JSON.stringify(request))
        expect(requests).toHaveLength(3)
        expect(requests[2]).toContain("No answer yet: the result of background command")
        expect(requests[2]).toContain("arrived while your question waited")
        expect(requests[2]).toContain('state=\\"completed\\"')
        const form = yield* generation.form(chat.session.location)
        expect((yield* form.list({ sessionID: chat.session.id })).map((item) => item.id)).toEqual([asked.data.form.id])
        expect(generation.of(Form.Event.Created)).toHaveLength(1)

        yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } })
        yield* generation.events.waitFor(
          SessionEvent.Execution.Succeeded,
          (event) =>
            event.data.sessionID === chat.session.id &&
            generation.of(SessionEvent.Execution.Succeeded).filter((item) => item.data.sessionID === chat.session.id)
              .length === 2,
        )
        const after = (yield* llm.requests()).map((request) => JSON.stringify(request))
        expect(after).toHaveLength(4)
        expect(after[3]).toContain('The person answered your question \\"Continue?\\": Yes')
      }),
    { timeout: 30_000 },
  )
})

// Messages reach busy agents (the workspace's spec docs/specs/messages-reach-busy-agents.md, section 3).
describe("a message during a foreground command across a stop", () => {
  it.live(
    "one the first service left waiting moves the command in the next, which reports its end once",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test
        const host = yield* machine
        const first = yield* start(host)
        const chat = yield* setup(host, first)
        yield* llm.push(
          TestLLM.toolCall("call_shell", "shell", { command: `${chat.command.command}; exit 3` }),
          TestLLM.text("heard it", "t1"),
          TestLLM.text("read the end", "t2"),
        )
        yield* first.sessions.prompt({ sessionID: chat.session.id, text: "run it" })
        yield* eventually(() => chat.command.runs() === 1, "the command's start")
        yield* first.events.waitFor(Shell.Event.Created)
        yield* first.sessions.prompt({ sessionID: chat.session.id, text: "hear me" })
        expect(yield* first.continuity.pause()).toMatchObject({ paused: true })
        yield* first.stop

        const second = yield* start(host, { paused: true, version: "next" })
        yield* second.continuity.resume
        yield* second.recovered
        yield* succeeded(second.events, chat.session.id)
        const heard = (yield* llm.requests()).map((request) => JSON.stringify(request))
        expect(heard).toHaveLength(2)
        expect(heard[1]).toContain("A message for you arrived while it ran")
        expect(heard[1]).toContain("hear me")
        expect(chat.command.runs()).toBe(1)

        chat.command.release()
        yield* succeededTimes(second, chat.session.id, 2)
        const requests = (yield* llm.requests()).map((request) => JSON.stringify(request))
        expect(requests).toHaveLength(3)
        expect(requests[2]!.split("Exit code: 3")).toHaveLength(2)
      }),
    { timeout: 30_000 },
  )

  it.live(
    "a command that moved before the stop is reported by the next service, with its own exit code",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test
        const host = yield* machine
        const first = yield* start(host)
        const chat = yield* setup(host, first)
        yield* llm.push(
          TestLLM.toolCall("call_shell", "shell", { command: `${chat.command.command}; exit 3` }),
          TestLLM.text("heard it", "t1"),
        )
        yield* first.sessions.prompt({ sessionID: chat.session.id, text: "run it" })
        yield* eventually(() => chat.command.runs() === 1, "the command's start")
        yield* first.sessions.prompt({ sessionID: chat.session.id, text: "hear me" })
        yield* succeeded(first.events, chat.session.id)
        yield* first.stop

        const second = yield* start(host)
        yield* second.recovered
        chat.command.release()
        yield* second.events.waitFor(
          SessionEvent.InboxEnqueued,
          (event) => event.data.item.type === "synthetic" && event.data.item.payload.metadata?.source === "shell",
        )
        const notices = second
          .of(SessionEvent.InboxEnqueued)
          .flatMap((event) => (event.data.item.type === "synthetic" ? [event.data.item.payload] : []))
        expect(notices).toMatchObject([{ metadata: { source: "shell", state: "completed", exit: 3 } }])
        expect(notices[0]!.text).toContain("done")
        expect(chat.command.runs()).toBe(1)
      }),
    { timeout: 30_000 },
  )
})

// Section 5 there: nothing is lost, a command's place in the line of an admission service included.
it.live(
  "a message moves a command that waits for its turn: it keeps its place, also when the service that gives it restarts",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const host = yield* machine
      const socket = path.join(host.tmp, "admission.sock")
      const asked: Asked[] = []
      const before = yield* Effect.promise(() =>
        admission(socket, {
          onAsk: (item) => {
            asked.push(item)
            item.reply({ op: "wait", job: 7, why: "cores", ahead: 3 })
          },
        }),
      )
      const generation = yield* start(host, {
        launch: (directory) =>
          Effect.promise(() =>
            RunnerServer.serve({
              directory,
              version: path.basename(directory),
              grace: 200,
              admission: { answer: 30_000, placed: 30_000, back: 30_000 },
            }).then((runner) => void host.runners.push(runner)),
          ),
      })
      const folder = path.join(host.project, "admitted")
      fs.mkdirSync(folder)
      fs.writeFileSync(path.join(folder, "opencode.json"), JSON.stringify({ admission: { socket } }))
      const chat = yield* setup(host, generation, folder)
      const limit = 4_000
      yield* llm.push(
        TestLLM.toolCall("call_shell", "shell", { command: `${chat.command.command}; exit 3`, timeout: limit }),
        TestLLM.text("heard it", "t1"),
        TestLLM.text("read the end", "t2"),
      )
      const began = Date.now()
      yield* generation.sessions.prompt({ sessionID: chat.session.id, text: "run it" })
      yield* eventually(() => asked.length === 1, "the command's ask")
      yield* generation.sessions.prompt({ sessionID: chat.session.id, text: "hear me" })
      yield* succeeded(generation.events, chat.session.id)
      expect(JSON.stringify((yield* llm.requests())[1])).toContain("A message for you arrived while it ran")

      // Past its limit too, which said how long to wait for it in the foreground.
      yield* Effect.sleep(Math.max(0, began + limit + 500 - Date.now()))
      expect(chat.command.runs()).toBe(0)
      expect(before.heard.map((request) => request.op)).toEqual(["ask"])

      const back: Array<(value: object) => void> = []
      yield* Effect.promise(() => before.stop())
      const after = yield* Effect.promise(() =>
        admission(socket, { onAsk: () => {}, onResume: (_job, reply) => back.push(reply) > 0 }),
      )
      yield* Effect.addFinalizer(() => Effect.promise(() => after.stop()))
      yield* eventually(() => back.length === 1, "the command taking its job back")
      expect(chat.command.runs()).toBe(0)
      back[0]!(turn(7))
      yield* eventually(() => chat.command.runs() === 1, "the command's start")
      chat.command.release()
      yield* succeededTimes(generation, chat.session.id, 2)
      const requests = (yield* llm.requests()).map((request) => JSON.stringify(request))
      expect(requests).toHaveLength(3)
      expect(requests[2]!.split("Exit code: 3")).toHaveLength(2)
      expect(after.heard.filter((request) => request.op !== "closed")).toMatchObject([
        { op: "resume", job: 7 },
        { op: "place", job: 7 },
        { op: "end", job: 7, exit: 3 },
      ])
    }),
  { timeout: 30_000 },
)

describe("a `!` command across a stop", () => {
  for (const finished of [false, true])
    it.live(
      finished
        ? "one that finished while no service ran is reported by the next one, once"
        : "one still running is reported by the next service when it ends, once",
      () =>
        Effect.gen(function* () {
          const host = yield* machine
          const first = yield* start(host)
          const chat = yield* setup(host, first)
          const running = yield* first.sessions
            .shell({ sessionID: chat.session.id, command: chat.command.command })
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* eventually(() => chat.command.runs() === 1, "the command's start")
          // The command runs before the service has recorded it; a stop in between is the next test's.
          yield* first.events.waitFor(SessionEvent.Shell.Started)
          yield* first.stop
          yield* Fiber.interrupt(running)
          const started = first.of(SessionEvent.Shell.Started).map((event) => event.data.shell.id)
          expect(started).toHaveLength(1)
          expect(first.of(SessionEvent.Shell.Ended)).toEqual([])
          if (finished) {
            chat.command.release()
            const file = created(first)[0]?.file ?? ""
            yield* eventually(() => fs.existsSync(RunnerPaths.exit(file)), "the command's exit file")
          }

          const second = yield* start(host)
          if (!finished) {
            yield* second.recovered
            expect(second.of(SessionEvent.Shell.Ended)).toEqual([])
            chat.command.release()
          }
          yield* noticed(second, chat.session.id)
          const notices = yield* reported(second, chat.session.id)
          expect(notices).toHaveLength(1)
          expect(notices[0]).toContain("The following shell command was executed by the user")
          expect(notices[0]).toContain("done")
          yield* forgotten(second, started[0])
          const messages = yield* second.sessions.messages({ sessionID: chat.session.id })
          expect(messages.filter((message) => message.type === "shell")).toMatchObject([
            { shellID: started[0], status: "exited", exit: 0 },
          ])
          yield* second.stop

          // Reported: a later service does not report it again.
          const third = yield* start(host)
          yield* third.recovered
          expect(third.of(SessionEvent.Shell.Ended)).toEqual([])
          expect(yield* reported(third, chat.session.id)).toHaveLength(1)
          expect(chat.command.runs()).toBe(1)
        }),
      { timeout: 30_000 },
    )

  it.live(
    "one a stop catches between its start and its record is recorded first, and reported by the next service, once",
    () =>
      Effect.gen(function* () {
        const host = yield* machine
        const first = yield* start(host)
        const chat = yield* setup(host, first)
        const caught = yield* Deferred.make<void>()
        // Unlike the recording, which ends as the stop begins, a listener sees what the service publishes while it
        // stops. Listeners run inline: the runner's announcement of the command holds its start there, after the
        // command runs and before the service records it, until the stop interrupts it.
        const published: Event.Payload[] = []
        yield* first.bus.listen((event) => {
          published.push(event)
          if (event.type !== Shell.Event.Created.type) return Effect.void
          return Deferred.succeed(caught, undefined).pipe(
            Effect.andThen(Effect.interruptible(Effect.never)),
            Effect.exit,
            Effect.asVoid,
          )
        })
        const running = yield* first.sessions
          .shell({ sessionID: chat.session.id, command: chat.command.command })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(caught)
        yield* first.stop
        yield* Fiber.interrupt(running)
        const started = published
          .filter(
            (event): event is Event.Payload<typeof SessionEvent.Shell.Started> =>
              event.type === SessionEvent.Shell.Started.type,
          )
          .map((event) => event.data.shell.id)
        expect(started).toHaveLength(1)

        const second = yield* start(host)
        yield* second.recovered
        chat.command.release()
        yield* noticed(second, chat.session.id)
        expect(yield* reported(second, chat.session.id)).toHaveLength(1)
        const messages = yield* second.sessions.messages({ sessionID: chat.session.id })
        expect(messages.filter((message) => message.type === "shell")).toMatchObject([
          { shellID: started[0], status: "exited", exit: 0 },
        ])
        expect(chat.command.runs()).toBe(1)
      }),
    { timeout: 30_000 },
  )

  // As a client resends it when the connection dropped as the old service stopped.
  it.live(
    "the same command sent again with its id after the stop is not run again, and reported once",
    () =>
      Effect.gen(function* () {
        const host = yield* machine
        const first = yield* start(host)
        const chat = yield* setup(host, first)
        const id = SessionMessage.ID.create()
        const running = yield* first.sessions
          .shell({ sessionID: chat.session.id, id, command: chat.command.command })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* eventually(() => chat.command.runs() === 1, "the command's start")
        yield* first.stop
        yield* Fiber.interrupt(running)

        const second = yield* start(host)
        // Returns at once: the command is the one the runner still runs.
        yield* second.sessions.shell({ sessionID: chat.session.id, id, command: chat.command.command })
        expect(second.of(SessionEvent.Shell.Started)).toEqual([])
        chat.command.release()
        yield* noticed(second, chat.session.id)
        expect(chat.command.runs()).toBe(1)
        expect(yield* reported(second, chat.session.id)).toHaveLength(1)
        const messages = yield* second.sessions.messages({ sessionID: chat.session.id })
        expect(messages.filter((message) => message.type === "shell")).toMatchObject([{ id, status: "exited" }])
      }),
    { timeout: 30_000 },
  )
})

describe("a `!` command whose tool runner dies", () => {
  it.live(
    "is reported to the model as failed, with why, not as cancelled",
    () =>
      Effect.gen(function* () {
        const host = yield* machine
        const generation = yield* start(host, { separate: true })
        const chat = yield* setup(host, generation)
        // A test that fails before it kills the runner stops the command's group, so the runner exits after it.
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            const pid = created(generation)[0]?.pid
            if (pid !== undefined && alive(pid)) process.kill(-pid, "SIGKILL")
          }),
        )
        yield* generation.sessions
          .shell({ sessionID: chat.session.id, command: chat.command.command })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* eventually(() => chat.command.runs() === 1, "the command's start")
        const runner = yield* RunnerClient.connect(RunnerPaths.directory(host.state, "test")).pipe(Effect.scoped)
        process.kill(runner.pid, "SIGKILL")

        yield* noticed(generation, chat.session.id)
        const notices = yield* reported(generation, chat.session.id)
        expect(notices).toHaveLength(1)
        expect(notices[0]).toContain('state="error"')
        expect(notices[0]).toContain("Failed: the tool runner stopped unexpectedly")
        expect(notices[0]).not.toContain("Cancelled")
      }),
    { timeout: 30_000 },
  )
})

/** Resolves once a reported `!` command's record is gone; it goes just after its notice, and no event marks it. */
const forgotten = (generation: Generation, id: Shell.ID) =>
  generation.kv.get(SessionShell.key(id)).pipe(
    Effect.flatMap((record) => (record === undefined ? Effect.void : Effect.fail("the command's record is kept"))),
    Effect.retry(Schedule.spaced("20 millis")),
    Effect.timeout("10 seconds"),
  )

/** Resolves once a shell notice reaches the Session's inbox. */
const noticed = (generation: Generation, sessionID: Session.ID) =>
  generation.events.waitFor(
    SessionEvent.InboxEnqueued,
    (event) =>
      event.data.sessionID === sessionID &&
      event.data.item.type === "synthetic" &&
      event.data.item.payload.metadata?.source === "shell",
  )

const reported = (generation: Generation, sessionID: Session.ID) =>
  generation.sessions
    .inbox(sessionID)
    .pipe(
      Effect.map((items) =>
        items.flatMap((item) =>
          item.type === "synthetic" && item.payload.metadata?.source === "shell" ? [item.payload.text] : [],
        ),
      ),
    )
