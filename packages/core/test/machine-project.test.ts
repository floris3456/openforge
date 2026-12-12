import { afterAll, beforeAll, describe, expect } from "bun:test"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { EventTable } from "@opencode/core/event/sql"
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
import { SessionEvent } from "@opencode/core/session/event"
import { SessionPlacement } from "@opencode/core/session/placement"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { eventually } from "./lib/eventually"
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

const nodes = [
  Database.node,
  Bus.node,
  Session.node,
  SessionTransfer.node,
  Project.node,
  LocationServiceMap.node,
  Machines.node,
  MachineCommand.node,
  MachineShell.node,
  MachinePlace.node,
] as const

const replacements = (global: Layer.Layer<Global.Service>, database?: string): LayerNode.Replacements => [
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
]

/** A service on its own folders and database, or a fresh one's. */
const services = (global: Layer.Layer<Global.Service> = tempGlobalLayer, database?: string) =>
  AppNodeBuilder.build(LayerNode.group(nodes), replacements(global, database))

/**
 * The same, with the server's repair of the chats stored under a made-up project, keeping its durable events in the
 * database as a service that syncs them does.
 */
const repairing = (global: Layer.Layer<Global.Service>, database: string) =>
  AppNodeBuilder.build(LayerNode.group([SessionPlacement.repairNode, ...nodes]), [
    ...replacements(global, database),
    Bus.node.replace(Bus.configured({ persist: true })),
  ])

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

  it.live(
    "can't be had in a folder the machine hasn't, or on a machine that can't be reached: an error names both",
    () =>
      Effect.gen(function* () {
        yield* onMachine(Effect.void, "/work/repo")
        const sessions = yield* Session.Service
        const failure = (directory: string) =>
          Effect.flip(sessions.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory) }) }))
        // A failure, not a defect: `flip` lets a defect through, which fails the test.
        const missing = yield* failure("box:/work/nowhere")
        expect(missing).toMatchObject({
          _tag: "Session.MachineFolderUnavailableError",
          directory: "box:/work/nowhere",
          machine: "box",
          reason: "missing",
        })
        expect(missing.message).toBe("Folder /work/nowhere not found on machine box (box:/work/nowhere)")
        // A machine no command reaches, as one taken off the list is.
        const unreachable = yield* failure("nobox:/work")
        expect(unreachable).toMatchObject({
          _tag: "Session.MachineFolderUnavailableError",
          directory: "nobox:/work",
          machine: "nobox",
          reason: "unreachable",
        })
        expect(unreachable.message).toBe("Machine nobox can't be reached for nobox:/work: no command reaches it")
        // Imported there, the same.
        const transfer = yield* SessionTransfer.Service
        const chat = yield* sessions.create({ location: ref("/work/repo") })
        const exported = yield* transfer.export({ sessionID: chat.id })
        expect(
          yield* Effect.flip(
            transfer.import({
              data: { ...exported, info: { ...exported.info, id: Session.ID.create() } },
              location: ref("/work/nowhere"),
            }),
          ),
        ).toMatchObject({ _tag: "Session.MachineFolderUnavailableError", reason: "missing" })
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "can be had on a machine once it is back, after one made while it couldn't be reached failed",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const create = sessions.create({ location: ref("/work/repo") })
        expect(yield* Effect.flip(create)).toMatchObject({ reason: "unreachable" })
        // The machine is reached now, as one whose link came back is.
        const location = yield* onMachine(Location.Service, "/work/repo")
        expect((yield* create).projectID).toBe(location.project.id)
      }).pipe(Effect.provide(services())),
    180_000,
  )
})

/** A service's own folders and database, which the next release starts on. */
const serviceHome = Effect.gen(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
  )
  return {
    path: home.path,
    global: Global.layerWith({
      data: path.join(home.path, "data"),
      cache: path.join(home.path, "cache"),
      config: path.join(home.path, "config"),
      state: path.join(home.path, "state"),
      tmp: path.join(home.path, "tmp"),
      bin: path.join(home.path, "cache", "bin"),
      log: path.join(home.path, "data", "log"),
      repos: path.join(home.path, "data", "repos"),
    }),
    database: path.join(home.path, "openforge.db"),
  }
})

describe.skipIf(!TestMachine.available)(
  "chats an earlier release stored under a project made up from their machine path",
  () => {
    it.live(
      "go to their folder's project on the machine once it is reached, and nothing else moves",
      () =>
        Effect.gen(function* () {
          const home = yield* serviceHome
          // The earlier release: a chat in a folder on a machine took the project this computer's lookup gave its path.
          const before = yield* Effect.gen(function* () {
            yield* onMachine(Effect.void, "/work/repo")
            const projects = yield* Project.Service
            const bus = yield* Bus.Service
            const sessions = yield* Session.Service
            const stray = (directory: string, project: Project.Resolved, subpath: string, parentID?: Session.ID) =>
              Effect.gen(function* () {
                const sessionID = Session.ID.create()
                yield* bus.publish(SessionEvent.Created, {
                  sessionID,
                  slug: "stray",
                  version: "0.0.127",
                  projectID: project.id,
                  parentID,
                  location: ref(directory),
                  subpath: RelativePath.make(subpath),
                })
                return yield* sessions.get(sessionID)
              })
            // A service working in a git checkout (as this test runs): the path is a folder of the checkout's project.
            const checkout = yield* projects.resolve(AbsolutePath.make("box:/work/repo/src"))
            const nested = yield* stray(
              "/work/repo/src",
              checkout,
              path.relative(checkout.directory, "box:/work/repo/src").replaceAll("\\", "/"),
            )
            const child = yield* stray("/work/repo/src", checkout, nested.subpath ?? "", nested.id)
            // A service working outside git, as TheorySnap's: a project of its own, `<working folder>/box:/work/repo`.
            const joined = yield* projects.resolve(AbsolutePath.make(path.join(home.path, "box:/work/repo")))
            const root = yield* stray("/work/repo", joined, "")
            // Left as they are: a chat of this computer in the checkout's project, and one this release made on the box.
            const local = yield* sessions.create({ location: { directory: AbsolutePath.make(process.cwd()) } })
            const placed = yield* sessions.create({ location: ref("/work/repo") })
            return { checkout, joined, nested, child, root, local, placed }
          }).pipe(Effect.provide(services(home.global, home.database)))
          expect(before.local.projectID).toBe(before.checkout.id)

          // The next release starts on the same database; opening a folder on the machine reaches it.
          yield* Effect.gen(function* () {
            const location = yield* onMachine(Location.Service, "/work/repo")
            const sessions = yield* Session.Service
            const ids = [before.nested, before.child, before.root].map((session) => session.id)
            const repaired = yield* eventually(
              Effect.forEach(ids, (id) => sessions.get(id)),
              (found) => found.every((session) => session.projectID === location.project.id),
            )
            expect(repaired.map((session) => [session.projectID, session.subpath])).toEqual([
              [location.project.id, RelativePath.make("src")],
              [location.project.id, RelativePath.make("src")],
              [location.project.id, undefined],
            ])
            // They did not move: the same folder, no message in the chat, no new activity.
            expect(repaired.map((session) => [session.location, session.time.updated])).toEqual(
              [before.nested, before.child, before.root].map((session) => [session.location, session.time.updated]),
            )
            expect(yield* sessions.messages({ sessionID: before.nested.id })).toEqual([])
            // A local chat in the checkout's project and one already in the right project stay as they were.
            expect(yield* sessions.get(before.local.id)).toEqual(before.local)
            expect(yield* sessions.get(before.placed.id)).toEqual(before.placed)
            // The TUI lists them with their folders.
            const listed = (subpath: string) =>
              sessions
                .list({ project: location.project.id, subpath: RelativePath.make(subpath), parentID: null })
                .pipe(Effect.map((page) => page.data.map((session) => session.id).toSorted()))
            expect(yield* listed("src")).toEqual([before.nested.id])
            expect(yield* listed("")).toEqual([before.root.id, before.placed.id].toSorted())

            // One durable fact per made-up project and folder, which a replay folds the same way; then nothing is left.
            const database = yield* Database.Service
            const events = yield* database.db
              .select({ data: EventTable.data })
              .from(EventTable)
              .where(eq(EventTable.type, "worktree.resolved.1"))
              .all()
              .pipe(Effect.orDie)
            expect(
              events
                .map((event) => event.data)
                .filter((data) => String(data.directory).startsWith("box:"))
                .toSorted((a, b) => String(a.previous).localeCompare(String(b.previous))),
            ).toEqual(
              [before.checkout.id, before.joined.id]
                .map((previous) => ({ projectID: location.project.id, directory: "box:/work/repo", previous }))
                .toSorted((a, b) => a.previous.localeCompare(b.previous)),
            )
            expect(yield* SessionPlacement.misplaced(database.db)).toEqual([])
          }).pipe(Effect.provide(repairing(home.global, home.database)))
        }),
      180_000,
    )
  },
)
