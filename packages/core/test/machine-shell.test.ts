import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environment/environments"
import { Location } from "@opencode/core/location"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { AbsolutePath } from "@opencode/core/schema"
import { Shell } from "@opencode/core/shell"
import { location } from "./fixture/location"
import * as TestMachine from "./fixture/test-machine"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The machine is a stand-in: `env HOME=… SHELL=…` on this computer, with a home of its own. Nothing asks for its link
// before the first command does.

const setup = Effect.fnUntraced(function* (shell: string) {
  const tmp = yield* tmpdirScoped()
  const [project, home, sockets] = ["project", "home", "sockets"].map((name) => path.join(tmp.path, name)) as [
    string,
    string,
    string,
  ]
  yield* Effect.promise(() => Promise.all([project, home].map((folder) => fs.mkdir(folder))))
  yield* Effect.addFinalizer(() => TestMachine.stopDaemons(sockets))
  const data = path.join(tmp.path, "service")
  const services = AppNodeBuilder.build(
    LayerNode.group([Shell.node, Environments.node, Machines.node, MachineCommand.node]),
    [
      Location.node.replace(
        Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(project) }))),
      ),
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
      ...TestMachine.service(tmp.path),
    ],
  )
  const command = [
    "env",
    `HOME=${home}`,
    `OPENFORGE_WORKER_DIR=${sockets}`,
    `PATH=${process.env.PATH}`,
    `SHELL=${shell}`,
  ]
  return { home, services, command }
})

describe("a command on a machine", () => {
  const bash = Bun.which("bash", { PATH: "/bin:/usr/bin" })
  ;(bash ? it.live : it.live.skip)(
    "runs under the machine's own shell from the first one on, which brings the link up",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup(bash!)
        yield* Effect.gen(function* () {
          const machines = yield* Machines.Service
          const commands = yield* MachineCommand.Service
          const shell = yield* Shell.Service
          const id = yield* machines.add("box")
          yield* commands.set(id, machine.command)
          const environment = yield* (yield* Environments.Service).lookup(id)
          const run = Effect.gen(function* () {
            const asked: string[] = []
            const info = yield* shell.create(
              { command: `words=(one two); echo "$0 \${words[1]}"`, cwd: machine.home, environment },
              (invocation) => Effect.sync(() => void asked.push(invocation.shell)),
            )
            const result = yield* shell.result(info)
            return { asked, shell: info.shell, exit: result.info.exit, output: result.capture?.output }
          })
          const own = { asked: [bash!], shell: bash!, exit: 0, output: `${bash!} two\n` }
          expect(commands.state(id)?._tag).not.toBe("Connected")
          expect(yield* run).toEqual(own)
          expect(yield* run).toEqual(own)
        }).pipe(Effect.provide(machine.services))
      }),
    60_000,
  )
})
