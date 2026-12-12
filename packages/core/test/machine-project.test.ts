import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachineShell } from "@opencode/core/machine/shell"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"

// A chat in a folder on a machine is stored under the project its Location has there, as the TUI lists it: by that
// project and the folder's subpath in it. Before, the service resolved the machine path as a folder of its own,
// joined to its working folder (`<cwd>/box:/work/repo`), and the chat was missing from its folder's list.

const ORIGIN = "https://github.com/example/machine-project.git"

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
      "mkdir -p /work/repo/src",
      "cd /work/repo",
      "git init -q",
      `git remote add origin ${ORIGIN}`,
      "printf 'export const a = 1\\n' > src/a.ts",
      "git add -A",
      "git -c user.name=t -c user.email=t@example.com commit -qm init",
    ].join("\n"),
  )
}, 120_000)

afterAll(async () => {
  await machine?.stop()
  await scratch?.[Symbol.asyncDispose]()
})

const services = (global: Layer.Layer<Global.Service> = tempGlobalLayer, database?: string) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Session.node,
      SessionTransfer.node,
      Project.node,
      LocationServiceMap.node,
      Machines.node,
      MachineCommand.node,
      MachineShell.node,
      MachinePlace.node,
    ]),
    [
      Global.node.replace(global),
      ...(database ? [Database.node.replace(Database.configured({ path: database }))] : []),
      offlineModels,
      Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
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

const ref = (directory: string) => Location.Ref.make({ directory: AbsolutePath.make(`box:${directory}`) })

/** Adds the machine `box` (the container) once, then runs `body` in the Location of `directory` there. */
const onMachine = <A, E, R>(body: Effect.Effect<A, E, R>, directory: string) =>
  Effect.gen(function* () {
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const id = (yield* machines.list()).some((known) => known.id === "box")
      ? Environment.ID.make("box")
      : yield* machines.add("box")
    yield* commands.set(id, machine!.command)
    const locations = yield* LocationServiceMap.Service
    return yield* body.pipe(Effect.provide(locations.get(ref(directory))))
  })

/** A project row made from a machine path joined to a folder of this computer: `/srv/box:/work/repo`. */
const madeUp = (project: Project.Info) => project.canonical.includes("box:/") && !project.canonical.startsWith("box:/")

describe.skipIf(!TestMachine.available)("the project of a chat in a folder on a machine", () => {
  it.live(
    "is its Location's there, for a chat made there, its subagents and one imported there",
    () =>
      Effect.gen(function* () {
        const location = yield* onMachine(Location.Service, "/work/repo/src")
        expect(Location.named(location).project.canonical).toBe(AbsolutePath.make("box:/work/repo"))
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ location: ref("/work/repo/src") })
        const child = yield* sessions.create({ parentID: chat.id })
        const root = yield* sessions.create({ location: ref("/work/repo") })
        expect([chat, child, root].map((session) => [session.projectID, session.subpath])).toEqual([
          [location.project.id, RelativePath.make("src")],
          [location.project.id, RelativePath.make("src")],
          [location.project.id, undefined],
        ])

        const transfer = yield* SessionTransfer.Service
        const exported = yield* transfer.export({ sessionID: chat.id })
        const imported = yield* transfer.import({
          data: { ...exported, info: { ...exported.info, id: Session.ID.create() } },
          location: ref("/work/repo/src"),
        })
        expect([imported.projectID, imported.subpath]).toEqual([location.project.id, RelativePath.make("src")])

        // The TUI's list of the folder's chats: its Location's project and subpath, top-level chats only.
        const listed = yield* sessions.list({
          project: location.project.id,
          subpath: RelativePath.make("src"),
          parentID: null,
        })
        expect(listed.data.map((session) => session.id).toSorted()).toEqual([chat.id, imported.id].toSorted())
        const projects = yield* Project.Service
        expect((yield* projects.list({ archived: true })).filter(madeUp)).toEqual([])
      }).pipe(Effect.provide(services())),
    180_000,
  )
})
