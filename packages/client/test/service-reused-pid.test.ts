import { NodeFileSystem } from "@effect/platform-node"
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { writeFile } from "node:fs/promises"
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
const servers: Bun.Server<undefined>[] = []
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

/** The address of a server that answers so; without an answer, one nothing listens at any more. */
async function address(answer?: () => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => answer?.() ?? new Response() })
  if (answer) servers.push(server)
  else await server.stop(true)
  return server.url.toString()
}

const refusal = (pid: number, file: string) =>
  `Process ${pid} is not the openforge server registered in ${file}, so it was not stopped. Remove that file if the server is gone. A server that still runs stops by itself once the file is gone.`

// Only Linux tells when a process started in a way that compares with a file's time; elsewhere the address decides, and
// a server there that hangs or knows no health check counts as the service.
const linux = process.platform === "linux"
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

// A service that crashed, or whose machine went down, leaves its registration; its PID is given out again.
describe.each(clients)("a registered PID ($name client)", ({ stop, ensure }) => {
  test.each(answers)("that is another process's gets no signal, and stop says so: $at", async ({ answer }) => {
    await using fixture = await serviceFixture()
    const other = stranger()
    const text = JSON.stringify({ id: "ended", version: "test", url: await address(answer), pid: other.pid })
    await writeFile(fixture.registration, text)
    await fixture.age()

    await expect(stop(withEnsureTiming({ file: fixture.registration }, { requestTimeout: 100 }))).rejects.toThrow(
      refusal(other.pid, fixture.registration),
    )

    expect(end(other)).toEqual(untouched)
    expect(await Bun.file(fixture.registration).text()).toBe(text)
  })

  test.skipIf(!linux)("that is another process's gets no signal from ensure when its address hangs", async () => {
    await using fixture = await serviceFixture()
    const other = stranger()
    const url = await address(() => new Promise<Response>(() => {}))
    await writeFile(fixture.registration, JSON.stringify({ id: "ended", version: "test", url, pid: other.pid }))
    await fixture.age()

    const options = { file: fixture.registration, version: "test", command: fixture.command("compatible") }
    await expect(accelerate(ensure)(...longRunning(options))).rejects.toThrow(refusal(other.pid, fixture.registration))

    expect(end(other)).toEqual(untouched)
  })

  // The clock was set since the service started: it can't be told from another process then.
  test.skipIf(!linux)(
    "of a service younger than its registration gets no signal, and ensure says so at once",
    async () => {
      await using fixture = await serviceFixture()
      const service = fixture.spawn("old")
      await fixture.waitForFile()
      await fixture.age()
      const message = refusal(service.pid, fixture.registration)

      await expect(stop({ file: fixture.registration })).rejects.toThrow(message)
      await expect(
        ensure({ file: fixture.registration, version: "test", command: fixture.command("compatible") }),
      ).rejects.toThrow(message)

      expect(end(service)).toEqual(untouched)
      expect(await fixture.signal()).toBeUndefined()
    },
  )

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
    await writeFile(fixture.registration, JSON.stringify({ url: await address(), pid }))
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
