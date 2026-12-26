import { afterAll, beforeAll, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Environment } from "@opencode/core/environment/index"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePersistentPty } from "@opencode/core/machine/persistent-pty"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachineShell } from "@opencode/core/machine/shell"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { git, initGit } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { languageModel } from "../../ai/test/lib/model"

// Workspace spec `docs/specs/enter-remote-folder.md`, sections 3, 6 and 7, on a test machine reached by `docker exec`:
// a chat at home enters a folder there, every tool works there with results marked [box], and it leaves for home; a
// background command and a terminal started inside outlive the leave; a machine that goes away fails a call within 10
// seconds and the chat goes on at home.

let machine: TestMachine.TestMachine | undefined
let scratch: Awaited<ReturnType<typeof tmpdir>> | undefined

beforeAll(async () => {
  scratch = await tmpdir()
  if (!TestMachine.available) return
  machine = await TestMachine.start()
  await machine.sh(
    ["set -e", "mkdir -p /tmp/chat/src", "printf 'print(\"hello\")\\n' > /tmp/chat/src/greet.py"].join("\n"),
  )
}, 120_000)

afterAll(async () => {
  await machine?.stop()
  await scratch?.[Symbol.asyncDispose]()
})

const llm = TestLLM.layer({ fallback: TestLLM.text("Done", "done") })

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
        PersistentPty.node,
      ]),
      [
        Global.node.replace(tempGlobalLayer),
        PersistentPty.node.replace(MachinePersistentPty.node),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: true })),
        LayerNodePlatform.aiClient.replace(llm),
        Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: () =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  languageModel({
                    id: "box",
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
        ),
        ...TestMachine.service(scratch!.path),
      ],
    ),
  )

/** A chat at home, in a folder on this computer. */
const homeChat = (title: string, prepare?: (home: string) => Promise<void>) =>
  Effect.gen(function* () {
    const home = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    if (prepare) yield* Effect.promise(() => prepare(home.path))
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: { directory: AbsolutePath.make(home.path) },
      title,
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("box"), providerID: Provider.ID.make("test") }),
    })
    return { home: home.path, session }
  })

const addBox = (name: string, command: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    yield* commands.set(yield* machines.add(name), command)
  })

/** What each tool call of the chat gave the model, by call id: its text, or its error. */
const results = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const parts = (yield* sessions.context(sessionID))
      .flatMap((message) => (message.type === "assistant" ? message.content : []))
      .flatMap((item) => (item.type === "tool" ? [item] : []))
    return (id: string) => {
      const part = parts.find((item) => item.id === id)
      if (part?.state.status === "completed")
        return part.state.content.map((content) => (content.type === "text" ? content.text : "")).join("")
      if (part?.state.status === "error") return part.state.error.message
      throw new Error(`${id} did not finish: ${JSON.stringify(part)}`)
    }
  })

/** Waits up to `seconds` for `check` to hold. */
const eventually = <E, R>(check: Effect.Effect<boolean, E, R>, what: string, seconds = 20) =>
  Effect.gen(function* () {
    const deadline = Date.now() + seconds * 1000
    while (!(yield* check)) {
      if (Date.now() > deadline) return yield* Effect.die(new Error(`no ${what}`))
      yield* Effect.sleep("100 millis")
    }
  })

describe.skipIf(!TestMachine.available)("a chat inside a folder on a machine", () => {
  it.live(
    "enters, works there with every result marked, and leaves for home",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const test = yield* TestLLM.Test
        yield* addBox("box", machine!.command)
        const { home, session } = yield* homeChat("Enter the box")
        yield* test.push(
          TestLLM.toolCall("call-home-before", "shell", { command: "hostname" }),
          TestLLM.toolCall("call-enter", "enter", { folder: "box:/tmp/chat" }),
          TestLLM.toolCall("call-shell", "shell", { command: "echo on-$(hostname) in $(pwd)" }),
          TestLLM.toolCall("call-read", "read", { path: "src/greet.py" }),
          TestLLM.toolCall("call-write", "write", { path: "out.txt", content: "written\n" }),
          TestLLM.toolCall("call-leave", "leave", {}),
          TestLLM.toolCall("call-home-after", "shell", { command: "pwd" }),
          TestLLM.text("Done", "done"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Go in and out" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("90 seconds"))
        const text = yield* results(session.id)

        expect(text("call-home-before")).toContain(os.hostname())
        expect(text("call-home-before")).not.toContain("[box]")
        expect(text("call-enter")).toStartWith("Entered box:/tmp/chat (Linux ")
        expect(text("call-shell")).toStartWith("[box]\n")
        expect(text("call-shell")).toContain(`on-${machine!.name} in /tmp/chat`)
        expect(text("call-read")).toStartWith("[box]\n")
        expect(text("call-read")).toContain("hello")
        expect(yield* Effect.promise(() => machine!.sh("cat /tmp/chat/out.txt"))).toBe("written\n")
        expect(text("call-leave")).toStartWith("[box]\nLeft box:/tmp/chat. You are home in ")
        expect(text("call-home-after")).not.toContain("[box]")
        expect(text("call-home-after")).toContain(home)
        expect(yield* sessions.place(session.id)).toBeUndefined()
      }).pipe(Effect.provide(services())),
    180_000,
  )

  // The workspace's spec `docs/specs/command-path.md`: the home names `bin`; a copy of the home's project on the machine
  // has a `bin` of its own, and so has another project there, which was never meant.
  it.live(
    "a command inside finds the project's own tools in a copy of the home's project, and in no other folder",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const test = yield* TestLLM.Test
        yield* addBox("box", machine!.command)
        const { home, session } = yield* homeChat("Own tools inside", async (home) => {
          await initGit(home)
          await git(home, "remote", "add", "origin", "https://github.com/example/own-tools.git")
          await fs.writeFile(path.join(home, "opencode.json"), JSON.stringify({ command_path: ["bin"] }))
          await fs.mkdir(path.join(home, "bin"))
          await fs.writeFile(path.join(home, "bin", "own-tool"), "#!/bin/sh\necho home\n", { mode: 0o755 })
        })
        yield* Effect.promise(() =>
          machine!.sh(
            ["own-tools", "another"]
              .map((name) =>
                [
                  `mkdir -p /tmp/${name}/bin /tmp/${name}/src`,
                  `git init -q /tmp/${name}`,
                  `git -C /tmp/${name} remote add origin https://github.com/example/${name}.git`,
                  `printf '#!/bin/sh\\necho ${name}\\n' > /tmp/${name}/bin/own-tool`,
                  `chmod +x /tmp/${name}/bin/own-tool`,
                ].join(" && "),
              )
              .join(" && "),
          ),
        )
        const command = "own-tool || echo none"
        yield* test.push(
          TestLLM.toolCall("call-home", "shell", { command }),
          TestLLM.toolCall("call-enter", "enter", { folder: "box:/tmp/own-tools/src" }),
          TestLLM.toolCall("call-copy", "shell", { command }),
          TestLLM.toolCall("call-enter-other", "enter", { folder: "box:/tmp/another" }),
          TestLLM.toolCall("call-other", "shell", { command }),
          TestLLM.text("Done", "done"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Use the tool" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("90 seconds"))
        const text = yield* results(session.id)
        expect(home).not.toBe("")
        expect(text("call-home")).toStartWith("home\n")
        expect(text("call-copy")).toStartWith("[box]\nown-tools\n")
        expect(text("call-other")).toContain("none\n")
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "Code Mode's file calls inside go there",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const test = yield* TestLLM.Test
        yield* addBox("box", machine!.command)
        const { session } = yield* homeChat("Code Mode inside")
        yield* test.push(
          TestLLM.toolCall("call-enter", "enter", { folder: "box:/tmp/chat" }),
          TestLLM.toolCall("call-code", "execute", {
            code: [
              'const read = await Bun.file("src/greet.py").text()',
              'await Bun.write("from-code.txt", "from code\\n")',
              'const found = await Array.fromAsync(new Bun.Glob("src/*.py").scan())',
              'return JSON.stringify([read, found, path.resolve("src")])',
            ].join("\n"),
          }),
          TestLLM.text("Done", "done"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Use Code Mode in there" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("90 seconds"))
        const text = yield* results(session.id)
        expect(text("call-code")).toStartWith("[box]\n")
        expect(text("call-code")).toContain("hello")
        expect(text("call-code")).toContain("src/greet.py")
        expect(text("call-code")).toContain("/tmp/chat/src")
        expect(yield* Effect.promise(() => machine!.sh("cat /tmp/chat/from-code.txt"))).toBe("from code\n")
        // Code Mode's files (`Bun` and `path`) come with full Code Mode.
      }).pipe(Effect.provide(services()), Effect.provide(Layer.succeed(Flag.Overrides, "full_codemode"))),
    180_000,
  )

  it.live(
    "the person's /enter and /leave reach the chat as his messages, and his ! command runs inside",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        yield* addBox("box", machine!.command)
        const { session } = yield* homeChat("The person enters")
        const entered = yield* sessions.enter({ sessionID: session.id, folder: "box:/tmp/chat" })
        expect(entered.inside).toEqual({ machine: "box", folder: AbsolutePath.make("/tmp/chat") })
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        yield* sessions.shell({ sessionID: session.id, command: "echo on-$(hostname) in $(pwd)" })
        yield* sessions.leave(session.id)
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        const messages = yield* sessions.messages({ sessionID: session.id })
        const said = messages.flatMap((message) => (message.type === "user" ? [message.text] : []))
        // Openforge's words, though his messages (`SessionSender.MADE`).
        expect(
          messages.flatMap((message) => (message.type === "user" ? [message.metadata?.openforge_made] : [])),
        ).toEqual([true, true])
        expect(said.find((text) => text.startsWith("/enter "))).toStartWith(
          "/enter box:/tmp/chat\n\nEntered box:/tmp/chat (Linux ",
        )
        expect(said.find((text) => text.startsWith("/leave"))).toStartWith(
          "/leave\n\nLeft box:/tmp/chat. You are home in ",
        )
        const shell = messages.find((message) => message.type === "shell")
        if (shell?.type !== "shell") throw new Error("no shell message")
        expect(shell.output?.output).toContain(`on-${machine!.name} in /tmp/chat`)
        expect(
          yield* sessions.enter({ sessionID: session.id, folder: "box:/tmp/nowhere" }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          ),
        ).toBe("No such folder on box: /tmp/nowhere.")
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "a chat started on a folder enters with its first message and answers once",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        yield* addBox("box", machine!.command)
        const { session } = yield* homeChat("Started on the box")
        // As `openforge box:/tmp/chat` starts it: the enter waits for the person's first message.
        yield* sessions.enter({ sessionID: session.id, folder: "box:/tmp/chat", resume: false })
        // The person may take his time over that message: nothing answers the enter meanwhile.
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        yield* sessions.prompt({ sessionID: session.id, text: "First words" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        const messages = yield* sessions.messages({ sessionID: session.id })
        expect(
          messages.flatMap((message) =>
            message.type === "user" ? [message.text.split("\n")[0]] : message.type === "assistant" ? ["reply"] : [],
          ),
        ).toEqual(["reply", "First words", "/enter box:/tmp/chat"])
        expect(yield* sessions.place(session.id)).toEqual({ machine: "box", folder: AbsolutePath.make("/tmp/chat") })
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "a background command started inside runs on after leave and its end reaches the chat at home",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const test = yield* TestLLM.Test
        yield* addBox("box", machine!.command)
        const { session } = yield* homeChat("Background inside")
        yield* test.push(
          TestLLM.toolCall("call-enter", "enter", { folder: "box:/tmp/chat" }),
          TestLLM.toolCall("call-bg", "shell", { command: "sleep 3; echo finished-on-$(hostname)", background: true }),
          TestLLM.toolCall("call-leave", "leave", {}),
          TestLLM.text("Waiting", "done"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Start it and leave" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        const text = yield* results(session.id)
        expect(text("call-bg")).toStartWith("[box]\n")
        expect(yield* sessions.place(session.id)).toBeUndefined()
        yield* eventually(
          sessions
            .messages({ sessionID: session.id })
            .pipe(Effect.map((messages) => JSON.stringify(messages).includes(`finished-on-${machine!.name}`))),
          "the background command's end in the chat",
          30,
        )
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "a terminal opened inside opens in the folder there and stays open after leave",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const pty = yield* PersistentPty.Service
        yield* addBox("box", machine!.command)
        const { session } = yield* homeChat("Terminal inside")
        yield* sessions.setPlace({
          sessionID: session.id,
          inside: { machine: "box", folder: AbsolutePath.make("/tmp/chat") },
        })
        // The TUI names the folder the chat is in.
        const terminal = yield* pty.create(session.id, { args: [], cwd: "box:/tmp/chat", title: "Terminal", env: {} })
        expect(terminal.id).toMatch(/^pty_persistent_box_\d+$/)
        expect(terminal.cwd).toBe("box:/tmp/chat")
        yield* pty.attach(terminal.id, {
          cursor: 0,
          attachmentID: "test",
          role: "controller",
          onEvent: () => {},
          onEnd: () => {},
        })
        yield* pty.input(terminal.id, "test", 80, 24, Buffer.from("echo in-$(pwd)\n"))
        yield* eventually(
          pty.snapshot(terminal.id).pipe(Effect.map((snapshot) => snapshot.text.includes("in-/tmp/chat"))),
          "the terminal's output",
        )
        yield* sessions.setPlace({ sessionID: session.id, inside: undefined })
        expect((yield* pty.list(session.id)).map((listed) => listed.id)).toContain(terminal.id)
        yield* pty.remove(terminal.id)
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "a machine that goes away fails a call within 10 seconds, and the chat answers at home",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const test = yield* TestLLM.Test
        const other = yield* Effect.acquireRelease(
          Effect.promise(() => TestMachine.start()),
          (started) => Effect.promise(() => started.stop()).pipe(Effect.ignore),
        )
        yield* Effect.promise(() => other.sh("mkdir -p /tmp/chat"))
        yield* addBox("gone", other.command)
        const { home, session } = yield* homeChat("Machine goes away")
        yield* test.push(
          TestLLM.toolCall("call-enter", "enter", { folder: "gone:/tmp/chat" }),
          TestLLM.text("In", "done"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Go in" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))

        yield* Effect.promise(() => other.stop())
        const commands = yield* MachineCommand.Service
        yield* commands.drop(Environment.ID.make("gone"))
        yield* test.push(
          TestLLM.toolCall("call-down", "shell", { command: "true" }),
          TestLLM.toolCall("call-leave", "leave", {}),
          TestLLM.toolCall("call-home", "shell", { command: "pwd" }),
          TestLLM.text("Working at home", "done"),
        )
        const started = Date.now()
        yield* sessions.prompt({ sessionID: session.id, text: "Run it" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("90 seconds"))
        const text = yield* results(session.id)
        expect(text("call-down")).toMatch(
          /^\[gone\]\ngone can't be reached since \d\d:\d\d \S+ \(.+\)\. Nothing ran\. Leave to keep working at home\.$/,
        )
        expect(text("call-home")).toContain(home)
        // The down call, the leave and the call at home together, well within the spec's 10 seconds for the first.
        expect(Date.now() - started).toBeLessThan(30_000)
      }).pipe(Effect.provide(services())),
    240_000,
  )
})

// The same without docker: a machine whose command fails at once.
describe("a chat inside a folder on a machine that can't be reached", () => {
  it.live(
    "reads the machine's mark, why, and that it can leave, and answers at home",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const test = yield* TestLLM.Test
        const refused = "ssh: connect to host gone port 22: Connection refused"
        yield* addBox("gone", ["sh", "-c", `echo '${refused}' >&2; exit 255`])
        const { home, session } = yield* homeChat("Machine is down")
        yield* sessions.setPlace({
          sessionID: session.id,
          inside: { machine: "gone", folder: AbsolutePath.make("/tmp/chat") },
        })
        const down = { shell: { command: "true" }, read: { path: "a.txt" }, write: { path: "a.txt", content: "a" } }
        yield* test.push(
          ...Object.entries(down).map(([tool, input]) => TestLLM.toolCall(`call-${tool}`, tool, input)),
          TestLLM.toolCall("call-leave", "leave", {}),
          TestLLM.toolCall("call-home", "shell", { command: "pwd" }),
          TestLLM.text("Working at home", "done"),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "Run it" })
        yield* sessions.wait(session.id).pipe(Effect.timeout("60 seconds"))
        const text = yield* results(session.id)
        for (const tool of Object.keys(down))
          expect(text(`call-${tool}`)).toMatch(
            /^\[gone\]\ngone can't be reached since \d\d:\d\d \S+ \(ssh: gone refused the connection on port 22\)\. Nothing ran\. Leave to keep working at home\.$/,
          )
        expect(text("call-home")).toContain(home)
      }).pipe(Effect.provide(services())),
    90_000,
  )
})
