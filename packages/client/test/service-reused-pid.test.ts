import { NodeFileSystem } from "@effect/platform-node"
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Service as EffectService } from "../src/effect/service"
import { Service as PromiseService } from "../src/promise/service"
import type { EnsureOptions, StopOptions } from "../src/service"
import { ServiceProcess } from "../src/service-process"
import { withEnsureTiming } from "../src/service-timing"
import { serviceFixture, stopSignal } from "./fixture/service-fixture"
import { accelerate, longRunning, serviceTestLimit } from "./fixture/service-timing"

setDefaultTimeout(serviceTestLimit)

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)
const clients = [
  {
    name: "effect",
    stop: (options: StopOptions) => run(EffectService.stop(options).pipe(Effect.provide(NodeFileSystem.layer))),
    ensure: (options: EnsureOptions) => run(EffectService.ensure(options).pipe(Effect.provide(NodeFileSystem.layer))),
  },
  { name: "promise", stop: PromiseService.stop, ensure: PromiseService.ensure },
]

const strangers: Bun.Subprocess[] = []
const servers: { stop(now?: boolean): unknown }[] = []
afterEach(async () => {
  for (const child of strangers.splice(0)) {
    child.kill("SIGKILL")
    await child.exited
  }
  for (const server of servers.splice(0)) await server.stop(true)
})

/** A process that has nothing to do with any service. */
function stranger() {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "ignore", "ignore"],
  })
  strangers.push(child)
  return child
}

const untouched = { code: null, signal: null }
const end = (child: Bun.Subprocess) => ({ code: child.exitCode, signal: child.signalCode })

/** The address of a server that answers so; without an answer, one that hangs up on everybody. It keeps its port, which
 *  another test's server could get otherwise, and answer on. */
function address(answer?: () => Response | Promise<Response>) {
  if (answer) {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer })
    servers.push(server)
    return server.url.toString()
  }
  const mute = Bun.listen({
    port: 0,
    hostname: "127.0.0.1",
    socket: { open: (socket) => void socket.terminate(), data: () => {} },
  })
  servers.push(mute)
  return `http://127.0.0.1:${mute.port}/`
}

const refusal = (pid: number, file: string) =>
  `Process ${pid} is not the openforge server registered in ${file}, so it was not stopped. Remove that file if the server is gone. A server that still runs stops by itself once the file is gone.`

const linux = process.platform === "linux"
/** As a service whose machine has started again since wrote its start. */
const anotherBoot = (started?: string) => started!.replace(/^\S+/, "00000000-0000-4000-8000-000000000000")

/** Rewrites the registration as a service of openforge 0.0.163 or older would have written it: with no start. */
async function older(file: string) {
  const { started: _, ...info } = await Bun.file(file).json()
  await writeFile(file, JSON.stringify(info))
}

// A service that crashed, or whose machine went down, leaves its registration; its PID is given out again. One on Linux
// wrote down when its process started.
describe.skipIf(!linux).each(clients)("a registration that names its process's start ($name client)", ({ stop }) => {
  test.each([
    // The other one started after the file was written, or before: in a container that shares the home and counts PIDs of
    // its own, a process older than the service can have its PID.
    { by: "a younger process", minutes: -10, wrote: (started?: string) => `${started}0` },
    { by: "an older process", minutes: 0, wrote: (started?: string) => `${started}0` },
    { by: "a process with the same start after another boot", minutes: 0, wrote: anotherBoot },
  ])("gets no signal to $by that has its PID", async ({ minutes, wrote }) => {
    await using fixture = await serviceFixture()
    const other = stranger()
    // Its address even answers with the PID, as a service in another container does.
    const url = address(() => Response.json({ version: "test", pid: other.pid }))
    const started = wrote(await ServiceProcess.startOf(other.pid))
    const text = JSON.stringify({ id: "ended", version: "test", url, pid: other.pid, started })
    await writeFile(fixture.registration, text)
    await fixture.date(minutes)

    await expect(stop({ file: fixture.registration })).rejects.toThrow(refusal(other.pid, fixture.registration))

    expect(end(other)).toEqual(untouched)
    expect(await Bun.file(fixture.registration).text()).toBe(text)
  })

  test.each([
    { clock: "forward", minutes: -10 },
    { clock: "back", minutes: 10 },
  ])("stops its service though the clock was set $clock since", async ({ minutes }) => {
    await using fixture = await serviceFixture()
    // Hung, so that nothing but its start tells whose it is.
    const service = fixture.spawn("hanging")
    await fixture.waitForFile()
    expect(await Bun.file(fixture.registration).json()).toMatchObject({
      started: await ServiceProcess.startOf(service.pid),
    })
    await fixture.date(minutes)

    await stop({ file: fixture.registration })

    await service.exited
    expect(await fixture.signal()).toBe(stopSignal)
    expect(await Bun.file(fixture.registration).exists()).toBe(false)
  })
})

describe.skipIf(!linux)("what can be told of a service that gives no answer", () => {
  const look = async (started: (own: string) => string, pid: number) => {
    await using fixture = await serviceFixture()
    const own = started((await ServiceProcess.startOf(process.pid))!)
    await writeFile(
      fixture.registration,
      JSON.stringify({ id: "mute", version: "test", url: address(), pid, started: own }),
    )
    return run(EffectService.look({ file: fixture.registration }).pipe(Effect.provide(NodeFileSystem.layer)))
  }
  const ended = () => Bun.spawnSync(["true"]).pid

  test("it is there while its process runs", async () => {
    expect(await look((own) => own, process.pid)).toEqual({ type: "silent" })
  })
  test("there is none once its process has ended, or its PID is another's", async () => {
    expect(await look((own) => own, ended())).toEqual({ type: "none" })
    expect(await look((own) => `${own}0`, process.pid)).toEqual({ type: "none" })
  })
  test("one of another container or sandbox may well be there, though its PID is nobody's here", async () => {
    expect(await look((own) => own.replace(/pid:\[\d+\]/, "pid:[1]"), ended())).toEqual({ type: "silent" })
  })
  test("after another boot that container is gone, and the service with it", async () => {
    expect(await look((own) => anotherBoot(own).replace(/pid:\[\d+\]/, "pid:[1]"), ended())).toEqual({ type: "none" })
  })
})

// As a container or a sandbox has, by bin/away's own arguments. Not every machine lets a user make one.
const space = ["unshare", "--user", "--map-current-user", "--pid", "--fork", "--kill-child", "--mount-proc"]
const spaces = linux && Bun.which("unshare") !== null && Bun.spawnSync([...space, "true"]).exitCode === 0

// The service and the client share the home, not the PIDs.
describe.skipIf(!spaces).each(clients)("a client in another process space ($name client)", ({ name }) => {
  const command = (file: string) => [process.execPath, join(import.meta.dir, "fixture/stop.ts"), name, file]
  const elsewhere = (file: string) =>
    `The openforge server registered in ${file} was started in another container or sandbox, so it was not stopped from here. Stop it there. Remove that file if the server is gone. A server that still runs stops by itself once the file is gone.\n`

  test("leaves a service whose PID nobody has there, and its registration", async () => {
    await using fixture = await serviceFixture()
    const service = fixture.spawn("graceful")
    await fixture.waitForFile()
    const text = await Bun.file(fixture.registration).text()

    const ran = Bun.spawnSync([
      ...space,
      "sh",
      "-c",
      'kill -0 "$1" 2> /dev/null && echo has it; shift; "$@"',
      "sh",
      String(service.pid),
      ...command(fixture.registration),
    ])

    expect(ran.stdout.toString()).toBe(elsewhere(fixture.registration))
    expect(end(service)).toEqual(untouched)
    expect(await fixture.signal()).toBeUndefined()
    expect(await Bun.file(fixture.registration).text()).toBe(text)
  })

  test("leaves a service whose PID is a stranger's there, and the stranger", async () => {
    await using fixture = await serviceFixture()
    // Beside no `runner` file: the service would look for this test run's PID in its own space.
    const file = join(fixture.directory, "apart", "service.json")
    await mkdir(join(fixture.directory, "apart"))
    const holder = Bun.spawn(
      [
        ...space,
        "sh",
        "-c",
        '"$@"; exit $?',
        "sh",
        process.execPath,
        join(import.meta.dir, "fixture/service.ts"),
        file,
        "graceful",
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    )
    // The space ends with its holder.
    strangers.push(holder)
    await fixture.waitForFile(file)
    const text = await Bun.file(file).text()
    expect(JSON.parse(text).pid).toBe(2)

    const ran = Bun.spawnSync([
      ...space,
      "sh",
      "-c",
      'sleep 600 & echo "sleep $!"; "$@"; kill -0 $! && echo "lives on"; kill $!',
      "sh",
      ...command(file),
    ])

    expect(ran.stdout.toString()).toBe(`sleep 2\n${elsewhere(file)}lives on\n`)
    expect(await fetch(new URL("/api/info", JSON.parse(text).url)).then((response) => response.json())).toMatchObject({
      pid: 2,
    })
    expect(await Bun.file(file + ".signal").exists()).toBe(false)
    expect(await Bun.file(file).text()).toBe(text)
  })
})

// Without a start the times decide on Linux, or an answer with the PID; elsewhere the address does, and a server there
// that hangs or knows no health check counts as the service.
const answers = [
  { at: "nothing answers at its address", answer: undefined },
  { at: "another service answers there", answer: () => Response.json({ version: "test", pid: 2_147_483_647 }) },
  ...(linux
    ? [
        { at: "another server answers there", answer: () => new Response(null, { status: 404 }) },
        { at: "another server hangs there", answer: () => new Promise<Response>(() => {}) },
      ]
    : []),
]

describe.each(clients)("a registration of openforge 0.0.163 or another system ($name client)", ({ stop, ensure }) => {
  test.each(answers)("gets no signal to a younger process that has its PID: $at", async ({ answer }) => {
    await using fixture = await serviceFixture()
    const other = stranger()
    const text = JSON.stringify({ id: "ended", version: "test", url: address(answer), pid: other.pid })
    await writeFile(fixture.registration, text)
    await fixture.date(-10)

    await expect(stop(withEnsureTiming({ file: fixture.registration }, { requestTimeout: 100 }))).rejects.toThrow(
      refusal(other.pid, fixture.registration),
    )

    expect(end(other)).toEqual(untouched)
    expect(await Bun.file(fixture.registration).text()).toBe(text)
  })

  test("stops its service that hangs", async () => {
    await using fixture = await serviceFixture()
    const service = fixture.spawn("hanging")
    await fixture.waitForFile()
    await older(fixture.registration)

    await stop(withEnsureTiming({ file: fixture.registration }, { requestTimeout: 100 }))

    await service.exited
    expect(await fixture.signal()).toBe(stopSignal)
    expect(await Bun.file(fixture.registration).exists()).toBe(false)
  })

  test("stops its service that answers, though the clock was set forward since", async () => {
    await using fixture = await serviceFixture()
    const service = fixture.spawn("graceful")
    await fixture.waitForFile()
    await older(fixture.registration)
    await fixture.date(-10)

    await stop({ file: fixture.registration })

    await service.exited
    expect(await fixture.signal()).toBe(stopSignal)
  })

  test.skipIf(!linux).each([
    { why: "its address hangs", version: "test", answer: () => new Promise<Response>(() => {}) },
    {
      why: "another server of another release is there",
      version: "old",
      answer: () => new Response(null, { status: 404 }),
    },
  ])("has ensure say at once that its PID is another's when $why", async ({ version, answer }) => {
    await using fixture = await serviceFixture()
    const other = stranger()
    const registration = { id: "ended", version, url: address(answer), pid: other.pid }
    await writeFile(fixture.registration, JSON.stringify(registration))
    await fixture.date(-10)

    const options = { file: fixture.registration, version: "test", command: fixture.command("compatible") }
    await expect(accelerate(ensure)(...longRunning(options))).rejects.toThrow(refusal(other.pid, fixture.registration))

    expect(end(other)).toEqual(untouched)
  })
})

describe.each(clients)("a registered PID ($name client)", ({ stop }) => {
  test("that changed hands after SIGTERM gets no SIGKILL", async () => {
    await using fixture = await serviceFixture()
    const service = fixture.spawn("lingering", "60000")
    await fixture.waitForFile()
    const holder = spyOn(ServiceProcess, "holder").mockResolvedValue("gone")
    try {
      await stop(withEnsureTiming({ file: fixture.registration }, { stopTimeout: 500 }))
      expect(holder).toHaveBeenCalledTimes(1)
    } finally {
      holder.mockRestore()
    }

    expect(end(service)).toEqual(untouched)
    expect(await fixture.signal()).toBe(stopSignal)
    expect(await fixture.record()).not.toContain(" killing: ")
    service.kill("SIGKILL")
  })

  test.each([1, 0, -1, 1.5, "12", null])("of %p gets no signal", async (pid) => {
    await using fixture = await serviceFixture()
    await writeFile(fixture.registration, JSON.stringify({ url: address(), pid }))
    // None is let through: a signal to 0 or -1 would end this test run, or everything of its user's.
    const kill = spyOn(process, "kill").mockImplementation(() => true)
    try {
      const stopped = await stop(
        withEnsureTiming({ file: fixture.registration }, { stopTimeout: 200, killTimeout: 200 }),
      ).then(
        () => "nothing to stop",
        (error: Error) => error.message,
      )
      expect(stopped).toBe(pid === 1 ? refusal(1, fixture.registration) : "nothing to stop")
      expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
    } finally {
      kill.mockRestore()
    }
  })
})

test.skipIf(process.platform === "win32")("the holder of a PID is told by when its process started", async () => {
  const started = await ServiceProcess.startOf(process.pid)
  expect(started).toBeDefined()
  expect(await ServiceProcess.holder({ pid: process.pid, started })).toBe("service")
  expect(await ServiceProcess.holder({ pid: process.pid, started: "another start" })).toBe("gone")
  expect(await ServiceProcess.holder({ pid: process.pid, started: undefined })).toBe("unknown")
  const ended = Bun.spawnSync(["true"]).pid
  expect(await ServiceProcess.holder({ pid: ended, started })).toBe("unknown")
})
