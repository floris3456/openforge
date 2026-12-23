import { expect, setDefaultTimeout, setSystemTime, test } from "bun:test"
import { join } from "node:path"
import { Service, type EnsureReason } from "../src/promise/service"
import {
  ancestors,
  catchesSigterm,
  expectNotListening,
  serviceFixture,
  stopSignal,
  stoppedExitCode,
} from "./fixture/service-fixture"
import { accelerate, longRunning, serviceTestLimit, setStartingLimit, waitForExit } from "./fixture/service-timing"
import { defaultEnsureTiming, withEnsureTiming } from "../src/service-timing"

setDefaultTimeout(serviceTestLimit)

const ensure = accelerate(Service.ensure)
const stop = accelerate(Service.stop)

test("discovers a registered service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("graceful")
  await fixture.waitForFile()

  expect(await Service.discover({ file: registration, version: "test" })).toEqual(
    expect.objectContaining({ url: expect.stringMatching(/^http:\/\//) }),
  )
  expect(await Service.discover({ file: registration, version: "other" })).toBeUndefined()
})

test("discovers a compatible registered service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("compatible")
  await fixture.waitForFile()

  expect(await Service.discover({ file: registration, version: "2.1.0" })).toBeUndefined()
  expect(await Service.discover({ file: registration, version: "2.1.0-next.1" })).toEqual(
    expect.objectContaining({ url: expect.stringMatching(/^http:\/\//) }),
  )
  expect(await Service.discover({ file: registration, version: (version) => version.startsWith("2.") })).toEqual(
    expect.objectContaining({ url: expect.stringMatching(/^http:\/\//) }),
  )
  expect(await Service.discover({ file: registration, version: (version) => version.startsWith("3.") })).toBeUndefined()
})

test("ensures a missing service with native promises", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const starts: EnsureReason[] = []

  const endpoint = await ensure(
    {
      file: registration,
      version: "test",
      command: fixture.command("coordinated"),
      onStart: (reason) => starts.push(reason),
    },
    { spawnDelay: 50 },
  )
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(starts).toEqual(["missing"])
})

test("adds configured environment variables with native promises", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const endpoint = await ensure({
    file: registration,
    version: "test",
    command: fixture.command("environment"),
    env: { OPENCODE_SERVICE_ENV_TEST: "configured" },
  })
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(await Bun.file(registration + ".environment").text()).toBe("configured")
})

test("passes the prepared handoff to the replacement server", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("handoff")
  await fixture.waitForFile()
  await ensure({
    file: registration,
    version: "test",
    command: fixture.command("environment"),
    env: { OPENCODE_PTY_HANDOFF: "must-not-inherit" },
  })
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await Bun.file(registration + ".handoff").json()).toEqual(await Bun.file(registration + ".prepared").json())
  expect(await Bun.file(registration + ".pty-handoff").exists()).toBe(false)
})

test("waits for a live contender when another native contender fails", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration

  const endpoint = await ensure(
    {
      file: registration,
      version: "test",
      command: fixture.command("coordinated-failed-loser", "120"),
    },
    { spawnDelay: 50 },
  )
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
})

test("reports a failed registered service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("failed-owner")
  await fixture.waitForFile()

  await expect(ensure({ file: registration, version: "test", command: [] })).rejects.toThrow(
    "Background service failed to start",
  )
})

test("reports overlapping contender failures without recruiting replacements", async () => {
  await using fixture = await serviceFixture()
  const pending = ensure(
    { file: fixture.registration, version: "test", command: fixture.command("controlled") },
    { spawnDelay: 50 },
  ).catch((error: unknown) => error)
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(first, "fail")
  // Let discovery observe the exit across two accelerated spawn windows before the survivor exits.
  await Bun.sleep(150)
  await fixture.release(second, "fail")
  const error = await pending

  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("Server process exited with code 23")
  expect(error.message).toContain("storage initialization denied")
  expect(await fixture.starts()).toHaveLength(2)
})

test("retains a contender failure until the deadline while its survivor stalls", async () => {
  await using fixture = await serviceFixture()
  const settled = { early: false, moved: false }
  const pending = ensure(
    { file: fixture.registration, version: "test", command: fixture.command("controlled") },
    { spawnDelay: 50 },
  )
    .catch((error: unknown) => error)
    .finally(() => {
      settled.early = !settled.moved
    })
  const [first, second] = await fixture.waitForStarts(2)
  // The shell that started the first contender passes its exit status on to ensure; once that shell is gone and this
  // process has had its turn at the pipe, ensure knows the first contender failed.
  const shell = process.platform === "win32" ? undefined : ancestors(first)[0]
  await fixture.release(first, "fail")
  if (shell !== undefined) await waitForExit(shell)
  for (const _ of Array.from({ length: 3 })) await new Promise((resolve) => setImmediate(resolve))
  settled.moved = true
  setSystemTime(Date.now() + defaultEnsureTiming.promiseTimeout + 1)
  const error = await pending.finally(() => setSystemTime())

  expect(settled.early).toBe(false)
  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("Server process exited with code 23")
  expect(error.message).toContain("storage initialization denied")
  expect(await fixture.starts()).toHaveLength(2)
  expect(() => process.kill(second, 0)).not.toThrow()
})

test("accepts a surviving contender after a failure without recruiting replacements", async () => {
  await using fixture = await serviceFixture()
  const pending = ensure(
    { file: fixture.registration, version: "test", command: fixture.command("controlled") },
    { spawnDelay: 50 },
  )
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(first, "fail")
  await Bun.sleep(150)
  await fixture.release(second, "ready")
  const endpoint = await pending

  expect((await Service.discover({ file: fixture.registration, version: "test" }))?.url).toBe(endpoint.url)
  expect((await Bun.file(fixture.registration).json()).pid).toBe(second)
  expect(await fixture.starts()).toHaveLength(2)
})

test("recovers when an unresponsive contender is evicted after a prior failure", async () => {
  await using fixture = await serviceFixture()
  const options = { file: fixture.registration, version: "test", command: fixture.command("controlled") }
  const pending = ensure(options, { spawnDelay: 50 })
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(second, "hang")
  await fixture.waitForFile()
  setStartingLimit(options, 0)
  await fixture.release(first, "fail")
  const [, , third] = await fixture.waitForStarts(3)
  setStartingLimit(options, defaultEnsureTiming.startingLimit)
  await fixture.release(third, "ready")
  const endpoint = await pending
  fixture.track(third)

  expect((await Service.discover({ file: fixture.registration, version: "test" }))?.url).toBe(endpoint.url)
  expect((await Bun.file(fixture.registration).json()).pid).toBe(third)
})

test("reports a bounded contender stderr tail with native promises", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const error = await Service.ensure({
    file: registration,
    version: "test",
    command: fixture.command("stderr-failed"),
  }).catch((error: unknown) => error)

  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("actionable startup failure")
  expect(error.message.length).toBeLessThan(9_000)
}, 10_000)

test("evicts an unresponsive registered service before starting its replacement", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("hanging")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  const endpoint = await ensure(
    ...longRunning({
      file: registration,
      version: "test",
      command: fixture.command("delayed", "10"),
    }),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await fixture.record()).toContain(` ${original.pid} stopping: unresponsive, 3 health checks unanswered`)
  expect(await existing.exited).toBe(stoppedExitCode)
  expect(replacement.pid).not.toBe(original.pid)
  expect(endpoint.url).toBe(replacement.url)
})

test("replaces a running service that stops answering after three checks, with native promises", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("freezes")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()
  expect((await ensure({ file: registration, version: "test", command: [] })).url).toBe(original.url)
  // It has long been running, and freezes for good: it can't end by itself, however long it gets.
  await Bun.write(registration + ".freeze", "")
  await fixture.waitForFile(registration + ".frozen")

  const waits: number[] = []
  const endpoint = await ensure(
    ...longRunning(
      {
        file: registration,
        version: "test",
        command: fixture.command("environment"),
        onWait: (pid) => waits.push(pid),
      },
      { stopTimeout: 500 },
    ),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  // Its replacement is a starting one, which may be waited for.
  expect(waits).not.toContain(original.pid)
  expect(replacement.pid).not.toBe(original.pid)
  expect(endpoint.url).toBe(replacement.url)
  expect(await Bun.file(join(fixture.directory, "service-record.log")).text()).toMatch(
    new RegExp(`^\\S+ ${original.pid} stopping: unresponsive, 3 health checks unanswered`, "m"),
  )
  existing.kill("SIGKILL")
})

test("replaces a starting service whose process is gone after three checks, with native promises", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  // Its port answers nothing, and its registration, just written, names a process that is gone.
  fixture.spawn("hanging")
  await fixture.waitForFile()
  const dead = Bun.spawnSync(["true"]).pid
  await Bun.write(registration, JSON.stringify({ ...(await Bun.file(registration).json()), pid: dead }))

  const waits: number[] = []
  const endpoint = await ensure({
    file: registration,
    version: "test",
    command: fixture.command("delayed", "10"),
    onWait: (pid) => waits.push(pid),
  })
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  // Its replacement is a starting one, which may be waited for.
  expect(waits).not.toContain(dead)
  expect(replacement.pid).not.toBe(dead)
  expect(endpoint.url).toBe(replacement.url)
  expect(await fixture.record()).toContain(` ${dead} stopping: unresponsive, 3 health checks unanswered`)
})

test("recovers when the starting service it waits for is stopped", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const starting = fixture.spawn("starting")
  await fixture.waitForFile()
  const result = ensure({ file: registration, version: "test", command: fixture.command("delayed", "10") })

  await fixture.waitForFile(registration + ".status-request")
  await stop({ file: registration })
  const endpoint = await result
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await starting.exited).toBe(stoppedExitCode)
  expect(replacement.pid).not.toBe(starting.pid)
  expect(endpoint.url).toBe(replacement.url)
})

test("replaces a crashed service whose registration names a dead process", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const crashed = fixture.spawn("graceful")
  await fixture.waitForFile()
  crashed.kill("SIGKILL")
  await crashed.exited

  const starts: EnsureReason[] = []
  const endpoint = await ensure(
    {
      file: registration,
      version: "test",
      command: fixture.command("delayed", "10"),
      onStart: (reason) => starts.push(reason),
    },
    { spawnDelay: 50 },
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(replacement.pid).not.toBe(crashed.pid)
  expect(endpoint.url).toBe(replacement.url)
  expect(starts).toEqual(["missing"])
})

test("stops the registered service even when terminal handoff fails", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("handoff-broken")
  await fixture.waitForFile()

  await Service.stop({ file: registration, pty: "handoff" })

  expect(await fixture.signal()).toBe(stopSignal)
  expect(await Bun.file(registration).exists()).toBe(false)
  expect((await Bun.file(registration + ".pty-handoff").json()).handoff).toBeNull()
})

test("records why it stops an unresponsive service, and tells its replacement, with native promises", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("hanging")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  await ensure(...longRunning({ file: registration, version: "test", command: fixture.command("environment") }))
  fixture.track((await Bun.file(registration).json()).pid)

  expect(await existing.exited).toBe(stoppedExitCode)
  const record = await Bun.file(join(fixture.directory, "service-record.log")).text()
  expect(record).toMatch(
    new RegExp(
      `^\\S+ ${original.pid} stopping: unresponsive, \\d+ health checks unanswered over (\\d+\\.\\d) s; SIGTERM from pid ${process.pid} \\(`,
      "m",
    ),
  )
  expect(await Bun.file(registration + ".start-reason").text()).toStartWith(
    `replaces ${original.pid}, which did not answer; started by pid ${process.pid} (`,
  )
})

test("waits for a starting service that stalls, without stopping it or starting another, with native promises", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("stalled")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  const starts: EnsureReason[] = []
  const waits: string[] = []
  const endpoint = await ensure({
    file: registration,
    version: "test",
    command: fixture.command("environment"),
    onStart: (reason) => starts.push(reason),
    onWait: (pid, limit) => {
      waits.push(`${pid} ${limit}`)
      // Longer than the three unanswered checks (3 × 100 ms) after which a running one is stopped.
      setTimeout(() => void Bun.write(registration + ".resume", ""), 1_000)
    },
  })

  expect(endpoint.url).toBe(original.url)
  expect(await Bun.file(registration + ".resumed").exists()).toBe(true)
  expect(existing.exitCode).toBe(null)
  expect(await fixture.signal()).toBeUndefined()
  expect(starts).toEqual([])
  expect(waits).toHaveLength(1)
  expect(waits[0]).toStartWith(`${original.pid} `)
  expect(Number(waits[0]!.split(" ")[1])).toBeGreaterThan(3_000)
  expect(await Bun.file(registration + ".start-reason").exists()).toBe(false)
  expect((await Bun.file(registration).json()).pid).toBe(original.pid)
})

test("signals the registered service process", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("graceful")
  await fixture.waitForFile()

  await Service.stop({ file: registration })

  expect(await fixture.signal()).toBe(stopSignal)
  expect(await Bun.file(registration).exists()).toBe(false)
})

test("stop escalates when the registration disappears before the process exits", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("lingering", "60000")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  await stop({ file: registration }, { stopTimeout: 500 })

  expect(await fixture.record()).toMatch(
    new RegExp(`^\\S+ ${original.pid} stopping: .*; SIGTERM from pid ${process.pid} \\(`, "m"),
  )
  expect(() => process.kill(original.pid, 0)).toThrow()
  await expectNotListening(original.url)
  expect(await Bun.file(registration).exists()).toBe(false)
  await existing.exited
})

// A service bounds its own shutdown (10 s in the CLI); a stop waits stopTimeout, 12 s by default, before SIGKILL.
test.skipIf(!catchesSigterm)("stop lets a service finish shutting down within stopTimeout", async () => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("lingering", "700")
  await fixture.waitForFile()

  await Service.stop(withEnsureTiming({ file: fixture.registration }, { stopPollInterval: 5 }))

  await existing.exited
  expect(existing.signalCode).toBeNull()
  expect(existing.exitCode).toBe(0)
  expect(defaultEnsureTiming.stopTimeout).toBe(12_000)
})

test.skipIf(process.platform === "win32")("stop fails when the process survives SIGKILL", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawnUnreaped("lingering", "60000")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  await expect(stop({ file: registration }, { stopTimeout: 500, killTimeout: 500 })).rejects.toThrow(
    `Server process ${original.pid} is still running`,
  )
  expect(await fixture.record()).toContain(` ${original.pid} stopping: asked to stop; SIGTERM`)
})

// On Windows the original process cannot outlive SIGTERM, so no successor can register before it exits.
test.skipIf(!catchesSigterm)(
  "stop waits for the original process while preserving a newly registered successor",
  async () => {
    await using fixture = await serviceFixture()
    const registration = fixture.registration
    const existing = fixture.spawn("lingering", "60000")
    await fixture.waitForFile()
    const original = await Bun.file(registration).json()
    // Boot the successor before stopping so registering it does not race the accelerated grace window.
    const successor = fixture.spawn("controlled")
    await fixture.waitForStarts(1)
    // Its end is this test's to give: `stop` would kill it after its limit, on a busy machine before it unregistered.
    const stopping = stop({ file: registration }, { stopTimeout: 60_000 })

    try {
      await fixture.waitForFile(registration + ".unregistered")
      await fixture.release(successor.pid, "ready")
      await fixture.waitForFile()
      const replacement = await Bun.file(registration).json()
      expect(existing.exitCode).toBe(null)
      expect(replacement.pid).toBe(successor.pid)
      expect(await Promise.race([stopping.then(() => "stopped"), Bun.sleep(100).then(() => "waiting")])).toBe("waiting")

      existing.kill("SIGKILL")
      await stopping

      expect(() => process.kill(original.pid, 0)).toThrow()
      await expectNotListening(original.url)
      expect(await Bun.file(registration).json()).toEqual(replacement)
      expect(await fetch(new URL("/api/info", replacement.url)).then((response) => response.json())).toMatchObject({
        pid: successor.pid,
      })
      expect(successor.exitCode).toBe(null)
    } finally {
      existing.kill("SIGKILL")
      await stopping
    }
  },
)
