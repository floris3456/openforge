import { describe, expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { Identity } from "@opencode/core/machine/identity"
import { MachineBuilds } from "@opencode/core/machine/builds"
import { MachineCommand } from "@opencode/core/machine/command"
import { KV } from "@opencode/core/kv"
import { Machines } from "@opencode/core/machine/machines"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { Context, Effect, Exit, Fiber, Layer, Logger } from "effect"
import { ChildProcess } from "effect/process"
import * as TestMachine from "./fixture/test-machine"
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

/** The stand-in, refused while the file `up` isn't there. */
const toggled = (up: string, root: string) => [
  "sh",
  "-c",
  `[ -e ${up} ] || { echo "ssh: connect to host box port 22: Connection refused" >&2; exit 255; }; exec "$@"`,
  "sh",
  ...standIn(root),
]

/** The stand-in as a computer of another system: `uname` says so, and nothing else there differs. */
const foreign = async (root: string, os: string, arch: string) => {
  const bin = path.join(root, "bin")
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(path.join(bin, "uname"), `#!/bin/sh\n[ "$1" = -m ] && echo ${arch} || echo ${os}\n`, {
    mode: 0o755,
  })
  // Without a search program of its own, as a new computer.
  for (const name of ["sh", "env", "cat", "mkdir", "wc", "tr", "rm", "chmod", "mv", "ps", "sleep", "printf"]) {
    const file = Bun.which(name)
    if (file) await fs.symlink(file, path.join(bin, name)).catch(() => undefined)
  }
  return ["env", `HOME=${path.join(root, "home")}`, `OPENFORGE_WORKER_DIR=${path.join(root, "sockets")}`, `PATH=${bin}`]
}

const services = (directory: string, options: MachineCommand.Options, replacements: LayerNode.Replacements = []) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, KV.node, Machines.node, Identity.node, MachineCommand.node]), [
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
    ...replacements,
  ])

const setup = Effect.fnUntraced(function* (
  options?: Partial<MachineCommand.Options>,
  replacements?: (tmp: string) => LayerNode.Replacements,
) {
  const tmp = yield* tmpdirScoped()
  const root = path.join(tmp.path, "machine")
  yield* Effect.promise(() => fs.mkdir(path.join(root, "home"), { recursive: true }))
  const file = yield* Effect.promise(() => workerScript(tmp.path))
  const context = yield* Layer.build(
    services(
      path.join(tmp.path, "service"),
      { worker: { file, version: "test-1" }, ...options },
      replacements?.(tmp.path),
    ),
  )
  yield* Effect.addFinalizer(() => TestMachine.stopDaemons(path.join(root, "sockets")))
  const machines = Context.get(context, Machines.Service)
  const command = Context.get(context, MachineCommand.Service)
  const id = yield* machines.add("box")
  return { tmp, root, home: path.join(root, "home"), machines, command, id }
})

/** Waits until the link is up after `since`: the state of that link. */
const connectedAfter = (command: MachineCommand.Interface, id: Environment.ID, since: number) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 30_000
    while (true) {
      const state = command.state(id)
      if (state?._tag === "Connected" && state.since > since) return state
      if (Date.now() > deadline)
        return yield* Effect.die(new Error(`${id} not connected after ${since}: ${JSON.stringify(state)}`))
      yield* Effect.sleep("20 millis")
    }
  })

/** Waits until `ready` holds, at most 30 s. */
const until = (ready: () => boolean) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 30_000
    while (!ready()) {
      if (Date.now() > deadline) return yield* Effect.die(new Error("not ready in 30 s"))
      yield* Effect.sleep("20 millis")
    }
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

  // TheorySnap's box, 17 Dec 2026: an `openforge` run there named its folder by its bare path, which the service looked
  // for on its own disk. The worker knows the machine's name from the service that brought it, and every process it
  // starts has it, so a CLI there names its folders on this machine.
  it.live(
    "every process the worker starts knows the machine's name",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        yield* machine.command.set(machine.id, standIn(machine.root))
        const environment = yield* machine.command.environment(machine.id)
        if (!environment) throw new Error("a machine with a command has an environment")
        const named = yield* environment.spawner.string(
          ChildProcess.make("sh", ["-c", 'printf %s "$OPENFORGE_MACHINE"'], { cwd: machine.home }),
        )
        expect(named).toBe("box")
      }),
    60_000,
  )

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

  // Seen in 0.0.144's full suites on the loaded 5090 (19 Dec 2026): the link wasn't up yet 300 ms after the command
  // started. The command is dropped once it runs there and its link is up, however long that takes; a host slow to
  // connect is one case.
  for (const slow of [false, true])
    it.live(
      `keeps a command running through a dropped link and gets its output after the reconnect${slow ? ", on a host slow to connect" : ""}`,
      () =>
        Effect.gen(function* () {
          const machine = yield* setup()
          const command = standIn(machine.root)
          yield* machine.command.set(
            machine.id,
            slow ? ["sh", "-c", 'sleep 0.6; exec "$@"', "sh", ...command] : command,
          )
          const environment = (yield* machine.command.environment(machine.id))!
          const go = path.join(machine.home, "go")
          const running = path.join(machine.home, "running")
          const output = yield* environment.spawner
            .string(
              ChildProcess.make(
                "sh",
                ["-c", `printf before; : > ${running}; while [ ! -e ${go} ]; do sleep 0.02; done; printf after`],
                { cwd: machine.home },
              ),
            )
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* until(() => existsSync(running))
          yield* connectedAfter(machine.command, machine.id, 0)
          yield* machine.command.drop(machine.id)
          yield* Effect.promise(() => fs.writeFile(go, ""))
          expect(yield* Fiber.join(output)).toBe("beforeafter")
          expect(machine.command.state(machine.id)).toMatchObject({ _tag: "Connected" })
        }),
      60_000,
    )

  // Seen in 0.0.141's full suites (19 Dec 2026): a command started as its link dropped failed "box is offline, command
  // not sent", handed the link being dropped instead of waiting for the next as any call does.
  it.live(
    "runs a command started just as its link drops, once the link is back",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        yield* machine.command.set(machine.id, standIn(machine.root))
        const environment = (yield* machine.command.environment(machine.id))!
        yield* machine.command.ready(machine.id)
        const link = yield* connectedAfter(machine.command, machine.id, 0)
        yield* machine.command.drop(machine.id)
        const output = yield* environment.spawner.string(
          ChildProcess.make("sh", ["-c", "printf ran"], { cwd: machine.home }),
        )
        expect(output).toBe("ran")
        expect(machine.command.state(machine.id)).toMatchObject({ _tag: "Connected" })
        expect(machine.command.state(machine.id)!.since).toBeGreaterThan(link.since)
      }),
    60_000,
  )

  it.live(
    "lets two services reach it as the same user, each keeping its link and its command through the other's reconnects",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        // A second service, with a database and folders of its own, on the same machine as the same user.
        const context = yield* Layer.build(
          services(path.join(machine.tmp.path, "other"), {
            worker: { file: path.join(machine.tmp.path, "openforge-worker"), version: "test-1" },
          }),
        )
        const other = {
          machines: Context.get(context, Machines.Service),
          command: Context.get(context, MachineCommand.Service),
        }
        const otherID = yield* other.machines.add("box")
        const go = path.join(machine.home, "go")
        const start = (command: MachineCommand.Interface, id: Environment.ID, name: string) =>
          Effect.gen(function* () {
            yield* command.set(id, standIn(machine.root))
            const environment = (yield* command.environment(id))!
            return yield* environment.spawner
              .string(
                ChildProcess.make(
                  "sh",
                  ["-c", `printf ${name}-before; while [ ! -e ${go} ]; do sleep 0.02; done; printf ${name}-after`],
                  { cwd: machine.home },
                ),
              )
              .pipe(Effect.forkChild({ startImmediately: true }))
          })

        const first = yield* start(machine.command, machine.id, "first")
        yield* connectedAfter(machine.command, machine.id, 0)
        const second = yield* start(other.command, otherID, "second")
        const otherLink = yield* connectedAfter(other.command, otherID, 0)
        const firstLink = machine.command.state(machine.id)!

        // The second service's link drops and comes back: the first one's link and command are left alone.
        yield* other.command.drop(otherID)
        const otherAgain = yield* connectedAfter(other.command, otherID, otherLink.since)
        yield* Effect.sleep("1 second")
        expect(machine.command.state(machine.id)).toEqual(firstLink)

        // And the other way round.
        yield* machine.command.drop(machine.id)
        yield* connectedAfter(machine.command, machine.id, firstLink.since)
        yield* Effect.sleep("1 second")
        expect(other.command.state(otherID)).toEqual(otherAgain)

        yield* Effect.promise(() => fs.writeFile(go, ""))
        expect(yield* Fiber.join(first)).toBe("first-beforefirst-after")
        expect(yield* Fiber.join(second)).toBe("second-beforesecond-after")
      }),
    60_000,
  )

  // Found on copies, 20 Dec 2026: three names of one service that reached one account shared its one worker, each link
  // displacing the other's, 687 drops in 40 s. Each name gets a worker of its own there.
  it.live(
    "two names for one account each keep their link, their commands and their own name side by side",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        const alias = yield* machine.machines.add("alias")
        const go = path.join(machine.home, "go")
        const start = (id: Environment.ID) =>
          Effect.gen(function* () {
            yield* machine.command.set(id, standIn(machine.root))
            const environment = (yield* machine.command.environment(id))!
            return yield* environment.spawner
              .string(
                ChildProcess.make(
                  "sh",
                  ["-c", `printf "$OPENFORGE_MACHINE"; while [ ! -e ${go} ]; do sleep 0.02; done; printf %s -after`],
                  { cwd: machine.home },
                ),
              )
              .pipe(Effect.forkChild({ startImmediately: true }))
          })

        const first = yield* start(machine.id)
        const second = yield* start(alias)
        yield* machine.command.ready(machine.id)
        yield* machine.command.ready(alias)
        const links = [machine.id, alias].map((id) => machine.command.state(id))
        expect(links).toMatchObject([{ _tag: "Connected" }, { _tag: "Connected" }])
        yield* Effect.sleep("3 seconds")
        expect([machine.command.state(machine.id), machine.command.state(alias)]).toEqual(links)

        yield* Effect.promise(() => fs.writeFile(go, ""))
        expect(yield* Fiber.join(first)).toBe("box-after")
        expect(yield* Fiber.join(second)).toBe("alias-after")
        expect([machine.command.state(machine.id), machine.command.state(alias)]).toEqual(links)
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
        expect(message).toMatch(/box can't be reached since \d\d:\d\d \S+ \(/)
        expect(message).toContain("Connection refused")
        expect(machine.command.state(machine.id)).toMatchObject({ _tag: "Reconnecting" })
      }),
    30_000,
  )

  // Workspace spec `docs/specs/enter-remote-folder.md`, section 7: a machine that is down fails a call within 10
  // seconds, not after the 2 minutes a first link may take.
  it.live(
    "a call on a machine whose link is down fails within 10 seconds",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup({})
        yield* machine.command.set(machine.id, [
          "sh",
          "-c",
          'echo "ssh: connect to host box: Connection refused" >&2; exit 255',
        ])
        const environment = (yield* machine.command.environment(machine.id))!
        const started = Date.now()
        const exit = yield* environment.files.read(path.join(machine.home, "x")).pipe(Effect.exit)
        const took = Date.now() - started
        expect(Exit.isFailure(exit)).toBe(true)
        expect(took).toBeLessThan(10_500)
        const message = Exit.isFailure(exit) ? JSON.stringify(exit.cause) + String(exit.cause) : ""
        expect(message).toContain("Connection refused")
      }),
    30_000,
  )

  // The owner's start on a stopped container, 18 Dec 2026: every call waited out 10 seconds of retries, though the first
  // attempt had already come back with why.
  it.live(
    "a call on a machine that was never reached fails with the attempt that fails, saying why",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        yield* machine.command.set(machine.id, [
          "sh",
          "-c",
          'echo "Error response from daemon: container devbox is not running" >&2; exit 1',
        ])
        for (const call of ["first", "next"]) {
          const started = Date.now()
          const error = yield* machine.command.ready(machine.id).pipe(Effect.flip)
          expect({ call, reason: error.reason }).toEqual({ call, reason: "its container devbox is stopped" })
          expect(Date.now() - started).toBeLessThan(3_000)
        }
      }),
    30_000,
  )

  it.live(
    "a call has a machine that is down tried again at once, so one that is back is used without waiting out the backoff",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        const up = path.join(machine.root, "up")
        yield* machine.command.set(machine.id, toggled(up, machine.root))
        // Six attempts that failed: the next would come 16 seconds later by itself.
        for (let call = 0; call < 6; call++) yield* machine.command.ready(machine.id).pipe(Effect.flip)
        expect(MachineCommand.delay(5)).toBe(16_000)
        yield* Effect.promise(() => fs.writeFile(up, ""))
        const started = Date.now()
        yield* machine.command.ready(machine.id)
        expect(Date.now() - started).toBeLessThan(10_000)
      }),
    60_000,
  )

  it.live(
    "a call waits through a link lost just now, though the next attempt fails",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        const up = path.join(machine.root, "up")
        yield* Effect.promise(() => fs.writeFile(up, ""))
        yield* machine.command.set(machine.id, toggled(up, machine.root))
        yield* machine.command.ready(machine.id)
        yield* Effect.promise(() => fs.rm(up))
        yield* machine.command.drop(machine.id)
        yield* until(() => machine.command.state(machine.id)?._tag === "Reconnecting")
        const call = yield* machine.command.ready(machine.id).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.sleep("500 millis")
        yield* Effect.promise(() => fs.writeFile(up, ""))
        yield* Fiber.join(call)
        expect(machine.command.state(machine.id)).toMatchObject({ _tag: "Connected" })
      }),
    60_000,
  )

  // Workspace task 3qzcrk2j99w5: a machine had to run the service's own system.
  it.live(
    "brings a machine of another system the worker built for it, and searches with the program that one carries",
    () =>
      Effect.gen(function* () {
        const asked: string[] = []
        const machine = yield* setup({}, (tmp) => [
          MachineBuilds.node.replace(
            MachineBuilds.configured({
              get: (system) =>
                Effect.promise(async () => {
                  asked.push(`worker ${system.os} ${system.arch}`)
                  const file = path.join(tmp, "for-the-mac")
                  await fs.copyFile(path.join(tmp, "openforge-worker"), file)
                  // As a published program: it carries the search program of its system.
                  const rg = path.join(tmp, "rg-of-the-mac")
                  await fs.writeFile(rg, "#!/bin/sh\necho found it\n", { mode: 0o755 })
                  await fs.writeFile(
                    file,
                    (await fs.readFile(file, "utf8")).replace(
                      "exec ",
                      `# for the mac\nexport OPENCODE_RIPGREP_PATH=${rg}\nexec `,
                    ),
                  )
                  return file
                }),
            }),
          ),
          RipgrepBinary.node.replace(
            Layer.mock(RipgrepBinary.Service, {
              filepath: Effect.die("this system's own search program isn't the machine's"),
            }),
          ),
        ])
        yield* machine.command.set(machine.id, yield* Effect.promise(() => foreign(machine.root, "Darwin", "arm64")))
        expect(machine.command.answered(machine.id)).toBe(false)
        const environment = (yield* machine.command.environment(machine.id))!
        const run = (command: string, args: string[]) =>
          environment.spawner.string(ChildProcess.make(command, args, { cwd: machine.home }))
        expect(yield* run("sh", ["-c", "printf ran"])).toBe("ran")
        expect(yield* run(yield* environment.rg!, [])).toBe("found it\n")
        expect(asked).toEqual(["worker darwin arm64"])
        const brought = path.join(machine.home, ".local", "share", "openforge-worker", "test-1", "openforge")
        expect(yield* Effect.promise(() => fs.readFile(brought, "utf8"))).toContain("# for the mac\n")
        expect(machine.command.answered(machine.id)).toBe(true)
      }),
    60_000,
  )

  it.live(
    "says why a machine of another system gets no worker, and that it never answered",
    () =>
      Effect.gen(function* () {
        let failure: MachineBuilds.Unavailable = {
          reason: "no openforge release is built for that system",
          never: true,
        }
        const machine = yield* setup({}, () => [
          MachineBuilds.node.replace(
            MachineBuilds.configured({ get: () => Effect.suspend(() => Effect.fail(failure)) }),
          ),
        ])
        yield* machine.command.set(machine.id, yield* Effect.promise(() => foreign(machine.root, "FreeBSD", "amd64")))
        const reason = () =>
          machine.command.ready(machine.id).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          )
        expect(yield* reason()).toBe(
          "the machine runs FreeBSD amd64, and no openforge release is built for that system",
        )
        failure = { reason: "the build could not be fetched: HTTP 500", never: false, next: Date.UTC(2026, 11, 24, 7) }
        expect(yield* reason()).toBe(
          `the machine runs FreeBSD amd64, and the build could not be fetched: HTTP 500; tried again from ${MachineCommand.zoned(failure.next!)}`,
        )
        failure = { reason: "the build could not be fetched: HTTP 500", never: false }
        expect(yield* reason()).toEndWith("HTTP 500; not tried again before openforge starts anew")
        expect(machine.command.answered(machine.id)).toBe(false)
      }),
    60_000,
  )

  it.live(
    "a link that ends well without a word, or with another's, is told as that, not as a system without a build",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup({}, () => [
          MachineBuilds.node.replace(
            MachineBuilds.configured({ get: () => Effect.die("its system isn't known, so no build is asked for") }),
          ),
        ])
        const reason = () =>
          machine.command.ready(machine.id).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          )
        yield* machine.command.set(machine.id, ["sh", "-c", "exit 0"])
        expect(yield* reason()).toBe("`sh -c exit 0` ended with code 0 and said nothing")
        yield* machine.command.set(machine.id, ["sh", "-c", "echo This account is not available."])
        expect(yield* reason()).toBe("This account is not available.")
      }),
    60_000,
  )

  it.live(
    "keeps that a machine has answered through a service restart and while it is down, until it is removed",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        const up = path.join(machine.root, "up")
        yield* Effect.promise(() => fs.writeFile(up, ""))
        yield* machine.command.set(machine.id, toggled(up, machine.root))
        expect(machine.command.answered(machine.id)).toBe(false)
        // Met without a call, as the service does when it starts.
        yield* machine.command.meet
        yield* until(() => machine.command.answered(machine.id))
        yield* Effect.promise(() => fs.rm(up))
        yield* machine.command.drop(machine.id)
        yield* until(() => machine.command.state(machine.id)?._tag === "Reconnecting")
        expect(machine.command.answered(machine.id)).toBe(true)

        const again = yield* Layer.build(
          services(path.join(machine.tmp.path, "service"), {
            worker: { file: path.join(machine.tmp.path, "openforge-worker"), version: "test-1" },
          }),
        )
        const next = Context.get(again, MachineCommand.Service)
        expect(next.answered(machine.id)).toBe(true)
        // Known to have worked: its link starts with its first use, as before.
        yield* next.meet
        expect(next.state(machine.id)).toBeUndefined()

        yield* next.remove(machine.id)
        yield* next.set(machine.id, toggled(up, machine.root))
        expect(next.answered(machine.id)).toBe(false)
      }),
    60_000,
  )

  it.live(
    "a machine from before this was kept counts as one that answered, until a try finds no worker can run there",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup({}, () => [])
        const context = yield* Layer.build(
          services(path.join(machine.tmp.path, "older"), {
            worker: { file: path.join(machine.tmp.path, "openforge-worker"), version: "test-1" },
          }),
        )
        const machines = Context.get(context, Machines.Service)
        const kv = Context.get(context, KV.Service)
        const older = Effect.fnUntraced(function* (name: string, argv: string[]) {
          const id = yield* machines.add(name)
          yield* kv.set(`machine.command:${id}`, { argv })
          return id
        })
        const away = yield* older("away", [
          "sh",
          "-c",
          'echo "ssh: connect to host away: Connection refused" >&2; exit 255',
        ])
        const other = yield* older("other", yield* Effect.promise(() => foreign(machine.root, "FreeBSD", "amd64")))
        const restarted = yield* Layer.build(
          services(path.join(machine.tmp.path, "older"), {
            worker: { file: path.join(machine.tmp.path, "openforge-worker"), version: "test-1" },
          }),
        )
        const command = Context.get(restarted, MachineCommand.Service)
        expect([command.answered(away), command.answered(other)]).toEqual([true, true])
        yield* command.meet
        yield* until(() => !command.answered(other))
        yield* until(() => command.state(away)?._tag === "Reconnecting")
        expect(command.answered(away)).toBe(true)
      }),
    60_000,
  )

  // openforge: a watch that failed on the machine was dropped without a word, so a folder went unwatched and nobody
  // knew (workspace task vctsfyhv37qh).
  const logged = () => {
    const lines: string[] = []
    const layer = Logger.layer([
      Logger.make(({ logLevel, message }) => void lines.push(`${logLevel} ${JSON.stringify(message)}`)),
    ])
    return { of: (text: string) => lines.filter((line) => line.includes(text)), layer }
  }
  const folder = (target: string) => ({ target, kind: "directory" as const, names: [], ignore: [] })

  it.live(
    "a watch lost on the machine is logged, comes back and has its reader look again",
    () => {
      const log = logged()
      return Effect.gen(function* () {
        const machine = yield* setup()
        yield* machine.command.set(machine.id, standIn(machine.root))
        const target = path.join(machine.home, "watched")
        yield* Effect.promise(() => fs.mkdir(target))
        yield* machine.command.ready(machine.id)
        const seen: string[] = []
        yield* machine.command.watch(
          machine.id,
          folder(target),
          (events) => void seen.push(...events.map((e) => e.path)),
        )
        const live = (name: string) =>
          Effect.gen(function* () {
            const file = path.join(target, name)
            const deadline = Date.now() + 10_000
            while (!seen.includes(file) && Date.now() < deadline) {
              yield* Effect.promise(() => fs.writeFile(file, String(Date.now())))
              yield* Effect.sleep("50 millis")
            }
            expect(seen).toContain(file)
          })
        yield* live("before.txt")
        expect(log.of("machine watch")).toEqual([])
        yield* Effect.promise(() => fs.rm(target, { recursive: true }))
        yield* until(() => log.of("machine watch lost").length > 0)
        yield* Effect.promise(async () => {
          await fs.mkdir(target)
          await fs.writeFile(path.join(target, "meanwhile.txt"), "")
        })
        expect(log.of("machine watch lost")).toHaveLength(1)
        expect(log.of("machine watch lost")[0]).toContain(target)
        expect(log.of("machine watch lost")[0]).toContain("Warn")
        seen.length = 0
        // What changed while nothing watched can't be told one by one: the reader is told the folder itself changed.
        yield* until(() => log.of("machine watch back").length > 0)
        yield* until(() => seen.includes(target))
        expect(log.of("machine watch back")).toHaveLength(1)
        yield* live("after.txt")
      }).pipe(Effect.provide(log.layer))
    },
    60_000,
  )

  it.live(
    "a folder that isn't on the machine yet is watched once it is, without a warning",
    () => {
      const log = logged()
      return Effect.gen(function* () {
        const machine = yield* setup()
        yield* machine.command.set(machine.id, standIn(machine.root))
        yield* machine.command.ready(machine.id)
        const target = path.join(machine.home, "later")
        const seen: string[] = []
        yield* machine.command.watch(
          machine.id,
          folder(target),
          (events) => void seen.push(...events.map((e) => e.path)),
        )
        yield* until(() => log.of("machine watch can't start").length > 0)
        yield* Effect.promise(() => fs.mkdir(target))
        yield* until(() => seen.includes(target))
        expect(log.of("machine watch").filter((line) => line.includes("Warn"))).toEqual([])
      }).pipe(Effect.provide(log.layer))
    },
    60_000,
  )

  it.live(
    "a change made while the link was down has the reader look again once it is back",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup({ reads: "1 second" })
        const up = path.join(machine.root, "up")
        const target = path.join(machine.home, "away")
        yield* Effect.promise(() => fs.mkdir(target))
        yield* Effect.promise(() => fs.writeFile(up, ""))
        yield* machine.command.set(machine.id, toggled(up, machine.root))
        yield* machine.command.ready(machine.id)
        const seen: string[] = []
        const entries = { target: machine.home, kind: "entries" as const, names: ["a.txt", "b.txt"], ignore: [] }
        yield* machine.command.watch(
          machine.id,
          folder(target),
          (events) => void seen.push(...events.map((e) => e.path)),
        )
        yield* machine.command.watch(machine.id, entries, (events) => void seen.push(...events.map((e) => e.path)))
        // Long enough for the worker to say what stands there, so that only what changed is read again.
        yield* Effect.sleep("4 seconds")
        expect(seen).toEqual([])
        yield* Effect.promise(() => fs.rm(up))
        yield* machine.command.drop(machine.id)
        yield* until(() => machine.command.state(machine.id)?._tag === "Reconnecting")
        yield* Effect.promise(() => fs.writeFile(path.join(target, "changed.txt"), ""))
        yield* Effect.promise(() => fs.writeFile(up, ""))
        yield* until(() => seen.length > 0)
        yield* Effect.sleep("1 second")
        expect(seen).toEqual([target])
        // A drop under which nothing changed has nobody look again, on this worker or a new one.
        const link = machine.command.state(machine.id)!
        yield* Effect.sleep("3 seconds")
        yield* machine.command.drop(machine.id)
        const again = yield* connectedAfter(machine.command, machine.id, link.since)
        yield* Effect.sleep("1 second")
        yield* TestMachine.stopDaemons(path.join(machine.root, "sockets"))
        yield* connectedAfter(machine.command, machine.id, again.since)
        yield* Effect.sleep("1 second")
        expect(seen).toEqual([target])
      }),
    60_000,
  )

  it.live(
    "a reader that may still have been reading as the link went looks again, changed or not",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        const target = path.join(machine.home, "read")
        yield* Effect.promise(() => fs.mkdir(target))
        yield* machine.command.set(machine.id, standIn(machine.root))
        yield* machine.command.ready(machine.id)
        const seen: string[] = []
        yield* machine.command.watch(
          machine.id,
          folder(target),
          (events) => void seen.push(...events.map((e) => e.path)),
        )
        yield* Effect.sleep("3 seconds")
        expect(seen).toEqual([])
        yield* machine.command.drop(machine.id)
        yield* until(() => seen.length > 0)
        expect(seen).toEqual([target])
      }),
    60_000,
  )

  // Measured on the 5090 with 100 folders of TheorySnap's config open: told all at once, their readers held the
  // service's event loop for 0.8 s.
  it.live(
    "readers look again one after another, each once for all it watches",
    () =>
      Effect.gen(function* () {
        const machine = yield* setup()
        const up = path.join(machine.root, "up")
        yield* Effect.promise(() => fs.writeFile(up, ""))
        yield* machine.command.set(machine.id, toggled(up, machine.root))
        yield* machine.command.ready(machine.id)
        const told: { reader: number; at: number }[] = []
        const readers = [0, 1, 2, 3, 4]
        for (const part of ["one", "two"])
          for (const reader of readers) {
            const target = path.join(machine.home, `${reader}`, part)
            yield* Effect.promise(() => fs.mkdir(target, { recursive: true }))
            yield* machine.command.watch(
              machine.id,
              folder(target),
              // The look itself: macOS also tells of single changes from just before a watch began.
              (events) => {
                if (events.some((event) => event.type === "update" && event.path === target))
                  told.push({ reader, at: performance.now() })
              },
              `reader ${reader}`,
            )
          }
        yield* Effect.sleep("500 millis")
        yield* Effect.promise(() => fs.rm(up))
        yield* machine.command.drop(machine.id)
        yield* until(() => machine.command.state(machine.id)?._tag === "Reconnecting")
        for (const reader of readers)
          for (const part of ["one", "two"])
            yield* Effect.promise(() => fs.writeFile(path.join(machine.home, `${reader}`, part, "new.txt"), ""))
        yield* Effect.promise(() => fs.writeFile(up, ""))
        yield* until(() => told.length >= 10)
        yield* Effect.sleep("500 millis")
        // Whichever comes first, each is told of both its folders together.
        const order = [...new Set(told.map((item) => item.reader))]
        expect(order.toSorted()).toEqual(readers)
        expect(told.map((item) => item.reader)).toEqual(order.flatMap((reader) => [reader, reader]))
        const starts = order.map((reader) => told.find((item) => item.reader === reader)!.at)
        for (const [index, at] of starts.slice(1).entries()) expect(at - starts[index]!).toBeGreaterThan(20)
      }),
    60_000,
  )
})
