import { describe, expect } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Environments } from "@opencode/core/environments"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { MachineLocations } from "@opencode/core/machine/locations"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { MachineShell } from "@opencode/core/machine/shell"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Shell } from "@opencode/core/shell"
import { Tool } from "@opencode/core/tool"
import { offlineModels } from "./fixture/models"
import { pidIn } from "./fixture/pid-file"
import * as TestMachine from "./fixture/test-machine"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity, waitForTool } from "./lib/tool"

// A machine removed and added again under its name is another machine: nothing learnt of the first one may stand for it
// (workspace task 579984dtj3v5). The computers are stand-ins: `env HOME=…` on this one, each with a home of its own.

const setup = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped()
  const data = path.join(tmp.path, "service")
  const computer = (name: string) =>
    Effect.gen(function* () {
      const root = path.join(tmp.path, name)
      const home = path.join(root, "home")
      const sockets = path.join(root, "sockets")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(home, ".claude"), { recursive: true })
        await fs.writeFile(path.join(home, ".claude/CLAUDE.md"), `Rules of ${name}\n`)
      })
      yield* Effect.addFinalizer(() => TestMachine.stopDaemons(sockets))
      return {
        home,
        command: [
          "env",
          `HOME=${home}`,
          `OPENFORGE_WORKER_DIR=${sockets}`,
          `PATH=${process.env.PATH}`,
          "SHELL=/bin/sh",
        ],
      }
    })
  const services = AppNodeBuilder.build(
    LayerNode.group([
      LocationServiceMap.node,
      Environments.node,
      Machines.node,
      MachineCommand.node,
      MachineShell.node,
      MachinePlace.node,
      MachineLocations.node,
    ]),
    [
      Global.node.replace(
        Global.layerWith({
          data,
          cache: data,
          config: data,
          state: data,
          tmp: data,
          bin: data,
          log: data,
          repos: data,
        }),
      ),
      Watcher.node.replace(Watcher.configured({ enabled: true })),
      offlineModels,
      Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
      ...TestMachine.service(tmp.path, { wait: "40 seconds" }),
    ],
  )
  const folder = (name: string) =>
    Effect.promise(async () => {
      const directory = path.join(tmp.path, name)
      await fs.mkdir(path.join(directory, ".opencode/agent"), { recursive: true })
      return directory
    })
  return { services, folder, first: yield* computer("first"), second: yield* computer("second") }
})

const box = Environment.ID.make("box")

const add = (command: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    yield* machines.add(box).pipe(Effect.catchTag("Machines.AlreadyExists", () => Effect.void))
    yield* commands.set(box, command)
  })

/** As the server's route does it. */
const remove = Effect.gen(function* () {
  const commands = yield* MachineCommand.Service
  const machines = yield* Machines.Service
  yield* commands.remove(box)
  yield* machines.remove(box)
})

const at = <A, E, R>(directory: string, body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return yield* body.pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(`box:${directory}`) }))),
    )
  })

const shell = (command: string) =>
  Effect.gen(function* () {
    const registry = yield* Tool.Service
    yield* waitForTool(registry, "shell", 20_000)
    return JSON.stringify(
      yield* executeTool(registry, {
        sessionID: Session.ID.make("ses_machine_readded_test"),
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${crypto.randomUUID()}`, name: "shell", input: { command } },
      }),
    )
  })

const instructions = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const discovery = yield* InstructionDiscovery.Service
  yield* plugins.awaitActivation
  const files = yield* discovery.list()
  return Array.isArray(files) ? files.map((file) => file.content.trim()) : []
})

const agents = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const service = yield* Agent.Service
  yield* plugins.awaitActivation
  return (yield* service.list()).map((agent) => String(agent.id))
})

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

const until = <R>(what: string, ready: Effect.Effect<boolean, unknown, R>) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 20_000
    while (!(yield* ready.pipe(Effect.orElseSucceed(() => false)))) {
      if (Date.now() > deadline) return yield* Effect.die(new Error(`${what}: not within 20 s`))
      yield* Effect.sleep("50 millis")
    }
  })

describe("a machine removed and added again under its name", () => {
  it.live(
    "runs a command in a folder not opened before, and takes the new computer's home",
    () =>
      Effect.gen(function* () {
        const { services, folder, first, second } = yield* setup
        const [before, after] = [yield* folder("before"), yield* folder("after")]
        yield* Effect.gen(function* () {
          yield* add(first.command)
          expect(yield* at(before, shell("echo $HOME"))).toContain(first.home)
          expect(yield* at(before, instructions)).toContain("Rules of first")
          yield* remove
          yield* add(second.command)
          expect(yield* at(after, shell("echo $HOME; pwd"))).toContain(second.home)
          expect(yield* at(after, instructions)).toContain("Rules of second")
          expect(yield* at(after, instructions)).not.toContain("Rules of first")
        }).pipe(Effect.provide(services))
      }),
    120_000,
  )

  it.live(
    "runs a command in a folder opened before, and sees what changes there",
    () =>
      Effect.gen(function* () {
        const { services, folder, first, second } = yield* setup
        const directory = yield* folder("app")
        const agent = (name: string) =>
          Effect.promise(() =>
            fs.writeFile(path.join(directory, `.opencode/agent/${name}.md`), `---\ndescription: ${name}\n---\nx\n`),
          )
        yield* agent("one")
        yield* Effect.gen(function* () {
          yield* add(first.command)
          expect(yield* at(directory, shell("echo $HOME"))).toContain(first.home)
          yield* until("the first agent", at(directory, agents).pipe(Effect.map((ids) => ids.includes("one"))))
          yield* remove
          yield* add(second.command)
          expect(yield* at(directory, shell("echo $HOME"))).toContain(second.home)
          expect(yield* at(directory, instructions)).toContain("Rules of second")
          yield* until("the first agent again", at(directory, agents).pipe(Effect.map((ids) => ids.includes("one"))))
          yield* agent("two")
          yield* until("the second agent", at(directory, agents).pipe(Effect.map((ids) => ids.includes("two"))))
        }).pipe(Effect.provide(services))
      }),
    120_000,
  )

  it.live(
    "ends a command that ran on it, says why, and stops what is left of it once that computer is back",
    () =>
      Effect.gen(function* () {
        const { services, folder, first } = yield* setup
        const directory = yield* folder("app")
        const running = path.join(directory, "running")
        yield* Effect.gen(function* () {
          yield* add(first.command)
          const environments = yield* Environments.Service
          const environment = yield* environments.lookup(box)
          yield* at(
            directory,
            Effect.gen(function* () {
              const commands = yield* Shell.Service
              const info = yield* commands.create(
                {
                  command: `echo $$ > '${running}.part'; mv '${running}.part' '${running}'; exec sleep 300`,
                  cwd: directory,
                  environment,
                },
                () => Effect.void,
              )
              const result = yield* commands.result(info).pipe(Effect.forkChild({ startImmediately: true }))
              yield* until(
                "the command",
                Effect.sync(() => existsSync(running)),
              )
              yield* remove
              const ended = yield* Fiber.join(result).pipe(Effect.timeout("20 seconds"))
              expect(ended.info.status).toBe("killed")
              expect(ended.capture?.killed).toBe("box was removed from this service while it ran")
            }),
          )
          const pid = yield* Effect.promise(() => pidIn(running))
          expect(alive(pid)).toBe(true)
          yield* add(first.command)
          yield* at(directory, shell("true"))
          yield* until(
            "the command's end",
            Effect.sync(() => !alive(pid)),
          )
        }).pipe(Effect.provide(services))
      }),
    120_000,
  )
})

describe("a machine whose command now reaches another computer", () => {
  it.live(
    "takes that computer's home, in a folder opened before and in a new one",
    () =>
      Effect.gen(function* () {
        const { services, folder, first, second } = yield* setup
        const [before, after] = [yield* folder("before"), yield* folder("after")]
        yield* Effect.gen(function* () {
          yield* add(first.command)
          expect(yield* at(before, instructions)).toContain("Rules of first")
          yield* add(second.command)
          for (const directory of [before, after]) {
            expect(yield* at(directory, shell("echo $HOME"))).toContain(second.home)
            yield* until(
              `the second's rules in ${path.basename(directory)}`,
              at(directory, instructions).pipe(
                Effect.map((rules) => rules.includes("Rules of second") && !rules.includes("Rules of first")),
              ),
            )
          }
        }).pipe(Effect.provide(services))
      }),
    120_000,
  )
})
