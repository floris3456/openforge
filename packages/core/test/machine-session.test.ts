import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Effect, Fiber, Layer, Stream } from "effect"
import { LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachineShell } from "@opencode/core/machine/shell"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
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

const services = () =>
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
      ]),
      [
        Global.node.replace(tempGlobalLayer),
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
