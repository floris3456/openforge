import { describe, expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Identity } from "@opencode/core/machine/identity"
import { MachineCommand } from "@opencode/core/machine/command"
import { Machines } from "@opencode/core/machine/machines"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Exit, Fiber, Layer } from "effect"
import { ChildProcess } from "effect/process"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// Spec, sections 1, 2 and 4: a machine is a name and the command that reaches it; openforge brings its own worker over
// that command, keeps the link up, reconnects with a backoff, and makes a call wait for the link for a bounded time.
// The machine here is a stand-in: `env HOME=… sh` on this computer, with a home of its own.

const entry = path.resolve(import.meta.dir, "../../cli/src/index.ts")

/** The "binary" a test service brings: a script that runs this checkout's CLI with the Bun running the tests. */
const workerScript = async (directory: string) => {
  const file = path.join(directory, "openforge-worker")
  await fs.writeFile(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(entry)} "$@"\n`)
  await fs.chmod(file, 0o755)
  return file
}

const standIn = (root: string) => [
  "env",
  `HOME=${path.join(root, "home")}`,
  `OPENFORGE_WORKER_DIR=${path.join(root, "sockets")}`,
  `PATH=${process.env.PATH}`,
]

const services = (directory: string, options: MachineCommand.Options) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, Machines.node, Identity.node, MachineCommand.node]), [
    Global.node.replace(
      Global.layerWith({
        data: directory,
        cache: directory,
        config: directory,
        state: directory,
        tmp: directory,
        bin: directory,
        log: directory,
        repos: directory,
      }),
    ),
    Database.node.replace(Database.configured({ path: path.join(directory, "opencode.db") })),
    MachineCommand.node.replace(MachineCommand.configured(options)),
  ])

/** Stops the stand-in machine's daemons, as a machine that stops would. */
const stopDaemons = (root: string) =>
  Effect.promise(async () => {
    const sockets = path.join(root, "sockets")
    const names = await fs.readdir(sockets).catch(() => [])
    for (const name of names.filter((name) => name.endsWith(".pid"))) {
      const pid = Number(await fs.readFile(path.join(sockets, name), "utf8"))
      try {
        process.kill(pid, "SIGTERM")
      } catch {}
    }
  })

const setup = Effect.fnUntraced(function* (options?: Partial<MachineCommand.Options>) {
  const tmp = yield* tmpdirScoped()
  const root = path.join(tmp.path, "machine")
  yield* Effect.promise(() => fs.mkdir(path.join(root, "home"), { recursive: true }))
  const file = yield* Effect.promise(() => workerScript(tmp.path))
  const context = yield* Layer.build(
    services(path.join(tmp.path, "service"), { worker: { file, version: "test-1" }, ...options }),
  )
  yield* Effect.addFinalizer(() => stopDaemons(root))
  const machines = Context.get(context, Machines.Service)
  const command = Context.get(context, MachineCommand.Service)
  const id = yield* machines.add("box")
  return { tmp, root, home: path.join(root, "home"), machines, command, id }
})

describe("machine command", () => {
  test("splits the command as a shell would", () => {
    expect(MachineCommand.split(`ssh cachyos docker exec -i devbox-theorysnap`)).toEqual([
      "ssh",
      "cachyos",
      "docker",
      "exec",
      "-i",
      "devbox-theorysnap",
    ])
    expect(MachineCommand.split(`ssh -o "ProxyJump a b" host 'one two' x\\ y`)).toEqual([
      "ssh",
      "-o",
      "ProxyJump a b",
      "host",
      "one two",
      "x y",
    ])
  })

  test("reconnects at once, then after 1, 2, 4 … up to 30 seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map(MachineCommand.delay)).toEqual([
      0, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ])
  })

  it.live(
    "brings its worker over the command, then reads, writes and runs commands there",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        yield* machine.command.set(machine.id, standIn(machine.root))
        const environment = yield* machine.command.environment(machine.id)
        if (!environment) throw new Error("a machine with a command has an environment")
        const file = path.join(machine.home, "notes", "a.txt")
        yield* environment.files.write(file, new TextEncoder().encode("from the service"))
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("from the service")
        expect(new TextDecoder().decode((yield* environment.files.read(file)).bytes)).toBe("from the service")
        // The worker was brought to the machine's own home, under this release's version.
        expect(
          yield* Effect.promise(() =>
            fs.exists(path.join(machine.home, ".local", "share", "openforge-worker", "test-1", "openforge")),
          ),
        ).toBe(true)
        // Commands start from the machine's environment, not the service's.
        const home = yield* environment.spawner.string(
          ChildProcess.make("sh", ["-c", 'printf %s "$HOME"'], { cwd: machine.home }),
        )
        expect(home).toBe(machine.home)
        expect(yield* environment.home!).toBe(machine.home)
        expect(machine.command.state(machine.id)).toMatchObject({ _tag: "Connected" })
      }),
    60_000,
  )

  it.live(
    "brings this release's worker, and removes another release's that nothing runs from any more",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        const workers = path.join(machine.home, ".local", "share", "openforge-worker")
        const unused = path.join(workers, "test-0", "openforge")
        const busy = path.join(workers, "test-2", "openforge")
        const kept = path.join(workers, "snapshot", "keep")
        yield* Effect.promise(async () => {
          for (const file of [unused, busy, kept]) await fs.mkdir(path.dirname(file), { recursive: true })
          await fs.writeFile(unused, "#!/bin/sh\nexit 9\n", { mode: 0o755 })
          await fs.writeFile(busy, "#!/bin/sh\nsleep 30\n", { mode: 0o755 })
          await fs.writeFile(kept, "")
        })
        // Another service's release, still running there (its daemon, or a command it started).
        const running = Bun.spawn([busy], { stdout: "ignore", stderr: "ignore" })
        yield* Effect.addFinalizer(() => Effect.sync(() => running.kill()))
        yield* machine.command.set(machine.id, standIn(machine.root))
        const environment = yield* machine.command.environment(machine.id)
        yield* environment!.files.mkdir(path.join(machine.home, "made"))
        expect(yield* Effect.promise(() => fs.exists(path.join(machine.home, "made")))).toBe(true)
        expect(yield* Effect.promise(() => fs.exists(path.join(workers, "test-1", "openforge")))).toBe(true)
        expect(yield* Effect.promise(() => fs.exists(path.dirname(unused)))).toBe(false)
        expect(yield* Effect.promise(() => fs.readFile(busy, "utf8"))).toBe("#!/bin/sh\nsleep 30\n")
        expect(yield* Effect.promise(() => fs.exists(kept))).toBe(true)
      }),
    60_000,
  )

  it.live(
    "keeps a command running through a dropped link and gets its output after the reconnect",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        yield* machine.command.set(machine.id, standIn(machine.root))
        const environment = (yield* machine.command.environment(machine.id))!
        const go = path.join(machine.home, "go")
        const output = yield* environment.spawner
          .string(
            ChildProcess.make("sh", ["-c", `printf before; while [ ! -e ${go} ]; do sleep 0.02; done; printf after`], {
              cwd: machine.home,
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.sleep("300 millis")
        const before = machine.command.state(machine.id)
        expect(before).toMatchObject({ _tag: "Connected" })
        yield* machine.command.drop(machine.id)
        yield* Effect.promise(() => fs.writeFile(go, ""))
        expect(yield* Fiber.join(output)).toBe("beforeafter")
        expect(machine.command.state(machine.id)).toMatchObject({ _tag: "Connected" })
      }),
    60_000,
  )

  it.live(
    "a call waits for the link, then fails saying since when and why the machine is unreachable",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup({ wait: "1500 millis" })
        yield* machine.command.set(machine.id, [
          "sh",
          "-c",
          'echo "ssh: connect to host box: Connection refused" >&2; exit 255',
        ])
        const environment = (yield* machine.command.environment(machine.id))!
        const exit = yield* environment.files.read(path.join(machine.home, "x")).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        const message = Exit.isFailure(exit) ? JSON.stringify(exit.cause) + String(exit.cause) : ""
        expect(message).toContain("box unreachable since")
        expect(message).toContain("Connection refused")
        expect(machine.command.state(machine.id)).toMatchObject({ _tag: "Reconnecting" })
      }),
    30_000,
  )
})
