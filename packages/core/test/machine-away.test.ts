import { describe, expect } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Environments } from "@opencode/core/environments"
import { Location } from "@opencode/core/location"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { AbsolutePath } from "@opencode/core/schema"
import { Shell } from "@opencode/core/shell"
import { location } from "./fixture/location"
import { pidIn } from "./fixture/pid-file"
import * as TestMachine from "./fixture/test-machine"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// Workspace task 1hy4c2s0r15y: a service that restarts while a machine can't be reached must not take the commands that
// run there for gone. The machine is a stand-in (`env HOME=…` on this computer) that refuses while the file `away` is there.

const BOX = Environment.ID.make("box")

type Services = Shell.Service | MachineCommand.Service | Machines.Service | Environments.Service | MachinePlace.Service

const setup = Effect.fnUntraced(function* () {
  const tmp = yield* tmpdirScoped()
  const at = (name: string) => path.join(tmp.path, name)
  yield* Effect.promise(() => Promise.all(["project", "home", "service"].map((name) => fs.mkdir(at(name)))))
  yield* Effect.addFinalizer(() => TestMachine.stopDaemons(at("sockets")))
  const command = [
    "sh",
    "-c",
    `[ -e ${at("away")} ] && { echo "ssh: connect to host box port 22: Connection refused" >&2; exit 255; }; exec "$@"`,
    "sh",
    "env",
    `HOME=${at("home")}`,
    `OPENFORGE_WORKER_DIR=${at("sockets")}`,
    `PATH=${process.env.PATH}`,
  ]
  const data = at("service")
  /** One run of the service, of a release: on the same database and folders as the one before. */
  const service = <A, E>(version: string, effect: Effect.Effect<A, E, Services>) =>
    effect.pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([Shell.node, Environments.node, Machines.node, MachineCommand.node, MachinePlace.node]),
          [
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(at("project")) })),
              ),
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
            Database.node.replace(Database.configured({ path: path.join(data, "opencode.db") })),
            ...TestMachine.service(tmp.path, { version, downWait: "300 millis" }),
          ],
        ),
      ),
      Effect.scoped,
    )
  const put = (name: string) => Effect.promise(() => fs.writeFile(at(name), ""))
  const take = (name: string) => Effect.promise(() => fs.rm(at(name)))
  /** Runs until the file `name` is there, then says so and ends with `code`. */
  const runs = Effect.fnUntraced(function* (name: string, code: number) {
    const shell = yield* Shell.Service
    const environment = yield* (yield* Environments.Service).lookup(BOX)
    const script = `until [ -e ${at(name)} ]; do sleep 0.05; done; echo ${name} came; touch ${at(`${name}-ended`)}; exit ${code}`
    return yield* shell.create({ command: script, cwd: at("home"), environment })
  })
  const first = <A, E>(effect: Effect.Effect<A, E, Services>) =>
    service(
      "test-1",
      Effect.gen(function* () {
        const id = yield* (yield* Machines.Service).add("box")
        yield* (yield* MachineCommand.Service).set(id, command)
        return yield* effect
      }),
    )
  return { at, service, first, put, take, runs }
})

const until = (what: string, holds: () => boolean) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 30_000
    while (!holds()) {
      if (Date.now() > deadline) return yield* Effect.die(new Error(`not in 30 s: ${what}`))
      yield* Effect.sleep("20 millis")
    }
  })

const ended = Effect.fnUntraced(function* (info: Shell.Info) {
  const shell = yield* Shell.Service
  const result = yield* shell.result(info).pipe(Effect.timeout("40 seconds"))
  return { status: result.info.status, exit: result.info.exit, output: result.capture?.output }
})

describe("a service that starts while a machine can't be reached", () => {
  it.live(
    "keeps the commands there running, and gives each one's real end once the machine is back",
    () =>
      Effect.gen(function* () {
        const { at, service, first, put, take, runs } = yield* setup()
        const [through, meanwhile] = yield* first(Effect.all([runs("through", 0), runs("meanwhile", 3)]))
        yield* put("away")
        yield* service(
          "test-1",
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const commands = yield* MachineCommand.Service
            const status = (info: Shell.Info) => Effect.map(shell.get(info.id), (found) => found.status)
            yield* until("the machine refuses", () => commands.state(BOX)?._tag === "Reconnecting")
            yield* Effect.sleep("1 second")
            expect(yield* Effect.all([status(through), status(meanwhile)])).toEqual(["running", "running"])
            yield* put("meanwhile")
            yield* until("it ended there", () => existsSync(at("meanwhile-ended")))
            yield* take("away")
            expect(yield* ended(meanwhile)).toEqual({ status: "exited", exit: 3, output: "meanwhile came\n" })
            expect(yield* status(through)).toBe("running")
            yield* put("through")
            expect(yield* ended(through)).toEqual({ status: "exited", exit: 0, output: "through came\n" })
          }),
        )
      }),
    120_000,
  )

  it.live(
    "waits for the earlier release's worker that is too busy to answer, through a lost link too",
    () =>
      Effect.gen(function* () {
        const { at, service, first, put, runs } = yield* setup()
        const info = yield* first(runs("through", 4))
        const names = yield* Effect.promise(() => fs.readdir(at("sockets")))
        const daemon = yield* Effect.promise(() =>
          pidIn(path.join(at("sockets"), names.find((name) => name.startsWith("test-1-") && name.endsWith(".pid"))!)),
        )
        process.kill(daemon, "SIGSTOP")
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(daemon, "SIGCONT")
            } catch {}
          }),
        )
        yield* service(
          "test-2",
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const commands = yield* MachineCommand.Service
            const status = Effect.map(shell.get(info.id), (found) => found.status)
            yield* until("the link is up", () => commands.state(BOX)?._tag === "Connected")
            yield* Effect.sleep("500 millis")
            yield* commands.drop(BOX)
            yield* Effect.sleep("500 millis")
            expect(yield* status).toBe("running")
            yield* until("the link is up again", () => commands.state(BOX)?._tag === "Connected")
            yield* Effect.sleep("4 seconds")
            expect(yield* status).toBe("running")
            process.kill(daemon, "SIGCONT")
            yield* put("through")
            expect(yield* ended(info)).toEqual({ status: "exited", exit: 4, output: "through came\n" })
          }),
        )
      }),
    120_000,
  )

  it.live(
    "ends a command whose machine is removed while it is away",
    () =>
      Effect.gen(function* () {
        const { service, first, put, runs } = yield* setup()
        const info = yield* first(runs("through", 0))
        yield* put("away")
        yield* service(
          "test-1",
          Effect.gen(function* () {
            const commands = yield* MachineCommand.Service
            yield* until("the machine refuses", () => commands.state(BOX)?._tag === "Reconnecting")
            const reached = yield* commands.reached(BOX).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
            yield* commands.remove(BOX)
            expect((yield* Fiber.join(reached)).reason).toBe("no command reaches it")
            expect((yield* ended(info)).status).toBe("killed")
          }),
        )
        yield* put("through")
      }),
    120_000,
  )
})

describe("a machine that goes away once it was reached", () => {
  it.live(
    "can't be reached for a folder not opened before, rather than lacking it",
    () =>
      Effect.gen(function* () {
        const { at, first, put, take } = yield* setup()
        yield* first(
          Effect.gen(function* () {
            const commands = yield* MachineCommand.Service
            const places = yield* MachinePlace.Service
            expect((yield* places.resolve(BOX, at("home")))?.directory).toBe(AbsolutePath.make(at("home")))
            yield* put("away")
            yield* commands.drop(BOX)
            yield* until("the machine refuses", () => commands.state(BOX)?._tag === "Reconnecting")
            expect(yield* places.resolve(BOX, at("project")).pipe(Effect.flip)).toMatchObject({
              _tag: "Machine.Unreachable",
              machine: "box",
            })
            yield* take("away")
            yield* commands.reached(BOX)
            expect((yield* places.resolve(BOX, at("project")))?.directory).toBe(AbsolutePath.make(at("project")))
            expect(yield* places.resolve(BOX, at("missing"))).toBeUndefined()
          }),
        )
      }),
    120_000,
  )
})
