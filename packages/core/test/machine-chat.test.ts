import { afterAll, beforeAll, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Clock, Effect, Layer, Schedule } from "effect"
import { eq } from "drizzle-orm"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
import { AutomationTable } from "@opencode/core/automation/sql"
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
import { Tool } from "@opencode/core/tool"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity, waitForCodeModeTool, waitForTool } from "./lib/tool"

// A chat whose folder is on a machine works as a chat on the service's own computer does (spec remote-machines,
// section 3: "as if openforge ran there"): it names another machine and its own machine by name in its file tools, shell
// workdir and machine tools; its background commands' output is a file its own shell reads; and it schedules
// automations, which run in its folder there. The service's own computer stays closed to it, as it was before its
// service moved off the machine (the spec's change of 2026-12-05): no `local:`, and no change in openforge's own folders
// there, unless the install's config opens it (`machines.server_access`). Two containers this test starts, reached by
// `docker exec`, are the chat's machine (`box`) and another one (`other`).

let box: TestMachine.TestMachine | undefined
let other: TestMachine.TestMachine | undefined
let worker = ""
let rg: string | undefined
let scratch: Awaited<ReturnType<typeof tmpdir>> | undefined

beforeAll(async () => {
  if (!TestMachine.available) return
  ;[box, other] = await Promise.all([TestMachine.start(), TestMachine.start()])
  scratch = await tmpdir()
  worker = await TestMachine.workerScript(scratch.path)
  rg = await TestMachine.ripgrep()
  await fs.writeFile(path.join(scratch.path, "local.txt"), "only on the service's computer\n")
  await box.sh(
    [
      "set -e",
      "mkdir -p /work/app/src",
      "printf 'export const needle = 1\\n' > /work/app/src/a.ts",
      "printf 'in the home on the box\\n' > /root/note.txt",
    ].join("\n"),
  )
  await other.sh(["set -e", "mkdir -p /srv", "printf 'only on the other machine\\n' > /srv/other.txt"].join("\n"))
}, 120_000)

afterAll(async () => {
  await Promise.all([box?.stop(), other?.stop()])
  await scratch?.[Symbol.asyncDispose]()
})

/** This server's own folders, in a scratch folder; `serverAccess` is the install's setting, in its config folder. */
const global = (serverAccess: boolean) =>
  Layer.unwrap(
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.tap((tmp) =>
        serverAccess
          ? Effect.promise(async () => {
              await fs.mkdir(path.join(tmp.path, "config"), { recursive: true })
              await fs.writeFile(
                path.join(tmp.path, "config", "opencode.json"),
                JSON.stringify({ machines: { server_access: true } }),
              )
            })
          : Effect.void,
      ),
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

const services = (serverAccess = false) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Automation.node,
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
      Global.node.replace(global(serverAccess)),
      Watcher.node.replace(Watcher.configured({ enabled: true })),
      offlineModels,
      Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
      SessionExecution.node.replace(Layer.mock(SessionExecution.Service, { wake: () => Effect.void })),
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

/** Both machines, added with their containers' commands. */
const machines = Effect.gen(function* () {
  const known = yield* Machines.Service
  const commands = yield* MachineCommand.Service
  const listed = (yield* known.list()).map((machine) => machine.id)
  for (const [name, machine] of [
    ["box", box!],
    ["other", other!],
  ] as const) {
    const id = listed.includes(Environment.ID.make(name)) ? Environment.ID.make(name) : yield* known.add(name)
    yield* commands.set(id, machine.command)
  }
})

const BOX = AbsolutePath.make("box:/work/app")

/** Runs `body` in the Location `box:/work/app`, the chat's folder. */
const onBox = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* machines
    const locations = yield* LocationServiceMap.Service
    return yield* body.pipe(Effect.provide(locations.get(Location.Ref.make({ directory: BOX }))))
  })

const tool = (name: string, input: unknown, sessionID = Session.ID.make("ses_machine_chat_test")) =>
  Effect.gen(function* () {
    const registry = yield* Tool.Service
    yield* waitForTool(registry, name === "execute" ? "execute" : name, 20_000)
    return yield* executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id: `call-${name}-${crypto.randomUUID()}`, name, input },
    })
  })

/** A Code Mode tool, called as the model calls it; its answer's text. */
const codeTool = (call: string, input: unknown, sessionID?: Session.ID) =>
  Tool.Service.pipe(
    Effect.flatMap((registry) => waitForCodeModeTool(registry, call, 20_000)),
    Effect.andThen(tool("execute", { code: `return await tools.${call}(${JSON.stringify(input)})` }, sessionID)),
  ).pipe(
    Effect.map((result) => {
      const first = (
        result.content as ReadonlyArray<{ readonly type: string; readonly text?: string }> | undefined
      )?.[0]
      return first?.type === "text" ? (first.text ?? "") : JSON.stringify(result)
    }),
  )

/** The chat `session` changes its working directory to `to`; cd's answer. */
const cd = (session: Session.ID, to: string) => codeTool("cd", { path: to }, session)

/** A machine tool's answer, which is `{ from, to }` when it did its work. */
const machineTool = (name: string, input: { readonly from: string; readonly to: string }) =>
  codeTool(`machine.${name}`, input)

const text = (result: { readonly output?: unknown; readonly content?: unknown }) => JSON.stringify(result)

const local = (file: string) => `local:${path.join(scratch!.path, file)}`

/** Waits up to 30 seconds for `check` to hold. */
const eventually = <E, R>(check: Effect.Effect<boolean, E, R>, what: string) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 30_000
    while (!(yield* check)) {
      if (Date.now() > deadline) return yield* Effect.die(new Error(`no ${what}`))
      yield* Effect.sleep("200 millis")
    }
  })

describe.skipIf(!TestMachine.available)("a chat in a folder on a machine names other computers", () => {
  it.live(
    "in its file tools: another machine, this computer as local: once the install opens it, and its own machine by name or ~",
    () =>
      onBox(
        Effect.gen(function* () {
          const own = yield* tool("read", { path: "box:/work/app/src/a.ts" })
          expect(own).toMatchObject({ status: "completed" })
          expect(text(own)).toContain("needle")
          for (const home of ["box:~/note.txt", "~/note.txt"]) {
            const read = yield* tool("read", { path: home })
            expect(read).toMatchObject({ status: "completed" })
            expect(text(read)).toContain("in the home on the box")
          }

          const remote = yield* tool("read", { path: "other:/srv/other.txt" })
          expect(remote).toMatchObject({ status: "completed" })
          expect(text(remote)).toContain("only on the other machine")
          expect(
            (yield* tool("write", { path: "other:/srv/written.txt", content: "from the box chat\n" })).status,
          ).toBe("completed")
          expect(yield* Effect.promise(() => other!.sh("cat /srv/written.txt"))).toBe("from the box chat\n")

          const here = yield* tool("read", { path: local("local.txt") })
          expect(here).toMatchObject({ status: "completed" })
          expect(text(here)).toContain("only on the service's computer")
          expect((yield* tool("write", { path: local("from-box.txt"), content: "written here\n" })).status).toBe(
            "completed",
          )
          expect(yield* Effect.promise(() => fs.readFile(path.join(scratch!.path, "from-box.txt"), "utf8"))).toBe(
            "written here\n",
          )
          // Neither of the other computers' paths became a folder in the chat's own.
          expect(yield* Effect.promise(() => box!.sh("ls /work/app"))).toBe("src\n")
        }),
      ).pipe(Effect.provide(services(true))),
    180_000,
  )

  it.live(
    "as its shell's workdir and its cd: another machine, this computer once the install opens it, and its own machine by name",
    () =>
      onBox(
        Effect.gen(function* () {
          const there = yield* tool("shell", { command: "hostname; pwd", workdir: "other:/srv" })
          expect(there).toMatchObject({ status: "completed" })
          expect(text(there)).toContain(other!.name)
          expect(text(there)).toContain("/srv")

          const own = yield* tool("shell", { command: "hostname; pwd", workdir: "box:/tmp" })
          expect(own).toMatchObject({ status: "completed" })
          expect(text(own)).toContain(box!.name)
          expect(text(own)).toContain("/tmp")

          const here = yield* tool("shell", { command: "hostname; pwd", workdir: `local:${scratch!.path}` })
          expect(here).toMatchObject({ status: "completed" })
          expect(text(here)).toContain(os.hostname())
          expect(text(here)).toContain(scratch!.path)

          const sessions = yield* Session.Service
          const session = yield* sessions.create({ location: { directory: BOX }, agent: Agent.ID.make("build") })
          const cd = (to: string) => codeTool("cd", { path: to }, session.id)
          expect(yield* cd(`local:${scratch!.path}`)).toBe(
            JSON.stringify({ cwd: `local:${scratch!.path}`, environment: "local" }),
          )
          expect(yield* cd("box:/tmp")).toBe(JSON.stringify({ cwd: "/tmp", environment: "box" }))
          expect(yield* cd("other:/srv")).toBe(JSON.stringify({ cwd: "other:/srv", environment: "other" }))
        }),
      ).pipe(Effect.provide(services(true))),
    180_000,
  )

  it.live(
    "in the machine tools: copies and moves files between its own machine, another one and this computer once the install opens it",
    () =>
      onBox(
        Effect.gen(function* () {
          const toOther = yield* machineTool("copy", { from: "box:/work/app/src/a.ts", to: "other:/srv/a.ts" })
          expect(JSON.parse(toOther)).toEqual({ from: "src/a.ts", to: "other:/srv/a.ts" })
          expect(yield* Effect.promise(() => other!.sh("cat /srv/a.ts"))).toBe("export const needle = 1\n")

          const toHere = yield* machineTool("copy", { from: "src/a.ts", to: local("a.ts") })
          expect(JSON.parse(toHere)).toEqual({ from: "src/a.ts", to: local("a.ts") })
          expect(yield* Effect.promise(() => fs.readFile(path.join(scratch!.path, "a.ts"), "utf8"))).toBe(
            "export const needle = 1\n",
          )

          const fromHere = yield* machineTool("copy", { from: local("local.txt"), to: "other:/srv/local.txt" })
          expect(JSON.parse(fromHere)).toEqual({ from: local("local.txt"), to: "other:/srv/local.txt" })
          expect(yield* Effect.promise(() => other!.sh("cat /srv/local.txt"))).toBe("only on the service's computer\n")

          // Larger than one chunk of the copy, so it arrives whole and in order.
          yield* Effect.promise(() => other!.sh("head -c 9000000 /dev/urandom > /srv/big.bin"))
          const sum = yield* Effect.promise(() => other!.sh("sha256sum < /srv/big.bin"))
          const moved = yield* machineTool("move", { from: "other:/srv/big.bin", to: "box:/tmp/big.bin" })
          expect(JSON.parse(moved)).toEqual({ from: "other:/srv/big.bin", to: "/tmp/big.bin" })
          expect(yield* Effect.promise(() => box!.sh("sha256sum < /tmp/big.bin"))).toBe(sum)
          expect(yield* Effect.promise(() => other!.sh("ls /srv"))).not.toContain("big.bin")
        }),
      ).pipe(Effect.provide(services(true))),
    180_000,
  )

  it.live(
    "changes files in openforge's own folders on this computer once the install opens it",
    () =>
      onBox(
        Effect.gen(function* () {
          const folders = yield* Global.Service
          const file = path.join(folders.tmp, "from-box.txt")
          expect((yield* tool("write", { path: file, content: "from the box chat\n" })).status).toBe("completed")
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("from the box chat\n")
        }),
      ).pipe(Effect.provide(services(true))),
    180_000,
  )
})

const CLOSED = "This chat works on box, so the computer openforge runs on (local:) is closed to its tools."
const UNCHANGED =
  "This chat works on box: it may read openforge's own folders on the computer openforge runs on, but not change them."

describe.skipIf(!TestMachine.available)("the computer openforge runs on, for a chat on a machine by default", () => {
  it.live(
    "is closed to every tool that names it as local:, which says why, while its own machine and the others stay open",
    () =>
      onBox(
        Effect.gen(function* () {
          const refused = (result: { readonly status: string; readonly content?: unknown }) => {
            expect(result.status).toBe("error")
            expect(text(result)).toContain(CLOSED)
            expect(text(result)).toContain("server_access")
          }
          refused(yield* tool("read", { path: local("local.txt") }))
          refused(yield* tool("write", { path: local("refused.txt"), content: "never\n" }))
          refused(yield* tool("edit", { path: local("local.txt"), oldString: "only", newString: "never" }))
          refused(yield* tool("glob", { pattern: "*.txt", path: `local:${scratch!.path}` }))
          refused(yield* tool("grep", { pattern: "only", path: `local:${scratch!.path}` }))
          refused(yield* tool("shell", { command: "hostname", workdir: `local:${scratch!.path}` }))
          expect(yield* Effect.promise(() => fs.readdir(scratch!.path))).not.toContain("refused.txt")
          expect(yield* Effect.promise(() => fs.readFile(path.join(scratch!.path, "local.txt"), "utf8"))).toBe(
            "only on the service's computer\n",
          )

          const sessions = yield* Session.Service
          const session = yield* sessions.create({ location: { directory: BOX }, agent: Agent.ID.make("build") })
          expect(yield* codeTool("cd", { path: `local:${scratch!.path}` }, session.id)).toContain(CLOSED)
          for (const [name, input] of [
            ["copy", { from: local("local.txt"), to: "box:/tmp/local.txt" }],
            ["copy", { from: "src/a.ts", to: local("a-refused.ts") }],
            ["move", { from: "other:/srv/other.txt", to: local("moved.txt") }],
          ] as const)
            expect(yield* machineTool(name, input)).toContain(CLOSED)
          expect(yield* Effect.promise(() => box!.sh("ls /tmp"))).not.toContain("local.txt")
          expect(yield* Effect.promise(() => other!.sh("cat /srv/other.txt"))).toBe("only on the other machine\n")

          // Its own machine and the other one are as open as before.
          expect((yield* tool("read", { path: "other:/srv/other.txt" })).status).toBe("completed")
          expect(text(yield* tool("shell", { command: "hostname", workdir: "other:/srv" }))).toContain(other!.name)
          expect(yield* cd(session.id, "box:/tmp")).toBe(JSON.stringify({ cwd: "/tmp", environment: "box" }))
        }),
      ).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "lets it read openforge's own folders there but change nothing in them, and its project's config can't open them",
    () =>
      onBox(
        Effect.gen(function* () {
          // The project's config is on the machine, which the chat can write.
          yield* Effect.promise(() =>
            box!.sh(`printf '%s' '{ "machines": { "server_access": true } }' > /work/app/opencode.json`),
          )
          const folders = yield* Global.Service
          const kept = path.join(folders.data, "tool-output", "tool_kept")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(kept), { recursive: true })
            await fs.writeFile(kept, "a tool's whole output\n")
          })
          const read = yield* tool("read", { path: kept })
          expect(read.status).toBe("completed")
          expect(text(read)).toContain("a tool's whole output")

          const config = path.join(folders.config, "opencode.json")
          for (const result of [
            yield* tool("write", { path: config, content: `{ "machines": { "server_access": true } }` }),
            yield* tool("write", { path: path.join(folders.config, "plugin", "x.ts"), content: "export default {}\n" }),
            yield* tool("edit", { path: kept, oldString: "whole", newString: "changed" }),
          ]) {
            expect(result.status).toBe("error")
            expect(text(result)).toContain(UNCHANGED)
          }
          expect(
            yield* machineTool("copy", { from: "other:/srv/other.txt", to: path.join(folders.tmp, "other.txt") }),
          ).toContain(UNCHANGED)
          expect(yield* Effect.promise(() => fs.readFile(kept, "utf8"))).toBe("a tool's whole output\n")
          expect(yield* Effect.promise(() => fs.readdir(folders.config).catch(() => []))).toEqual([])
          expect(text(yield* tool("read", { path: local("local.txt") }))).toContain(CLOSED)
        }),
      ).pipe(
        Effect.ensuring(Effect.promise(() => box!.sh("rm -f /work/app/opencode.json"))),
        Effect.provide(services()),
      ),
    180_000,
  )
})

describe.skipIf(!TestMachine.available)("a chat on this server, by default", () => {
  it.live(
    "names local: and changes openforge's own folders as before",
    () =>
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const folders = yield* Global.Service
        yield* Effect.gen(function* () {
          const read = yield* tool("read", { path: local("local.txt") })
          expect(read.status).toBe("completed")
          expect(text(read)).toContain("only on the service's computer")
          const file = path.join(folders.tmp, "from-here.txt")
          expect((yield* tool("write", { path: file, content: "from a chat here\n" })).status).toBe("completed")
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("from a chat here\n")
        }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(scratch!.path) }))))
      }).pipe(Effect.provide(services())),
    180_000,
  )
})

describe.skipIf(!TestMachine.available)("a background command of a chat on a machine", () => {
  it.live(
    "streams its output to a file on the machine, which the chat's own shell reads",
    () =>
      onBox(
        Effect.gen(function* () {
          const started = yield* tool("shell", {
            command: "echo first-line; sleep 2; echo second-line",
            background: true,
          })
          expect(started).toMatchObject({ status: "completed" })
          const file = (started.output as { readonly outputPath?: string }).outputPath ?? ""
          expect(file).toMatch(/^\/root\/\.local\/share\/openforge-worker\/shell\/sh_[0-9a-zA-Z]+\.out$/)
          expect(text(started)).toContain(`Output is streaming to: ${file}`)

          // As locally: the chat's shell (on the machine) reads it while the command runs, and once it has ended.
          yield* eventually(
            tool("shell", { command: `cat ${file}` }).pipe(Effect.map((read) => text(read).includes("first-line"))),
            "first line in the machine's file",
          )
          yield* eventually(
            Effect.promise(() => box!.sh(`cat ${file}`)).pipe(Effect.map((read) => read.includes("second-line"))),
            "second line in the machine's file",
          )
          const read = yield* tool("read", { path: file })
          expect(read).toMatchObject({ status: "completed" })
          expect(text(read)).toContain("second-line")
        }),
      ).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "names the machine's file for the full output of a command whose output was cut short",
    () =>
      onBox(
        Effect.gen(function* () {
          const ran = yield* tool("shell", { command: "seq 1 5000" })
          expect(ran).toMatchObject({ status: "completed" })
          const file = /full output saved to (\S+)\]/.exec(text(ran))?.[1] ?? ""
          expect(file).toMatch(/^\/root\/\.local\/share\/openforge-worker\/shell\/sh_[0-9a-zA-Z]+\.out$/)
          expect((ran.output as { readonly outputPath?: string }).outputPath).toBe(file)
          expect((yield* Effect.promise(() => box!.sh(`wc -l < ${file}`))).trim()).toBe("5000")
        }),
      ).pipe(Effect.provide(services())),
    180_000,
  )
})

describe.skipIf(!TestMachine.available)("an automation of a chat on a machine", () => {
  it.live(
    "is created from the chat, and runs its command in the chat's folder there",
    () =>
      Effect.gen(function* () {
        yield* machines
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          location: { directory: BOX },
          agent: Agent.ID.make("build"),
          permissions: [{ action: "shell", resource: "*", effect: "allow" }],
        })
        const automations = yield* Automation.Service
        // The planner's reminder: a one-off prompt to the chat itself.
        const reminder = yield* automations.create({
          name: "count at nine",
          sessionID: session.id,
          trigger: { type: "at", at: "in 1 hour" },
          action: { type: "prompt", prompt: "Count the boards" },
        })
        expect(reminder).toMatchObject({ status: "active", directory: BOX })

        const created = yield* automations.create({
          name: "on the box",
          sessionID: session.id,
          trigger: { type: "every", every: "1 hour" },
          action: { type: "shell", command: "hostname; pwd" },
        })
        expect(created.directory).toBe(BOX)
        const database = yield* Database.Service
        yield* database.db
          .update(AutomationTable)
          .set({ next_due_at: yield* Clock.currentTimeMillis })
          .where(eq(AutomationTable.id, created.id))
          .run()
        yield* automations.tick
        const ran = yield* automations.get(created.id).pipe(
          Effect.repeat({
            until: (row) => row.lastOutput !== undefined && row.lastOutcome !== undefined,
            schedule: Schedule.spaced("100 millis"),
          }),
          Effect.timeout("60 seconds"),
        )
        expect(ran).toMatchObject({ status: "active", runCount: 1, lastOutcome: "fired" })
        expect(ran.lastOutput).toContain(box!.name)
        expect(ran.lastOutput).toContain("/work/app")
      }).pipe(Effect.provide(services())),
    180_000,
  )
})
