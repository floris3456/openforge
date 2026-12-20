import { afterAll, beforeAll, describe, expect } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachineShell } from "@opencode/core/machine/shell"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionPlaceInstructions } from "@opencode/core/session/place-instructions"
import { Tool } from "@opencode/core/tool"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { readInitial, readUpdate } from "./lib/instructions"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity, waitForTool } from "./lib/tool"

// Workspace spec `docs/specs/enter-remote-folder.md`, sections 4 and 5, on a machine reached by `docker exec`: a chat at
// home enters a folder of a git repository on the machine; it gets that repository's project, the folder's AGENTS.md
// chain, and the skills, agents and commands of its `.opencode`, read there as a chat started there reads them; it loads
// the folder's skill by its name; leave takes them back.

let box: TestMachine.TestMachine | undefined
let worker = ""
let scratch: Awaited<ReturnType<typeof tmpdir>> | undefined
let rg: string | undefined
const flags = process.env.OPENCODE_FLAGS

beforeAll(async () => {
  process.env.OPENCODE_FLAGS = "machines"
  if (!TestMachine.available) return
  box = await TestMachine.start()
  scratch = await tmpdir()
  worker = await TestMachine.workerScript(scratch.path)
  await box.sh(
    [
      "set -e",
      "mkdir -p /work/app/web/.opencode/skills/deploy /work/app/web/.opencode/agent /work/app/web/.opencode/command",
      "cd /work/app",
      "printf 'Use pnpm.\\n' > AGENTS.md",
      "printf 'The web app has its own rules.\\n' > web/AGENTS.md",
      "printf -- '---\\nname: deploy\\ndescription: Ship to staging.\\n---\\nRun the deploy script.\\n' > web/.opencode/skills/deploy/SKILL.md",
      "printf -- '---\\ndescription: Reviews a diff.\\nmode: subagent\\n---\\nReview the diff.\\n' > web/.opencode/agent/reviewer.md",
      "printf -- '---\\ndescription: Ships it.\\n---\\nShip it.\\n' > web/.opencode/command/ship.md",
      "git init -q",
      "git remote add origin https://github.com/acme/app.git",
      "git add -A",
      "git -c user.email=t@example.com -c user.name=t commit -qm init",
    ].join("\n"),
  )
  rg = await TestMachine.ripgrep()
}, 120_000)

afterAll(async () => {
  if (flags === undefined) delete process.env.OPENCODE_FLAGS
  else process.env.OPENCODE_FLAGS = flags
  await box?.stop()
  await scratch?.[Symbol.asyncDispose]()
})

const global = Layer.unwrap(
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.map((tmp) =>
      Global.layerWith({
        data: path.join(tmp.path, "data"),
        cache: path.join(tmp.path, "cache"),
        config: path.join(tmp.path, "config"),
        state: path.join(tmp.path, "state"),
        tmp: path.join(tmp.path, "tmp"),
        bin: path.join(tmp.path, "cache", "bin"),
        log: path.join(tmp.path, "data", "log"),
        repos: path.join(tmp.path, "data", "repos"),
      }),
    ),
  ),
)

const services = () =>
  AppNodeBuilder.build(
    LayerNode.group([
      Bus.node,
      Database.node,
      Global.node,
      Instance.node,
      LocationServiceMap.node,
      Machines.node,
      MachineCommand.node,
      MachineShell.node,
      MachinePlace.node,
      Project.node,
      Session.node,
    ]),
    [
      Global.node.replace(global),
      Watcher.node.replace(Watcher.configured({ enabled: true })),
      offlineModels,
      Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
      SessionExecution.node.replace(
        Layer.mock(SessionExecution.Service, { wake: () => Effect.void, isActive: () => Effect.succeed(false) }),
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
  )

/** Runs `body` at the chat's home, a folder of its own on this computer, with the box added. */
const atHome = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const known = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const id = (yield* known.list()).some((machine) => machine.id === Environment.ID.make("box"))
      ? Environment.ID.make("box")
      : yield* known.add("box")
    yield* commands.set(id, box!.command)
    const locations = yield* LocationServiceMap.Service
    return yield* body.pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(scratch!.path) }))),
    )
  })

const tool = (name: string, input: unknown, sessionID: Session.ID) =>
  Effect.gen(function* () {
    const registry = yield* Tool.Service
    yield* waitForTool(registry, name, 20_000)
    return yield* executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id: `call-${name}-${crypto.randomUUID()}`, name, input },
    })
  })

const text = (result: unknown) => JSON.stringify(result)

describe.skipIf(!TestMachine.available)("inside a folder on a machine", () => {
  it.live(
    "the chat gets its repository's project, its AGENTS.md chain, skills, agents and commands, and loads its skill by name",
    () =>
      atHome(
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const folder = yield* SessionPlaceInstructions.Service
          const session = yield* sessions.create({
            location: { directory: AbsolutePath.make(scratch!.path) },
            agent: Agent.ID.make("build"),
          })

          const entered = yield* tool("enter", { folder: "box:/work/app/web" }, session.id)
          expect(entered).toMatchObject({ status: "completed" })
          expect(text(entered)).toContain("Entered box:/work/app/web")
          const inside = yield* sessions.place(session.id)
          // The project a chat started there has.
          const places = yield* MachinePlace.Service
          const started = yield* places.resolve(Environment.ID.make("box"), "/work/app/web")
          expect(inside).toEqual({
            machine: "box",
            folder: AbsolutePath.make("/work/app/web"),
            project: { id: started!.project.id, name: "app", remote: "github.com/acme/app" },
          })

          const home = yield* readInitial(yield* folder.load(undefined, session.id))
          const there = yield* readUpdate(yield* folder.load(inside, session.id), home)
          expect(there.text).toContain("You are inside box:/work/app/web.")
          expect(there.text).toContain("Instructions from: box:/work/app/AGENTS.md\nUse pnpm.")
          expect(there.text).toContain("Instructions from: box:/work/app/web/AGENTS.md\nThe web app has its own rules.")
          expect(there.text).toContain("- deploy: Ship to staging.")
          expect(there.text).toContain("- reviewer: Reviews a diff.")
          expect(there.text).toContain("- /ship: Ships it.")

          const skill = yield* tool("skill", { id: "deploy" }, session.id)
          expect(skill).toMatchObject({ status: "completed" })
          expect(text(skill)).toContain("Run the deploy script.")
          expect((yield* folder.agent(inside, "reviewer"))?.description).toBe("Reviews a diff.")

          // The person's /ship runs the folder's command, as in a chat started there.
          yield* sessions.command({ sessionID: session.id, command: "ship", text: "" })
          const shipped = yield* sessions.inbox(session.id)
          expect(shipped.some((item) => item.type === "user" && item.payload.text.includes("Ship it."))).toBe(true)

          expect(yield* tool("leave", {}, session.id)).toMatchObject({ status: "completed" })
          // At home the folder's command is not the chat's.
          const failed = yield* sessions
            .command({ sessionID: session.id, command: "ship", text: "" })
            .pipe(Effect.flip)
          expect(failed).toMatchObject({ _tag: "Command.NotFoundError", command: "ship" })
          const left = yield* readUpdate(yield* folder.load(yield* sessions.place(session.id), session.id), there)
          expect(left.values["core/place-instructions"]).toBeUndefined()
          // At home the folder's skill is not the chat's.
          expect(yield* tool("skill", { id: "deploy" }, session.id)).toMatchObject({ status: "error" })
        }),
      ).pipe(Effect.provide(services())),
    240_000,
  )
})
