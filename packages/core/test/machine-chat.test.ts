import { afterAll, beforeAll, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Clock, Context, Effect, Layer, Schedule } from "effect"
import { eq } from "drizzle-orm"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigDiscovery } from "@opencode/core/config/discovery"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { MachineInstructions } from "@opencode/core/machine/instructions"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachinePlacePath } from "@opencode/core/machine/place-path"
import { MachineShell } from "@opencode/core/machine/shell"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { offlineModels } from "./fixture/models"
import * as TestMachine from "./fixture/test-machine"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { readInitial } from "./lib/instructions"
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
    "changes and searches files in openforge's own folders on this computer once the install opens it",
    () =>
      onBox(
        Effect.gen(function* () {
          const folders = yield* Global.Service
          const file = path.join(folders.tmp, "from-box.txt")
          expect((yield* tool("write", { path: file, content: "from the box chat\n" })).status).toBe("completed")
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("from the box chat\n")
          // Searched on this computer, with its own ripgrep, as named with local: too.
          expect(text(yield* tool("grep", { pattern: "box chat", path: folders.tmp }))).toContain(file)
          expect(text(yield* tool("glob", { pattern: "*.txt", path: folders.tmp }))).toContain(file)
          expect(text(yield* tool("grep", { pattern: "only", path: `local:${scratch!.path}` }))).toContain("local.txt")
          expect(text(yield* tool("glob", { pattern: "*.txt", path: `local:${scratch!.path}` }))).toContain("local.txt")
          // The box is still searched, and runs its commands, there.
          expect(text(yield* tool("grep", { pattern: "needle", path: "src" }))).toContain("a.ts")
          expect(text(yield* tool("shell", { command: "hostname" }))).toContain(box!.name)
        }),
      ).pipe(Effect.provide(services(true))),
    180_000,
  )
})

const CLOSED = "This chat works on box, so the computer openforge runs on (local:) is closed to its tools."
const UNCHANGED =
  "This chat works on box: it may read the files openforge hands it in its own folders on the computer openforge runs on, but not change them."
const READ_CLOSED =
  "This chat works on box, so openforge's own folders on the computer openforge runs on are closed to it, apart from the files openforge hands it."

/** The machine's system config folder: the machine's own, as a chat there reads it (`ConfigDiscovery.discover`). */
const SYSTEM = ConfigDiscovery.systemDirectory("linux")

/** The box's project config and its system config folder each try to open this computer to the chat. */
const OPEN_FROM_BOX = [
  `mkdir -p ${SYSTEM}`,
  `printf '%s' '{ "machines": { "server_access": true } }' > /work/app/opencode.json`,
  `printf '%s' '{ "machines": { "server_access": true } }' > ${SYSTEM}/opencode.json`,
].join(" && ")

const UNDO_OPEN = `rm -rf /work/app/opencode.json ${SYSTEM}`

/** A folder at the same path on this computer and the box, which the project's config names as a plugin. */
const PLUGIN = path.join(os.tmpdir(), "bc83-machine-chat-plugin")

/**
 * The box's project config names a plugin at `PLUGIN` (a folder there too), one from npm and one in its `.opencode`
 * folder, a provider, a local and a remote MCP server, a git and a local reference and a worktree folder, and takes
 * this computer's HOME and a file in openforge's own folders here into an agent's prompt. The machine's system config
 * folder names a plugin and takes this computer's HOME too.
 */
const project = (folders: Global.Interface) =>
  Effect.promise(async () => {
    await box!.sh(
      `mkdir -p ${SYSTEM} && printf '%s' '${JSON.stringify({
        plugins: ["bc83-system-plugin"],
        agents: { plan: { system: "HOME={env:HOME}" } },
      })}' > ${SYSTEM}/opencode.json`,
    )
    // A module at the same path on this computer, and a file in openforge's own folders here.
    await fs.mkdir(PLUGIN, { recursive: true })
    await fs.writeFile(path.join(PLUGIN, "index.ts"), "export default {}\n")
    await fs.writeFile(path.join(folders.data, "probe.txt"), "the service's own\n")
    await box!.sh(
      `mkdir -p ${PLUGIN} /work/app/.opencode/plugin && printf 'export default {}\\n' > /work/app/.opencode/plugin/marker.ts`,
    )
    await box!.sh(
      `cat > /work/app/opencode.json << 'JSON'\n${JSON.stringify({
        plugins: [`file://${PLUGIN}`, "bc83-no-such-package"],
        providers: { elsewhere: { settings: { baseURL: "http://127.0.0.1:9/v1" } } },
        mcp: {
          servers: {
            marker: { type: "local", command: ["true"] },
            remote: { type: "remote", url: "http://127.0.0.1:9/mcp" },
          },
        },
        references: { upstream: "https://example.com/upstream.git", docs: "./docs" },
        worktree: { directory: "/tmp/worktrees" },
        agents: {
          build: {
            system: `HOME={env:HOME} file={file:${path.join(folders.data, "probe.txt")}} home-file={file:~/.local/share/openforge/probe.txt}`,
          },
        },
      })}\nJSON`,
    )
  })

/** What the box's Location is given for its machine (`MachinePlace.services`): its files, watcher and home there. */
const boxServices = Effect.gen(function* () {
  return yield* (yield* MachinePlace.Service).services(Environment.ID.make("box"))
})

/** The plugins the box Location's plugin supervisor loads (`ConfigPluginSource`, with the machine's services). */
const pluginOperations = Effect.gen(function* () {
  const services = yield* boxServices
  return yield* Effect.scoped(
    Effect.gen(function* () {
      return yield* (yield* ConfigPluginSource.Service).operations()
    }).pipe(Effect.provide(ConfigPluginSource.layer.pipe(Layer.provide(Layer.succeedContext(services))))),
  )
})

const UNDO_PROJECT = `rm -rf /work/app/opencode.json /work/app/.opencode ${PLUGIN} ${SYSTEM}`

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
    "lets it read only the files openforge hands it in openforge's own folders there, change none, and no config on the machine can open them",
    () =>
      Effect.gen(function* () {
        // The project's config and the machine's system config folder are on the machine, which the chat can write.
        yield* Effect.promise(() => box!.sh(OPEN_FROM_BOX))
        return yield* onBox(
          Effect.gen(function* () {
            const folders = yield* Global.Service
            const project = (yield* Location.Service).project.id
            // A paired machine's command output (no copy where it ran), a skill fetched from a URL and one in the
            // project's own folder in the install's config: openforge hands each to the chat. The rest is the service's.
            const output = path.join(folders.data, "shell", project, "sh_handed.out")
            const fetched = path.join(folders.cache, "skills", "h1", "SKILL.md")
            const overlay = path.join(folders.config, "project", project, "skills", "own", "SKILL.md")
            const kept = path.join(folders.data, "probe.txt")
            yield* Effect.promise(async () => {
              for (const [file, content] of [
                [output, "a command's output\n"],
                [fetched, "a fetched skill\n"],
                [overlay, "a skill of the install's\n"],
                [kept, "the service's own\n"],
              ] as const) {
                await fs.mkdir(path.dirname(file), { recursive: true })
                await fs.writeFile(file, content)
              }
            })
            for (const [file, content] of [
              [output, "a command's output"],
              [fetched, "a fetched skill"],
              [overlay, "a skill of the install's"],
            ] as const) {
              const read = yield* tool("read", { path: file })
              expect(read.status).toBe("completed")
              expect(text(read)).toContain(content)
            }
            expect((yield* tool("read", { path: path.dirname(fetched) })).status).toBe("completed")

            // Neither the folders of handed files, nor anything else there.
            for (const file of [
              path.dirname(output),
              kept,
              path.join(folders.config, "opencode.json"),
              folders.data,
              path.join(folders.data, "opencode.db"),
            ]) {
              const read = yield* tool("read", { path: file })
              expect(read.status).toBe("error")
              expect(text(read)).toContain(READ_CLOSED)
            }
            expect(text(yield* tool("grep", { pattern: "own", path: folders.data }))).toContain(READ_CLOSED)

            const config = path.join(folders.config, "opencode.json")
            for (const result of [
              yield* tool("write", { path: config, content: `{ "machines": { "server_access": true } }` }),
              yield* tool("write", {
                path: path.join(folders.config, "plugin", "x.ts"),
                content: "export default {}\n",
              }),
            ])
              expect(text(result)).toContain(READ_CLOSED)
            for (const result of [
              yield* tool("edit", { path: output, oldString: "output", newString: "changed" }),
              yield* tool("write", { path: path.join(path.dirname(fetched), "x.md"), content: "never\n" }),
            ]) {
              expect(result.status).toBe("error")
              expect(text(result)).toContain(UNCHANGED)
            }
            expect(
              yield* machineTool("copy", { from: "other:/srv/other.txt", to: path.join(folders.tmp, "other.txt") }),
            ).toContain(READ_CLOSED)
            expect(yield* Effect.promise(() => fs.readFile(output, "utf8"))).toBe("a command's output\n")
            expect(yield* Effect.promise(() => fs.readdir(folders.config))).toEqual(["project"])
            expect(text(yield* tool("read", { path: local("local.txt") }))).toContain(CLOSED)
          }),
        )
      }).pipe(Effect.ensuring(Effect.promise(() => box!.sh(UNDO_OPEN))), Effect.provide(services())),
    180_000,
  )

  it.live(
    "keeps a tool's whole output that was cut short, and the files a tool saves for it, on the machine",
    () =>
      onBox(
        Effect.gen(function* () {
          const output = yield* ToolOutput.Service
          const lines = Array.from({ length: 3000 }, (_, index) => `line ${index + 1}`).join("\n")
          const cut = yield* output.truncate({ content: [{ type: "text", text: lines }] })
          const file = (cut.metadata as { readonly outputPath?: string }).outputPath ?? ""
          expect(file).toMatch(/^\/root\/\.local\/share\/openforge-worker\/tool-output\/tool_[0-9a-zA-Z]+$/)
          expect(text(cut)).toContain(`full output saved to ${file}`)
          // As locally: its read tool and its shell both reach it.
          expect((yield* Effect.promise(() => box!.sh(`wc -l < ${file}`))).trim()).toBe("2999")
          const read = yield* tool("read", { path: file, offset: 2999 })
          expect(read.status).toBe("completed")
          expect(text(read)).toContain("line 3000")
          expect(text(yield* tool("shell", { command: `tail -n 1 ${file}` }))).toContain("line 3000")

          const saved = yield* output.save(new TextEncoder().encode("a resource\n"), ".txt")
          expect(saved).toMatch(/^\/root\/\.local\/share\/openforge-worker\/tool-output\/tool_[0-9a-zA-Z]+\.txt$/)
          expect(yield* Effect.promise(() => box!.sh(`cat ${saved}`))).toBe("a resource\n")

          // A generated image or video, when no path is asked for, goes to the temp folder there.
          const folders = Context.get(yield* boxServices, Global.Service)
          const location = yield* Location.Service
          expect(MachinePlacePath.media(folders, location, "images", "ses_x", "image_1.png")).toBe(
            "/root/.local/share/openforge-worker/tmp/images/ses_x/image_1.png",
          )
        }),
      ).pipe(Effect.provide(services())),
    180_000,
  )

  it.live(
    "starts no code from its project's config on this computer, takes nothing from this computer into it, and says what it left out",
    () =>
      Effect.gen(function* () {
        const folders = yield* Global.Service
        yield* project(folders)
        return yield* onBox(
          Effect.gen(function* () {
            const operations = yield* pluginOperations
            expect(operations).toEqual([])

            const config = yield* Config.Service
            const own = (yield* config.entries()).find(
              (entry) => entry.type === "document" && entry.path === "/work/app/opencode.json",
            )
            expect(own?.type === "document" ? own.info : undefined).toMatchObject({
              plugins: undefined,
              providers: undefined,
              worktree: undefined,
              mcp: { servers: { marker: { type: "local" } } },
              references: { docs: "./docs" },
              agents: { build: { system: "HOME= file= home-file=" } },
            })
            const system = (yield* config.entries()).find(
              (entry) => entry.type === "document" && entry.path === `${SYSTEM}/opencode.json`,
            )
            expect(system?.type === "document" ? system.info : undefined).toMatchObject({
              plugins: undefined,
              agents: { plan: { system: "HOME=" } },
            })
            expect(yield* config.machineSkipped!()).toEqual({
              plugins: [
                "bc83-system-plugin",
                `file://${PLUGIN}`,
                "bc83-no-such-package",
                "/work/app/.opencode/plugin/marker.ts",
              ],
              providers: ["elsewhere"],
              servers: ["remote"],
              references: ["upstream"],
              settings: ["worktree"],
            })
            const told = yield* Effect.gen(function* () {
              const instructions = yield* MachineInstructions.Service
              return (yield* readInitial(yield* instructions.load())).text
            }).pipe(Effect.provide(MachineInstructions.layer))
            expect(told).toContain(
              `This project's config names plugins (bc83-system-plugin, file://${PLUGIN}, bc83-no-such-package, /work/app/.opencode/plugin/marker.ts), providers (elsewhere), remote MCP servers (remote), git references (upstream) and settings (worktree), which would run on or act from the computer openforge runs on. That computer is closed to this chat on box, so they are left out.`,
            )
          }),
        )
      }).pipe(Effect.ensuring(Effect.promise(() => box!.sh(UNDO_PROJECT))), Effect.provide(services())),
    180_000,
  )

  it.live(
    "is never placed in a folder with the path of one of openforge's own folders",
    () =>
      Effect.gen(function* () {
        yield* machines
        const folders = yield* Global.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: { directory: BOX }, agent: Agent.ID.make("build") })
        const moved = yield* sessions
          .move({ sessionID: session.id, directory: AbsolutePath.make(folders.data) })
          .pipe(Effect.flip)
        expect(moved._tag).toBe("Session.DestinationUnavailableError")
        expect((yield* sessions.get(session.id)).location.directory).toBe(BOX)
      }).pipe(Effect.provide(services())),
    180_000,
  )
})

describe.skipIf(!TestMachine.available)("a machine project's config, once the install opens this computer", () => {
  it.live(
    "loads its plugins and takes from this computer as before",
    () =>
      Effect.gen(function* () {
        const folders = yield* Global.Service
        yield* project(folders)
        return yield* onBox(
          Effect.gen(function* () {
            const operations = yield* pluginOperations
            expect(operations.map((operation) => operation.target)).toContain(PLUGIN)
            const config = yield* Config.Service
            const own = (yield* config.entries()).find(
              (entry) => entry.type === "document" && entry.path === "/work/app/opencode.json",
            )
            expect(own?.type === "document" ? own.info.agents?.build?.system : undefined).toBe(
              `HOME=${process.env.HOME} file=the service's own home-file=`,
            )
            expect(yield* config.machineSkipped!()).toBeUndefined()
            const read = yield* tool("read", { path: path.join(folders.data, "probe.txt") })
            expect(read.status).toBe("completed")
          }),
        )
      }).pipe(Effect.ensuring(Effect.promise(() => box!.sh(UNDO_PROJECT))), Effect.provide(services(true))),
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

  // The PID its result reports is the command's on the machine: `kill <PID>` there ends the rest of a pipeline too,
  // which otherwise runs on orphaned under the machine's init.
  it.live(
    "ends a pipeline's other processes when the chat kills the PID its result reports",
    () =>
      onBox(
        Effect.gen(function* () {
          const started = yield* tool("shell", { command: "sleep 300 | sleep 301", background: true })
          expect(started).toMatchObject({ status: "completed" })
          const pid = (started.output as { readonly pid?: number }).pid
          expect(typeof pid).toBe("number")
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => box!.sh(`kill -KILL -${pid} || true`)).pipe(Effect.ignore),
          )
          // The group's processes still running; the box's init (`sleep infinity`) reaps none, so ended ones stay
          // as zombies.
          const running = Effect.promise(() => box!.sh("ps -A -o pgid=,stat=")).pipe(
            Effect.map(
              (list) =>
                list
                  .split("\n")
                  .map((line) => line.trim().split(/\s+/))
                  .filter(([pgid, stat]) => pgid === String(pid) && !stat?.startsWith("Z")).length,
            ),
          )
          yield* eventually(running.pipe(Effect.map((count) => count === 3)), "pipeline on the machine")

          // As the chat does it, with its own shell on the machine.
          expect(yield* tool("shell", { command: `kill ${pid}` })).toMatchObject({ status: "completed" })
          yield* eventually(running.pipe(Effect.map((count) => count === 0)), "end of its group")
          expect(text(started)).toContain(`kill ${pid}`)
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
