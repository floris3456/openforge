import { afterAll, beforeAll, describe, expect } from "bun:test"
import path from "node:path"
import { Context, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePersistentPty } from "@opencode/core/machine/persistent-pty"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachineShell } from "@opencode/core/machine/shell"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Provider } from "@opencode/core/provider"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"

// Spec, sections 3 and 8: a whole chat turn in a folder on a machine, as the TUI starts one: the prompt is delivered,
// the model's tool calls act on the machine, its answer arrives, and the Location's event feed (the TUI's) carries it.

let machine: TestMachine.TestMachine | undefined
let worker = ""
let rg: string | undefined
let scratch: Awaited<ReturnType<typeof tmpdir>> | undefined

beforeAll(async () => {
  if (!TestMachine.available) return
  machine = await TestMachine.start()
  scratch = await tmpdir()
  worker = await TestMachine.workerScript(scratch.path)
  rg = await TestMachine.ripgrep()
  await machine.sh(
    [
      "set -e",
      "mkdir -p /tmp/chat/src",
      "cd /tmp/chat",
      "git init -q",
      "printf '# Box rules\\nStart with On the box.\\n' > AGENTS.md",
      "printf 'print(\"hello\")\\n' > src/greet.py",
      "git add -A",
      "git -c user.name=t -c user.email=t@example.com commit -qm init",
    ].join("\n"),
  )
}, 120_000)

afterAll(async () => {
  await machine?.stop()
  await scratch?.[Symbol.asyncDispose]()
})

const llm = TestLLM.testLayer({ fallback: TestLLM.text("On the box: done", "done") })

const services = (global: Layer.Layer<Global.Service> = tempGlobalLayer, database?: string) =>
  Layer.merge(
    llm,
    AppNodeBuilder.build(
      LayerNode.group([
        Bus.node,
        Session.node,
        LocationServiceMap.node,
        Machines.node,
        MachineCommand.node,
        MachineShell.node,
        MachinePlace.node,
        PersistentPty.node,
      ]),
      [
        Global.node.replace(global),
        ...(database ? [Database.node.replace(Database.configured({ path: database }))] : []),
        // As the server has it: a chat's terminals run where the chat works.
        PersistentPty.node.replace(MachinePersistentPty.node),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: true })),
        LayerNodePlatform.llmClient.replace(llm),
        Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: () =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  LanguageModel.make({ id: "box", provider: "test", route: OpenAIChat.route }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
        MachineCommand.node.replace(
          MachineCommand.configured({ worker: { file: worker, version: "test-1" }, wait: "40 seconds" }),
        ),
        ...(rg
          ? [
              RipgrepBinary.node.replace(
                Layer.succeed(RipgrepBinary.Service, RipgrepBinary.Service.of({ filepath: Effect.succeed(rg) })),
              ),
            ]
          : []),
      ],
    ),
  )

describe.skipIf(!TestMachine.available)("a chat turn in a folder on a machine", () => {
  it.live(
    "delivers the prompt, runs the model's tools there and gets its answer",
    () =>
      Effect.gen(function* () {
        const machines = yield* Machines.Service
        const commands = yield* MachineCommand.Service
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const locations = yield* LocationServiceMap.Service
        const test = yield* TestLLM.Test
        const id = yield* machines.add("box")
        yield* commands.set(id, machine!.command)
        yield* test.push(
          TestLLM.toolCall("call-shell", "shell", { command: "hostname; pwd" }),
          TestLLM.toolCall("call-read", "read", { path: "src/greet.py" }),
          TestLLM.text("On the box: done", "done"),
        )
        const session = yield* sessions.create({
          location: { directory: AbsolutePath.make("box:/tmp/chat") },
          // Titled, so no title request takes one of the model's scripted answers.
          title: "Look around",
          agent: Agent.ID.make("build"),
          model: Model.Ref.make({ id: Model.ID.make("box"), providerID: Provider.ID.make("test") }),
        })
        // What the TUI's feed for `box:/tmp/chat` gets: the chat's events, and the Location's own with its machine.
        const ref = Location.Ref.make({ directory: AbsolutePath.make("box:/tmp/chat") })
        const feed = yield* bus.subscribe().pipe(
          Stream.takeUntil((event) => event.type === "session.execution.succeeded"),
          Stream.runCollect,
          Effect.provide(locations.get(ref)),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Look around" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        const tools = (yield* sessions.context(session.id))
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .flatMap((item) => (item.type === "tool" ? [item] : []))
        const text = (callID: string) => {
          const part = tools.find((item) => item.id === callID)
          if (part?.state.status !== "completed") throw new Error(`${callID} did not complete: ${JSON.stringify(part)}`)
          return JSON.stringify(part.state.content)
        }
        expect(text("call-shell")).toContain(machine!.name)
        expect(text("call-shell")).toContain("/tmp/chat")
        expect(text("call-read")).toContain("hello")
        const instructions = JSON.stringify((yield* test.requests())[0])
        expect(instructions).toContain("Start with On the box.")
        const events = yield* Fiber.join(feed).pipe(Effect.timeout("20 seconds"))
        expect(events.map((event) => event.type)).toContain("session.execution.succeeded")
        expect(
          events
            .flatMap((event) => (event.location ? [event.location.directory] : []))
            .every((dir) => dir === ref.directory),
        ).toBe(true)
      }).pipe(Effect.provide(services())),
    180_000,
  )
})

/** Waits up to 20 seconds for `check` to hold. */
const eventually = <E>(check: Effect.Effect<boolean, E>, what: string) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 20_000
    while (!(yield* check)) {
      if (Date.now() > deadline) return yield* Effect.die(new Error(`no ${what}`))
      yield* Effect.sleep("100 millis")
    }
  })

describe.skipIf(!TestMachine.available)("a terminal of a chat on a machine", () => {
  it.live(
    "runs there, and keeps running through a dropped link and a service restart",
    () =>
      Effect.gen(function* () {
        // Two services, one after the other, on the same database and folders: a restart.
        const home = yield* Effect.acquireRelease(
          Effect.promise(() => tmpdir()),
          (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
        )
        const global = Global.layerWith({
          data: path.join(home.path, "data"),
          cache: path.join(home.path, "cache"),
          config: path.join(home.path, "config"),
          state: path.join(home.path, "state"),
          tmp: path.join(home.path, "tmp"),
          bin: path.join(home.path, "cache", "bin"),
          log: path.join(home.path, "data", "log"),
          repos: path.join(home.path, "data", "repos"),
        })
        const database = path.join(home.path, "openforge.db")
        const first = yield* Scope.make()
        const before = yield* Layer.buildWithScope(services(global, database), first)
        const machines = Context.get(before, Machines.Service)
        const commands = Context.get(before, MachineCommand.Service)
        const id = yield* machines.add("box")
        yield* commands.set(id, machine!.command)
        const session = yield* Context.get(before, Session.Service).create({
          location: { directory: AbsolutePath.make("box:/tmp/chat") },
          title: "Terminal",
          agent: Agent.ID.make("build"),
          model: Model.Ref.make({ id: Model.ID.make("box"), providerID: Provider.ID.make("test") }),
        })

        // The TUI's request: the chat's folder as it knows it, the default shell.
        const pty = Context.get(before, PersistentPty.Service)
        const terminal = yield* pty.create(session.id, {
          args: [],
          cwd: "box:/tmp/chat",
          title: "Terminal",
          env: {},
        })
        expect(terminal.id).toMatch(/^pty_persistent_box_\d+$/)
        expect(terminal.cwd).toBe("box:/tmp/chat")
        expect((yield* pty.list(session.id)).map((listed) => listed.id)).toEqual([terminal.id])

        // Attached as the TUI attaches, what it types runs on the machine.
        const output: Uint8Array[] = []
        const seen = () => Buffer.concat(output).toString("utf8")
        let ended = 0
        const attachment = yield* pty.attach(terminal.id, {
          cursor: 0,
          attachmentID: "tui",
          role: "controller",
          onEvent: (event) => {
            if (event.type === "output") output.push(event.data)
          },
          onEnd: () => void ended++,
        })
        attachment.activate()
        yield* pty.write(terminal.id, "echo on-$(hostname) in $(pwd)\n", "tui")
        yield* eventually(
          Effect.sync(() => seen().includes(`on-${machine!.name} in /tmp/chat`)),
          "output from the machine",
        )
        expect(yield* Effect.promise(() => machine!.sh("ps -eo args"))).toContain("opencode-pty daemon")

        // The link drops while a command prints: the attachment lasts, and once the link is back it gets what was
        // printed meanwhile and what is typed after, as the TUI's pane would.
        yield* pty.write(terminal.id, "for i in 1 2 3 4; do echo tick-$i; sleep 1; done\n", "tui")
        yield* eventually(
          Effect.sync(() => seen().includes("tick-1")),
          "the first tick",
        )
        yield* commands.drop(Environment.ID.make("box"))
        yield* eventually(
          Effect.sync(() => seen().includes("tick-4")),
          "the ticks printed while the link was down",
        )
        yield* pty.write(terminal.id, "echo after-$((6*7))\n", "tui")
        yield* eventually(
          Effect.sync(() => seen().includes("after-42")),
          "output typed after the link came back",
        )
        expect(ended).toBe(0)
        expect((yield* pty.get(terminal.id)).status).toBe("running")
        attachment.detach()

        // The service stops; the next one finds the same terminal, with what it showed, and types into it.
        yield* Scope.close(first, Exit.void)
        expect(yield* Effect.promise(() => machine!.sh("ps -eo args"))).toContain("opencode-pty daemon")
        const after = yield* Layer.build(services(global, database))
        const next = Context.get(after, PersistentPty.Service)
        const listed = yield* next.list(session.id)
        expect(listed.map((found) => [found.id, found.status])).toEqual([[terminal.id, "running"]])
        expect((yield* next.snapshot(terminal.id)).text).toContain(`on-${machine!.name} in /tmp/chat`)
        yield* next.write(terminal.id, "echo again-$((40+2))\n")
        yield* eventually(
          next.snapshot(terminal.id).pipe(Effect.map((snapshot) => snapshot.text.includes("again-42"))),
          "the next service's command output",
        )

        // Closing it ends it there.
        yield* next.remove(terminal.id)
        expect(yield* next.list(session.id)).toEqual([])
      }),
    180_000,
  )
})

// A chat's commands run on the machine its folder is on, however it got there (workspace task 82y444n9y5p4: a person's
// `!` command in a folder on a machine, and the first shell call of a chat moved there, failed with posix_spawn
// '/bin/bash').
describe.skipIf(!TestMachine.available)("commands of a chat in a folder on a machine", () => {
  const shellText = (sessionID: Session.ID, callID: string) =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const part = (yield* sessions.context(sessionID))
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .find((item) => item.type === "tool" && item.id === callID)
      if (part?.type !== "tool" || part.state.status !== "completed")
        throw new Error(`${callID} did not complete: ${JSON.stringify(part)}`)
      return JSON.stringify(part.state.content)
    })

  it.live(
    "a person's command runs in the chat's folder there",
    () =>
      Effect.gen(function* () {
        const machines = yield* Machines.Service
        const commands = yield* MachineCommand.Service
        const sessions = yield* Session.Service
        yield* commands.set(yield* machines.add("box"), machine!.command)
        const session = yield* sessions.create({
          location: { directory: AbsolutePath.make("box:/tmp/chat") },
          title: "Person's command",
          agent: Agent.ID.make("build"),
          model: Model.Ref.make({ id: Model.ID.make("box"), providerID: Provider.ID.make("test") }),
        })
        yield* sessions.shell({ sessionID: session.id, command: "echo on-$(hostname) in $(pwd)" })
        const shell = (yield* sessions.messages({ sessionID: session.id })).find((message) => message.type === "shell")
        if (shell?.type !== "shell") throw new Error("no shell message")
        expect(shell.output?.output).toContain(`on-${machine!.name} in /tmp/chat`)
        expect(shell.exit).toBe(0)
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "a chat moved there from a folder on this host, after it changed its working directory here, runs its shell there",
    () =>
      Effect.gen(function* () {
        const machines = yield* Machines.Service
        const commands = yield* MachineCommand.Service
        const sessions = yield* Session.Service
        const test = yield* TestLLM.Test
        yield* commands.set(yield* machines.add("box"), machine!.command)
        const here = yield* Effect.acquireRelease(
          Effect.promise(() => tmpdir()),
          (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
        )
        const session = yield* sessions.create({
          location: { directory: AbsolutePath.make(here.path) },
          title: "Moving chat",
          agent: Agent.ID.make("build"),
          model: Model.Ref.make({ id: Model.ID.make("box"), providerID: Provider.ID.make("test") }),
        })
        // Where its `cd` left it on this host.
        yield* sessions.setCwd({
          sessionID: session.id,
          cwd: { absolute: AbsolutePath.make(here.path), environment: { id: Environment.ID.make("local") } },
        })
        yield* sessions.move({ sessionID: session.id, directory: AbsolutePath.make("box:/tmp/chat") })
        yield* eventually(
          sessions.get(session.id).pipe(Effect.map((info) => info.location.directory === "box:/tmp/chat")),
          "the move",
        )
        yield* test.push(
          TestLLM.toolCall("call-moved", "shell", { command: "echo on-$(hostname) in $(pwd)" }),
          TestLLM.text("On the box: done", "done"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Where are you?" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        expect(yield* shellText(session.id, "call-moved")).toContain(`on-${machine!.name} in /tmp/chat`)
      }).pipe(Effect.provide(services())),
    180_000,
  )
})
