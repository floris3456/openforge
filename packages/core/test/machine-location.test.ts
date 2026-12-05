import { afterAll, beforeAll, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachineShell } from "@opencode/core/machine/shell"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { Project } from "@opencode/core/project"
import { Pty } from "@opencode/core/pty"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Shell } from "@opencode/core/shell"
import { Skill } from "@opencode/core/skill"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { Vcs } from "@opencode/core/vcs"
import { initGit } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity, waitForTool } from "./lib/tool"

// Spec, sections 3 and 8: a chat in a folder on a machine (a container this test starts, reached by `docker exec`)
// takes its project, instructions, agents, skills and commands from there, and every tool acts there.

const ORIGIN = "https://github.com/example/remote-app.git"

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
      "mkdir -p /work/app/src /work/app/.opencode/agent /work/app/.opencode/command /work/app/.opencode/skills/hello",
      "cd /work/app",
      "git init -q",
      `git remote add origin ${ORIGIN}`,
      "printf '# Remote rules\\nAlways say box.\\n' > AGENTS.md",
      "printf -- '---\\ndescription: Helps on the box\\n---\\nYou help.\\n' > .opencode/agent/helper.md",
      "printf -- '---\\ndescription: Says hi on the box\\n---\\nSay hi.\\n' > .opencode/command/hi.md",
      "printf -- '---\\nname: hello\\ndescription: Greets from the box\\n---\\nGreet.\\n' > .opencode/skills/hello/SKILL.md",
      "printf 'export const needle = 1\\n' > src/a.ts",
      // Formatting is on in the project's config, read there, with a formatter only the machine has.
      `printf '{"formatter": true}\\n' > opencode.json`,
      'printf \'#!/bin/sh\\n[ "$1" = -w ] && printf "formatted on the box\\\\n" > "$2"\\n\' > /usr/local/bin/shfmt',
      "chmod +x /usr/local/bin/shfmt",
      "git add -A",
      "git -c user.name=t -c user.email=t@example.com commit -qm init",
      "mkdir -p /root/.claude && printf 'Remote user rules\\n' > /root/.claude/CLAUDE.md",
      // The remote user's own openforge folder: its instructions, agents and skills count; its settings don't.
      "mkdir -p /root/.config/openforge/agent /root/.config/openforge/skills/box-wide",
      "printf 'Remote global rules\\n' > /root/.config/openforge/AGENTS.md",
      "printf -- '---\\ndescription: Carries things on the box\\n---\\nCarry.\\n' > /root/.config/openforge/agent/porter.md",
      "printf -- '---\\nname: box-wide\\ndescription: Known all over the box\\n---\\nKnow.\\n' > /root/.config/openforge/skills/box-wide/SKILL.md",
      `printf '{"username": "remote-settings"}\\n' > /root/.config/openforge/opencode.json`,
    ].join("\n"),
  )
}, 120_000)

afterAll(async () => {
  await machine?.stop()
  await scratch?.[Symbol.asyncDispose]()
})

/** The worker a service brings: by default this checkout's, as release `test-1`. */
type Release = { readonly file: string; readonly version: string }

const services = (global: Layer.Layer<Global.Service> = tempGlobalLayer, database?: string, release?: Release) =>
  AppNodeBuilder.build(
    LayerNode.group([
      LocationServiceMap.node,
      Machines.node,
      MachineCommand.node,
      MachineShell.node,
      MachinePlace.node,
      Project.node,
    ]),
    [
      Global.node.replace(global),
      ...(database ? [Database.node.replace(Database.configured({ path: database }))] : []),
      Watcher.node.replace(Watcher.configured({ enabled: true })),
      offlineModels,
      Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
      MachineCommand.node.replace(
        MachineCommand.configured({ worker: release ?? { file: worker, version: "test-1" }, wait: "40 seconds" }),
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

/** The Location `box:/work/app` (or another folder there), its machine added with the container's command. */
const onMachine = <A, E, R>(body: Effect.Effect<A, E, R>, directory = "/work/app") =>
  Effect.gen(function* () {
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const id = (yield* machines.list()).some((known) => known.id === "box")
      ? Environment.ID.make("box")
      : yield* machines.add("box")
    yield* commands.set(id, machine!.command)
    const locations = yield* LocationServiceMap.Service
    return yield* body.pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(`box:${directory}`) }))),
    )
  })

/** The service's own folders, whose config folder holds instructions and an agent: on the machine the remote user's stand in. */
const serviceGlobal = Layer.unwrap(
  Effect.acquireRelease(
    Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "machine-service-"))),
    (home) => Effect.promise(() => fs.rm(home, { recursive: true, force: true })),
  ).pipe(
    Effect.flatMap((home) =>
      Effect.promise(async () => {
        const config = path.join(home, "config")
        await fs.mkdir(path.join(config, "agent"), { recursive: true })
        await fs.writeFile(path.join(config, "AGENTS.md"), "Service-wide rules\n")
        await fs.writeFile(path.join(config, "agent", "local-only.md"), "---\ndescription: Local\n---\nL.\n")
        return Global.layerWith({
          data: path.join(home, "data"),
          cache: path.join(home, "cache"),
          config,
          state: path.join(home, "state"),
          tmp: path.join(home, "tmp"),
          bin: path.join(home, "cache", "bin"),
          log: path.join(home, "data", "log"),
          repos: path.join(home, "data", "repos"),
        })
      }),
    ),
  ),
)

const sessionID = Session.ID.make("ses_machine_location_test")

const tool = (name: string, input: unknown) =>
  Effect.gen(function* () {
    const registry = yield* Tool.Service
    yield* waitForTool(registry, name, 20_000)
    return yield* executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id: `call-${name}-${crypto.randomUUID()}`, name, input },
    })
  })

const output = (result: { readonly output?: unknown; readonly content?: unknown }) => JSON.stringify(result)

describe.skipIf(!TestMachine.available)("a chat in a folder on a machine", () => {
  it.live(
    "takes its project from the machine, with the identity a local chat in the same folder has",
    () =>
      Effect.gen(function* () {
        const local = yield* Effect.acquireRelease(
          Effect.promise(() => tmpdir()),
          (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
        )
        yield* Effect.promise(async () => {
          await initGit(local.path)
          Bun.spawnSync(["git", "-C", local.path, "remote", "add", "origin", ORIGIN])
        })
        const projects = yield* Project.Service
        const here = yield* projects.resolve(AbsolutePath.make(local.path), { persist: false })
        const location = yield* onMachine(Location.Service)
        expect(location.machine).toBe("box")
        expect(location.directory).toBe(AbsolutePath.make("/work/app"))
        expect(location.project.id).toBe(here.id)
        expect(location.remote).toBe("github.com/example/remote-app")
        expect(Location.ref(location).directory).toBe(AbsolutePath.make("box:/work/app"))
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "reads its instructions, agents, commands and skills on the machine",
    () =>
      Effect.gen(function* () {
        yield* onMachine(
          Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const discovery = yield* InstructionDiscovery.Service
            const agents = yield* Agent.Service
            const commands = yield* Command.Service
            const skills = yield* Skill.Service
            const instructions = yield* discovery.list()
            const files = Array.isArray(instructions) ? instructions : []
            expect(files.find((file) => file.path === "/work/app/AGENTS.md")?.content).toContain("Always say box.")
            expect(files.find((file) => file.path === "/root/.config/openforge/AGENTS.md")?.content).toBe(
              "Remote global rules\n",
            )
            expect(files.some((file) => file.content.includes("Service-wide rules"))).toBe(false)
            const agentIDs = (yield* agents.list()).map((agent) => String(agent.id))
            expect(agentIDs).toEqual(expect.arrayContaining(["helper", "porter"]))
            expect(agentIDs).not.toContain("local-only")
            expect((yield* commands.list()).map((command) => command.name)).toContain("hi")
            expect((yield* skills.list()).map((skill) => String(skill.name))).toEqual(
              expect.arrayContaining(["hello", "box-wide"]),
            )
            const config = yield* Config.Service
            expect(
              (yield* config.entries()).some(
                (entry) => entry.type === "document" && (entry.path ?? "").startsWith("/root/.config/openforge"),
              ),
            ).toBe(false)
          }),
        )
      }).pipe(Effect.provide(services(serviceGlobal))),
    180_000,
  )

  it.live(
    "acts there with every file tool, search and the shell",
    () =>
      Effect.gen(function* () {
        yield* onMachine(
          Effect.gen(function* () {
            const read = yield* tool("read", { path: "src/a.ts" })
            expect(read).toMatchObject({ status: "completed" })
            expect(output(read)).toContain("needle")
            expect((yield* tool("write", { path: "src/b.ts", content: "export const b = 2\n" })).status).toBe(
              "completed",
            )
            expect(yield* Effect.promise(() => machine!.sh("cat /work/app/src/b.ts"))).toBe("export const b = 2\n")
            const edit = yield* tool("edit", { path: "src/b.ts", oldString: "b = 2", newString: "b = 3" })
            expect(edit).toMatchObject({ status: "completed" })
            expect(yield* Effect.promise(() => machine!.sh("cat /work/app/src/b.ts"))).toBe("export const b = 3\n")
            const glob = yield* tool("glob", { pattern: "src/*.ts" })
            expect(glob).toMatchObject({ status: "completed" })
            expect(output(glob)).toContain("b.ts")
            const grep = yield* tool("grep", { pattern: "needle" })
            expect(grep).toMatchObject({ status: "completed" })
            expect(output(grep)).toContain("a.ts")
            const write = yield* tool("write", { path: "run.sh", content: "echo   hi\n" })
            expect(write).toMatchObject({ status: "completed" })
            expect(yield* Effect.promise(() => machine!.sh("cat /work/app/run.sh"))).toBe("formatted on the box\n")
            const shell = yield* tool("shell", { command: "hostname; cat /etc/debian_version; pwd" })
            expect(shell).toMatchObject({ status: "completed" })
            expect(output(shell)).toContain(machine!.name)
            expect(output(shell)).toContain("/work/app")
          }),
        )
      }).pipe(Effect.provide(services())),
    240_000,
  )

  it.live(
    "acts there in a folder whose path is the service's temp folder's, such as one in /tmp",
    () =>
      Effect.gen(function* () {
        // The service's temp folder is often /tmp, as the machine's is: the machine's folder is still the machine's.
        const directory = path.posix.join(os.tmpdir(), `machine-scratch-${crypto.randomUUID()}`)
        yield* Effect.promise(() =>
          machine!.sh(`mkdir -p ${directory} && printf 'only on the box\\n' > ${directory}/a.txt`),
        )
        yield* onMachine(
          Effect.gen(function* () {
            const read = yield* tool("read", { path: "a.txt" })
            expect(read).toMatchObject({ status: "completed" })
            expect(output(read)).toContain("only on the box")
            expect((yield* tool("write", { path: "b.txt", content: "written there\n" })).status).toBe("completed")
            expect(yield* Effect.promise(() => machine!.sh(`cat ${directory}/b.txt`))).toBe("written there\n")
            const shell = yield* tool("shell", { command: "hostname; pwd" })
            expect(output(shell)).toContain(machine!.name)
            expect(output(shell)).toContain(directory)
          }),
          directory,
        )
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "keeps git status, diffs and snapshots on the machine",
    () =>
      Effect.gen(function* () {
        yield* onMachine(
          Effect.gen(function* () {
            yield* Effect.promise(() => machine!.sh("printf 'export const needle = 2\\n' > /work/app/src/a.ts"))
            const vcs = yield* Vcs.Service
            const status = yield* vcs.status()
            expect(status.map((file) => file.file)).toContain("src/a.ts")
            const snapshot = yield* Snapshot.Service
            const before = yield* snapshot.capture()
            expect(before).toBeDefined()
            yield* Effect.promise(() => machine!.sh("printf 'export const needle = 3\\n' > /work/app/src/a.ts"))
            const after = yield* snapshot.capture()
            const diff = yield* snapshot.diff({ from: before!, to: after! })
            expect(diff.map((file) => file.file)).toContain("src/a.ts")
            // The snapshot repository is on the machine, where its git runs.
            expect(
              yield* Effect.promise(() => machine!.sh("ls /root/.local/share/openforge-worker/snapshot")),
            ).not.toBe("")
            yield* Effect.promise(() => machine!.sh("cd /work/app && git checkout -q -- src/a.ts"))
          }),
        )
      }).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "runs terminals and watches files there",
    () =>
      Effect.gen(function* () {
        yield* onMachine(
          Effect.gen(function* () {
            const terminals = yield* Pty.Service
            const terminal = yield* terminals.create({
              command: "sh",
              args: ["-c", "hostname; pwd; read line; echo got-$line"],
            })
            expect(terminal.cwd).toBe("/work/app")
            const screen = { text: "" }
            const ended = yield* Deferred.make<number | undefined>()
            const attached = yield* terminals.attach(terminal.id, {
              onData: (chunk) => {
                screen.text += chunk
              },
              onEnd: (event) => Deferred.doneUnsafe(ended, Exit.succeed(event.exitCode)),
            })
            screen.text += attached.replay
            attached.activate()
            attached.write("typed\n")
            expect(yield* Deferred.await(ended).pipe(Effect.timeout("20 seconds"))).toBe(0)
            expect(screen.text).toContain(machine!.name)
            expect(screen.text).toContain("/work/app")
            expect(screen.text).toContain("got-typed")
            // The watcher a Location on the machine stands on.
            const places = yield* MachinePlace.Service
            const placed = yield* places.services(Environment.ID.make("box"))
            const watcher = Context.get(placed, Watcher.Service)
            const changes = yield* watcher.subscribe({ path: "/work/app", type: "directory" })
            const seen = yield* changes.pipe(
              Stream.filter((change) => change.path === "/work/app/watched.txt"),
              Stream.take(1),
              Stream.runCollect,
              Effect.timeout("20 seconds"),
              Effect.forkChild({ startImmediately: true }),
            )
            // The watch starts on the machine asynchronously: a file written until a change arrives proves it is live.
            const deadline = Date.now() + 20_000
            while (!seen.pollUnsafe() && Date.now() < deadline) {
              yield* Effect.promise(() => machine!.sh("date > /work/app/watched.txt"))
              yield* Effect.sleep("100 millis")
            }
            expect((yield* Fiber.join(seen)).length).toBe(1)
          }),
        )
      }).pipe(Effect.provide(services())),
    180_000,
  )
})

describe.skipIf(!TestMachine.available)("moving a chat to a machine", () => {
  it.live(
    "finds the folder there, from its name or from a path on the machine the chat is on",
    () =>
      Effect.gen(function* () {
        yield* onMachine(Effect.void)
        const places = yield* MachinePlace.Service
        const named = yield* places.destination("/home/someone/project", "box:/work/app/src")
        expect(named).toMatchObject({ _tag: "found", directory: "box:/work/app/src", resolved: { machine: "box" } })
        const relative = yield* places.destination("box:/work/app/src", "..")
        expect(relative).toMatchObject({ _tag: "found", directory: "box:/work/app" })
        expect(yield* places.destination("box:/work/app", "~")).toMatchObject({ _tag: "found", directory: "box:/root" })
        expect(yield* places.destination("box:/work/app", "nowhere")).toMatchObject({ _tag: "missing" })
        expect(yield* places.destination("box:/work/app", "AGENTS.md")).toMatchObject({ _tag: "file" })
        expect(yield* places.destination("/home/someone/a", "/home/someone/b")).toBeUndefined()
      }).pipe(Effect.provide(services())),
    120_000,
  )
})

/** A service's own folders and database, which a restart keeps. */
const serviceHome = Effect.gen(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
  )
  return {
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

const counting = (name: string) =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    return yield* shell.create({ command: `for i in 1 2 3 4 5 6 7 8; do echo ${name}-$i; sleep 1; done` })
  })

const finished = (id: Shell.ID) =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const done = yield* shell.wait(id).pipe(Effect.timeout("60 seconds"))
    return { done, lines: (yield* shell.output(id)).output.split("\n").filter(Boolean) }
  })

describe.skipIf(!TestMachine.available)("a command on a machine", () => {
  it.live(
    "keeps running through a dropped link and a service restart, and its call gets all of its output",
    () =>
      Effect.gen(function* () {
        // Two services, one after the other, on the same database and folders: a restart.
        const { global, database } = yield* serviceHome
        const first = yield* Scope.make()
        const before = yield* Layer.buildWithScope(services(global, database), first)
        const info = yield* onMachine(
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            return yield* shell.create({ command: "for i in 1 2 3 4 5 6; do echo line-$i; sleep 1; done" })
          }),
        ).pipe(Effect.provide(before))
        expect(info.status).toBe("running")
        expect(yield* Effect.promise(() => machine!.sh("ps -eo args"))).toContain("for i in 1 2 3 4 5 6")

        // The link drops while it runs.
        yield* Effect.sleep("1500 millis")
        yield* Context.get(before, MachineCommand.Service).drop(Environment.ID.make("box"))
        yield* Effect.sleep("1 second")

        // The service stops while it runs; the next one takes it up from the machine.
        yield* Scope.close(first, Exit.void)
        expect(yield* Effect.promise(() => machine!.sh("ps -eo args"))).toContain("for i in 1 2 3 4 5 6")
        const result = yield* onMachine(
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const done = yield* shell.wait(info.id).pipe(Effect.timeout("60 seconds"))
            return { done, output: yield* shell.output(info.id) }
          }),
        ).pipe(Effect.provide(services(global, database)))
        expect(result.done).toMatchObject({ status: "exited", exit: 0 })
        expect(result.output.output.split("\n").filter(Boolean)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `line-${n}`))
      }),
    180_000,
  )

  it.live(
    "keeps running through an upgrade: the next release's worker takes it up from the earlier one's, and its call gets all of its output",
    () =>
      Effect.gen(function* () {
        // One service, then the next release of it on the same database and folders: each brings a worker of its own
        // release, so the second links to a daemon of its own while the first one's runs on with the command.
        const { global, database } = yield* serviceHome
        const release = (version: string) =>
          Effect.promise(() => TestMachine.workerScript(scratch!.path, version)).pipe(
            Effect.map((file): Release => ({ file, version })),
          )
        const earlier = yield* release("rel-1")
        const later = yield* release("rel-2")
        const first = yield* Scope.make()
        const before = yield* Layer.buildWithScope(services(global, database, earlier), first)
        const info = yield* onMachine(
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            return yield* shell.create({ command: "for i in 1 2 3 4 5 6; do echo step-$i; sleep 1; done" })
          }),
        ).pipe(Effect.provide(before))
        expect(info.status).toBe("running")
        yield* Effect.sleep("1500 millis")
        yield* Scope.close(first, Exit.void)

        const result = yield* onMachine(finished(info.id)).pipe(Effect.provide(services(global, database, later)))
        expect(result.done).toMatchObject({ status: "exited", exit: 0 })
        expect(result.lines).toEqual([1, 2, 3, 4, 5, 6].map((n) => `step-${n}`))
        // Both releases' daemons ran for this service.
        const daemons = yield* Effect.promise(() => machine!.sh("ls /tmp/openforge-worker-0"))
        expect(daemons).toMatch(/rel-1-[0-9a-f]{12}\.sock/)
        expect(daemons).toMatch(/rel-2-[0-9a-f]{12}\.sock/)
      }),
    180_000,
  )

  it.live(
    "keeps running while another service works on the machine as the same user, through either one's reconnects and a restart",
    () =>
      Effect.gen(function* () {
        // Two services at once, each with its own database and folders, both reaching the container as root.
        const mine = yield* serviceHome
        const theirs = yield* serviceHome
        const first = yield* Scope.make()
        const before = yield* Layer.buildWithScope(services(mine.global, mine.database), first)
        const other = yield* Layer.build(services(theirs.global, theirs.database))
        const box = Environment.ID.make("box")
        const own = yield* onMachine(counting("own")).pipe(Effect.provide(before))
        const their = yield* onMachine(counting("their")).pipe(Effect.provide(other))

        // Each one's link drops while both commands run, then this service restarts on its database.
        yield* Effect.sleep("1500 millis")
        yield* Context.get(other, MachineCommand.Service).drop(box)
        yield* Effect.sleep("1 second")
        yield* Context.get(before, MachineCommand.Service).drop(box)
        yield* Effect.sleep("1 second")
        yield* Scope.close(first, Exit.void)
        const after = services(mine.global, mine.database)

        const results = yield* Effect.all(
          [
            onMachine(finished(own.id)).pipe(Effect.provide(after)),
            onMachine(finished(their.id)).pipe(Effect.provide(other)),
          ],
          { concurrency: 2 },
        )
        expect(results.map((result) => result.done)).toMatchObject([
          { status: "exited", exit: 0 },
          { status: "exited", exit: 0 },
        ])
        expect(results.map((result) => result.lines)).toEqual(
          ["own", "their"].map((name) => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${name}-${n}`)),
        )
      }),
    180_000,
  )
})
