import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { MachineCommand } from "@opencode/core/machine/command"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Session } from "@opencode/schema/session"
import * as TestMachine from "../../core/test/fixture/test-machine"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { LanguageModel, LLMClient } from "../../ai/src/effect"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../ai/src/testing"
import { ServerFetch } from "../src/fetch"

// Workspace spec `docs/specs/enter-remote-folder.md`, sections 2 and 11: the person's /enter and /leave, through the
// server, on a machine reached by `docker exec`. The chat starts at its home, enters the machine's folder, and leaves.

let machine: TestMachine.TestMachine | undefined
let scratch: Awaited<ReturnType<typeof tmpdir>> | undefined
let worker = ""

beforeAll(async () => {
  if (!TestMachine.available) return
  machine = await TestMachine.start()
  scratch = await tmpdir()
  worker = await TestMachine.workerScript(scratch.path)
  await machine.sh("mkdir -p /tmp/app")
}, 120_000)

afterAll(async () => {
  await machine?.stop()
  await scratch?.[Symbol.asyncDispose]()
})

const options = {
  app: { version: "test-version" },
  database: { path: ":memory:" },
  config: { project: false },
  models: { fetch: false },
  fs: { filewatcher: false },
} as const

const Info = Schema.Struct({ data: Session.Info })

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "box", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)

describe.skipIf(!TestMachine.available)("the person's enter and leave through the server", () => {
  it.live(
    "a chat started at home enters a folder on a machine and leaves it",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("openforge-enter-home-")))
        const llm = yield* TestLLM.Test.pipe(
          Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("Done", "done") })),
        )
        const handler = yield* ServerFetch.make(
          { ...options, config: { directory: home.path } },
          {
            overrides: [
              llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
              SessionRunnerModel.node.replace(
                Layer.succeed(SessionRunnerModel.Service, {
                  select: (session) =>
                    Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
                  resolve: () => Effect.succeed(model),
                }),
              ),
              MachineCommand.node.replace(
                MachineCommand.configured({ worker: { file: worker, version: "test-1" }, wait: "40 seconds" }),
              ),
            ],
          },
        )
        const call = (method: string, path: string, body?: unknown) =>
          Effect.promise(() =>
            handler(
              new Request(`http://opencode.local${path}`, {
                method,
                headers: { "content-type": "application/json" },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              }),
            ),
          )
        const name = machine!.name.replace(/^openforge-test-/, "box-")
        const added = yield* call("POST", "/api/experimental/machine/command", {
          name,
          command: machine!.command.join(" "),
        })
        expect(added.status).toBe(200)

        const created = yield* call("POST", "/api/session", {
          location: { directory: home.path },
          agent: "build",
          model: model.ref,
        })
        expect(created.status).toBe(200)
        const session = Schema.decodeUnknownSync(Info)(yield* Effect.promise(() => created.json())).data
        expect(String(session.location.directory)).toBe(home.path)
        const read = () =>
          call("GET", `/api/session/${session.id}`).pipe(
            Effect.flatMap((response) => Effect.promise(() => response.json())),
            Effect.map((json) => Schema.decodeUnknownSync(Info)(json).data),
          )

        const entered = yield* call("POST", `/api/experimental/session/${session.id}/enter`, {
          folder: `${name}:/tmp/app`,
        })
        const body = yield* Effect.promise(() => entered.json())
        expect({ status: entered.status, inside: body.data?.inside, place: body.data?.place }).toEqual({
          status: 200,
          inside: { machine: name, folder: "/tmp/app" },
          place: `${name}:/tmp/app`,
        })
        // His enter is his message: the chat is inside once it has read it.
        expect((yield* call("POST", `/api/experimental/session/${session.id}/wait`)).status).toBe(204)
        const inside = yield* read()
        expect({
          directory: String(inside.location.directory),
          inside: inside.inside && { machine: inside.inside.machine, folder: String(inside.inside.folder) },
        }).toEqual({
          directory: home.path,
          inside: { machine: name, folder: "/tmp/app" },
        })

        const left = yield* call("POST", `/api/experimental/session/${session.id}/leave`)
        expect(left.status).toBe(204)
        expect((yield* call("POST", `/api/experimental/session/${session.id}/wait`)).status).toBe(204)
        const back = yield* read()
        expect({ directory: String(back.location.directory), inside: back.inside }).toEqual({
          directory: home.path,
          inside: undefined,
        })
      }),
    120_000,
  )
})
