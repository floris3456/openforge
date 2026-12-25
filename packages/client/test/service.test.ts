import { NodeFileSystem } from "@effect/platform-node"
import { expect, setDefaultTimeout, test } from "bun:test"
import { Clock, Duration, Effect, FileSystem } from "effect"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Service, type EnsureReason } from "../src/effect/service"
import {
  ancestors,
  catchesSigterm,
  expectNotListening,
  serviceFixture,
  stopSignal,
  stoppedExitCode,
} from "./fixture/service-fixture"
import { accelerate, longRunning, serviceTestLimit, setStartingLimit, waitForExit } from "./fixture/service-timing"
import { standIn } from "./fixture/stand-in"
import { until } from "./fixture/wait"
import { defaultEnsureTiming, withEnsureTiming } from "../src/service-timing"

setDefaultTimeout(serviceTestLimit)

const ensure = accelerate(Service.ensure)
const stop = accelerate(Service.stop)

// Service.ensure without a command starts `openforge` from PATH: a test that did would start the installed release.
test.skipIf(process.platform === "win32")("no test here reaches an installed openforge", () => {
  const found = Bun.spawnSync(["sh", "-c", "command -v openforge"], { env: process.env }).stdout.toString().trim()
  expect(found).toBe(join(standIn, "openforge"))
  const ran = Bun.spawnSync([found, "serve", "--service"])
  expect(ran.exitCode).toBe(1)
  expect(ran.stderr.toString()).toContain("a client test ran openforge from PATH: serve --service")
})

test("a concurrent same-version start cannot invalidate a resolved endpoint", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("modern")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  const starts: EnsureReason[] = []
  const first = run(
    ensure({
      file: registration,
      version: "test",
      command: [],
      onStart: (reason) => starts.push(reason),
    }),
  )
  await fixture.waitForFile(registration + ".first-request")

  const resolved = await run(ensure({ file: registration, version: "test", command: [] }))
  expect(resolved.url).toBe(original.url)

  await writeFile(registration + ".release", "")
  await first

  expect(starts).toEqual([])
  expect(await Bun.file(registration).json()).toEqual(original)
  expect(await status(resolved.url)).toMatchObject({ version: "test", pid: original.pid })
})

test("reuses a compatible registered service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("compatible")
  await fixture.waitForFile()

  const starts: EnsureReason[] = []
  const endpoint = await run(
    ensure({
      file: registration,
      version: (version) => version.startsWith("2."),
      command: [],
      onStart: (reason) => starts.push(reason),
    }),
  )

  expect(endpoint.url).toBe((await Bun.file(registration).json()).url)
  expect(starts).toEqual([])
  expect(existing.exitCode).toBe(null)
})

test("adds configured environment variables when starting a service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const endpoint = await run(
    ensure({
      file: registration,
      version: "test",
      command: fixture.command("environment"),
      env: { OPENCODE_SERVICE_ENV_TEST: "configured" },
    }),
  )
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(await Bun.file(registration + ".environment").text()).toBe("configured")
})

test("replaces an incompatible registered service", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("incompatible")
  await fixture.waitForFile()

  const starts: EnsureReason[] = []
  const endpoint = await run(
    ensure({
      file: registration,
      version: (version) => version.startsWith("2."),
      command: fixture.command("delayed-compatible", "10"),
      onStart: (reason) => starts.push(reason),
    }),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await existing.exited).toBe(stoppedExitCode)
  expect(replacement.version).toBe("2.1.0-next.1")
  expect(endpoint.url).toBe(replacement.url)
  expect(starts).toEqual(["version-mismatch"])
})

test("waits for a registered service to finish starting", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const process = fixture.spawn("starting")
  await fixture.waitForFile()
  const result = run(ensure({ file: registration, version: "test", command: [] }))

  await fixture.waitForFile(registration + ".status-request")
  expect(process.exitCode).toBe(null)
  await writeFile(registration + ".release", "")
  expect((await result).url).toBe((await Bun.file(registration).json()).url)
})

test("recovers when the starting service it waits for is stopped", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const starting = fixture.spawn("starting")
  await fixture.waitForFile()
  const result = run(ensure({ file: registration, version: "test", command: fixture.command("delayed", "10") }))

  await fixture.waitForFile(registration + ".status-request")
  await run(stop({ file: registration }))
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
  const endpoint = await run(
    ensure(
      {
        file: registration,
        version: "test",
        command: fixture.command("delayed", "10"),
        onStart: (reason) => starts.push(reason),
      },
      { spawnDelay: 50 },
    ),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(replacement.pid).not.toBe(crashed.pid)
  expect(endpoint.url).toBe(replacement.url)
  expect(starts).toEqual(["missing"])
})

test("reports a failed registered service without spawning", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const process = fixture.spawn("failed-owner")
  await fixture.waitForFile()

  await expect(run(ensure({ file: registration, version: "test", command: [] }))).rejects.toThrow(
    "Background service failed to start",
  )
  expect(process.exitCode).toBe(null)
})

test("evicts an unresponsive registered service before starting its replacement", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("hanging")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  const endpoint = await run(
    ensure(
      ...longRunning({
        file: registration,
        version: "test",
        command: fixture.command("delayed", "10"),
      }),
    ),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await fixture.record()).toContain(` ${original.pid} stopping: unresponsive, 3 health checks unanswered`)
  expect(await existing.exited).toBe(stoppedExitCode)
  expect(replacement.pid).not.toBe(original.pid)
  expect(endpoint.url).toBe(replacement.url)
  expect(await status(endpoint.url)).toMatchObject({ version: "test", pid: replacement.pid })
})

test("records why it stops an unresponsive service, and tells its replacement", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("hanging")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  await run(ensure(...longRunning({ file: registration, version: "test", command: fixture.command("environment") })))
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

test("waits for a starting service that stalls, without stopping it or starting another", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("stalled")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  const starts: EnsureReason[] = []
  const waits: string[] = []
  const endpoint = await run(
    ensure({
      file: registration,
      version: "test",
      command: fixture.command("environment"),
      onStart: (reason) => starts.push(reason),
      onWait: (pid, limit) => {
        waits.push(`${pid} ${limit}`)
        // Longer than the three unanswered checks (3 × 100 ms) after which a running one is stopped.
        setTimeout(() => void Bun.write(registration + ".resume", ""), 1_000)
      },
    }),
  )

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

test("replaces a running service that stops answering after three checks", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("freezes")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()
  expect((await run(ensure({ file: registration, version: "test", command: [] }))).url).toBe(original.url)
  // It has long been running, and freezes for good: it can't end by itself, however long it gets.
  await Bun.write(registration + ".freeze", "")
  await fixture.waitForFile(registration + ".frozen")

  const waits: number[] = []
  const endpoint = await run(
    ensure(
      ...longRunning(
        {
          file: registration,
          version: "test",
          command: fixture.command("environment"),
          onWait: (pid) => waits.push(pid),
        },
        { stopTimeout: 500 },
      ),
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

test("replaces a starting service whose process is gone after three checks", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  // Its port answers nothing, and its registration, just written, names a process that is gone.
  fixture.spawn("hanging")
  await fixture.waitForFile()
  const dead = Bun.spawnSync(["true"]).pid
  await Bun.write(registration, JSON.stringify({ ...(await Bun.file(registration).json()), pid: dead }))

  const waits: number[] = []
  const endpoint = await run(
    ensure({
      file: registration,
      version: "test",
      command: fixture.command("delayed", "10"),
      onWait: (pid) => waits.push(pid),
    }),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  // Its replacement is a starting one, which may be waited for.
  expect(waits).not.toContain(dead)
  expect(replacement.pid).not.toBe(dead)
  expect(endpoint.url).toBe(replacement.url)
  expect(await fixture.record()).toContain(` ${dead} stopping: unresponsive, 3 health checks unanswered`)
})

test("records a stop it is asked for, and the reason of a start with none registered", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  await run(ensure({ file: registration, version: "test", command: fixture.command("environment") }))
  const started = await Bun.file(registration).json()
  fixture.track(started.pid)
  expect(await Bun.file(registration + ".start-reason").text()).toStartWith(
    `none registered; started by pid ${process.pid} (`,
  )

  await run(stop({ file: registration }))

  expect(await Bun.file(join(fixture.directory, "service-record.log")).text()).toMatch(
    new RegExp(`^\\S+ ${started.pid} stopping: asked to stop; SIGTERM from pid ${process.pid} \\(`, "m"),
  )
})

test("signals an unresponsive registered service process", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const process = fixture.spawn("hanging")
  await fixture.waitForFile()

  await run(Service.stop({ file: registration }))
  await process.exited
  expect(await fixture.signal()).toBe(stopSignal)
  expect(await Bun.file(registration).exists()).toBe(false)
})

test("stop escalates when the registration disappears before the process exits", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("lingering", "60000")
  await fixture.waitForFile()
  const original = await Bun.file(registration).json()

  await run(stop({ file: registration }, { stopTimeout: 500 }))

  expect(await fixture.record()).toMatch(
    new RegExp(`^\\S+ ${original.pid} stopping: .*; SIGTERM from pid ${process.pid} \\(`, "m"),
  )
  expect(() => process.kill(original.pid, 0)).toThrow()
  await expectNotListening(original.url)
  expect(await Bun.file(registration).exists()).toBe(false)
  await existing.exited
  expect(await Bun.file(join(fixture.directory, "service-record.log")).text()).toMatch(
    new RegExp(
      `^\\S+ ${original.pid} killing: still running [\\d.]+ s after SIGTERM; SIGKILL from pid ${process.pid} \\(`,
      "m",
    ),
  )
})

// A service bounds its own shutdown (10 s in the CLI); a stop waits stopTimeout, 12 s by default, before SIGKILL.
test.skipIf(!catchesSigterm)("stop lets a service finish shutting down within stopTimeout", async () => {
  await using fixture = await serviceFixture()
  const existing = fixture.spawn("lingering", "700")
  await fixture.waitForFile()

  await run(Service.stop(withEnsureTiming({ file: fixture.registration }, { stopPollInterval: 5 })))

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

  await expect(run(stop({ file: registration }, { stopTimeout: 500, killTimeout: 500 }))).rejects.toThrow(
    `Server process ${original.pid} is still running`,
  )
  expect(await fixture.record()).toContain(` ${original.pid} stopping: asked to stop; SIGTERM`)
})

// A TUI that restarts on a new release replaces itself (execve), and the new image never reaps a child the old one
// started: a service started as its child would stay a zombie once stopped, and a zombie still counts as running.
test.skipIf(process.platform === "win32")(
  "a service started by ensure is no child of the starting process and stops after that process replaced itself",
  async () => {
    await using fixture = await serviceFixture()
    const registration = fixture.registration
    const starter = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixture", "ensure-and-exec.ts"),
        registration,
        ...fixture.command("graceful"),
      ],
      { stdout: "ignore", stderr: "inherit" },
    )
    try {
      await fixture.waitForFile(registration + ".ensured")
      const info = await Bun.file(registration).json()
      fixture.track(info.pid)
      expect(ancestors(info.pid)).not.toContain(starter.pid)
      expect(ancestors(info.pid)).not.toContain(process.pid)
      // execve keeps the PID; wait until the starter runs `sleep`.
      await until(
        () =>
          Bun.spawnSync(["ps", "-o", "comm=", "-p", String(starter.pid)])
            .stdout.toString()
            .trim()
            .endsWith("sleep"),
        10_000,
        "the starter replacing itself with sleep",
      )
      await run(stop({ file: registration }))
      expect(() => process.kill(info.pid, 0)).toThrow()
    } finally {
      starter.kill("SIGKILL")
      await starter.exited
    }
  },
  15_000,
)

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
    const stopping = run(stop({ file: registration }, { stopTimeout: 60_000 }))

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
      expect(await status(replacement.url)).toMatchObject({ pid: successor.pid })
      expect(successor.exitCode).toBe(null)
    } finally {
      existing.kill("SIGKILL")
      await stopping
    }
  },
)

test("signals an incompatible service before starting its replacement", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const existing = fixture.spawn("old")
  await fixture.waitForFile()
  const endpoint = await run(
    ensure({
      file: registration,
      version: "test",
      command: fixture.command("delayed", "10"),
    }),
  )
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await existing.exited).toBe(stoppedExitCode)
  expect(endpoint.url).toBe(replacement.url)
})

test("waits for a slow winner while bounding lock probes", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const endpoint = await run(
    ensure(
      {
        file: registration,
        version: "test",
        command: fixture.command("coordinated", "300"),
      },
      { spawnDelay: 50 },
    ),
  )
  // Six spawn delays long both were there, and a third would have been one too many.
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(await status(endpoint.url)).toMatchObject({ version: "test", pid: info.pid })
  expect((await Bun.file(registration + ".starts").text()).trim().split("\n")).toHaveLength(2)
})

test("waits for a live contender when another contender fails", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const endpoint = await run(
    ensure(
      {
        file: registration,
        version: "test",
        command: fixture.command("coordinated-failed-loser", "120"),
      },
      { spawnDelay: 50 },
    ),
  )
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
})

test("reports a contender that fails to start", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  await expect(
    run(
      ensure({
        file: registration,
        version: "test",
        command: fixture.command("failed"),
      }),
    ),
  ).rejects.toThrow("Server process exited with code 1")
})

test("reports overlapping contender failures without recruiting replacements", async () => {
  await using fixture = await serviceFixture()
  const pending = run(
    ensure({ file: fixture.registration, version: "test", command: fixture.command("controlled") }, { spawnDelay: 50 }),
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

// ensure's deadline runs on a clock that stands still until the test moves it past: on the busy 5090 the contenders
// took longer to start than a real 500 ms deadline, which ended ensure before the first of them failed.
test("retains a contender failure until the deadline while its survivor stalls", async () => {
  await using fixture = await serviceFixture()
  const deadline = 500
  const clock = heldClock()
  const settled = { early: false, done: false }
  const pending = run(
    ensure(
      { file: fixture.registration, version: "test", command: fixture.command("controlled") },
      { spawnDelay: 50, promiseTimeout: deadline },
    ).pipe(Effect.provideService(Clock.Clock, clock)),
  )
    .catch((error: unknown) => error)
    .finally(() => {
      settled.done = true
      settled.early = clock.moved === 0
    })
  const [first, second] = await fixture.waitForStarts(2)
  // The shell that started the first contender passes its exit status on to ensure; once that shell is gone and this
  // process has had its turn at the pipe, ensure knows the first contender failed.
  const shell = process.platform === "win32" ? undefined : ancestors(first)[0]
  await fixture.release(first, "fail")
  if (shell !== undefined) await waitForExit(shell)
  for (const _ of Array.from({ length: 3 })) await new Promise((resolve) => setImmediate(resolve))
  expect(settled.done).toBe(false)
  clock.move(deadline + 1)
  const error = await pending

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
  const pending = run(
    ensure({ file: fixture.registration, version: "test", command: fixture.command("controlled") }, { spawnDelay: 50 }),
  )
  const [first, second] = await fixture.waitForStarts(2)
  await fixture.release(first, "fail")
  await Bun.sleep(150)
  await fixture.release(second, "ready")
  const endpoint = await pending

  expect((await run(Service.discover({ file: fixture.registration, version: "test" })))?.url).toBe(endpoint.url)
  expect((await Bun.file(fixture.registration).json()).pid).toBe(second)
  expect(await fixture.starts()).toHaveLength(2)
})

test("recovers when an unresponsive contender is evicted after a prior failure", async () => {
  await using fixture = await serviceFixture()
  const options = { file: fixture.registration, version: "test", command: fixture.command("controlled") }
  const pending = run(ensure(options, { spawnDelay: 50 }))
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

  expect((await run(Service.discover({ file: fixture.registration, version: "test" })))?.url).toBe(endpoint.url)
  expect((await Bun.file(fixture.registration).json()).pid).toBe(third)
})

test("reports a bounded contender stderr tail", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const error = await run(
    Service.ensure({
      file: registration,
      version: "test",
      command: fixture.command("stderr-failed"),
    }),
  ).catch((error: unknown) => error)

  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw error
  expect(error.message).toContain("actionable startup failure")
  expect(error.message.length).toBeLessThan(9_000)
}, 10_000)

test("reports a contender terminated by a signal", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  await expect(
    run(
      ensure({
        file: registration,
        version: "test",
        command: fixture.command("signal"),
      }),
    ),
  ).rejects.toThrow(/Server process (terminated by|exited with code)/)
})

test.skipIf(process.platform === "win32")("points an illegal instruction at the CPU requirements", async () => {
  await using fixture = await serviceFixture()
  await expect(
    // A shell, not the Bun fixture: Bun's crash handler intercepts SIGILL.
    run(ensure({ file: fixture.registration, version: "test", command: ["sh", "-c", "kill -ILL $$"] })),
  ).rejects.toThrow(/terminated by SIGILL\. .*this CPU may be too old for openforge/)
})

test("reports a slow contender that eventually fails", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  await expect(
    run(
      ensure(
        {
          file: registration,
          version: "test",
          command: fixture.command("delayed-failed", "150"),
        },
        { spawnDelay: 50 },
      ),
    ),
  ).rejects.toThrow("Server process exited with code 1")
})

// The contender stays starting until the old owner it must replace has appeared and been stopped, however long the old
// one takes to start: with a contender that started serving 500 ms on, a busy machine's slow start of the old one let
// the contender register first, ensure answered, and the old one, never replaced, kept the test waiting (21 Dec 2026,
// a booked suites run on the 5090; reproduced with the old one started 700 ms late).
test("replaces an incompatible owner that appears during startup", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const starting = run(ensure({ file: registration, version: "test", command: fixture.command("controlled") }))
  const [contender] = await fixture.waitForStarts(1)
  const old = fixture.spawn("old")
  await old.exited
  await fixture.release(contender!, "ready")
  const endpoint = await starting
  const info = await Bun.file(registration).json()
  fixture.track(info.pid)

  expect(endpoint.url).toBe(info.url)
  expect(info.version).toBe("test")
  expect(info.pid).toBe(contender)
})

/** The live clock's sleeps with a time that stands still until `move` puts it forward. */
function heldClock() {
  const live = Clock.Clock.defaultValue()
  const start = live.currentTimeMillisUnsafe()
  const clock = {
    moved: 0,
    move: (millis: number) => void (clock.moved += millis),
    currentTimeMillisUnsafe: () => start + clock.moved,
    currentTimeMillis: Effect.sync(() => start + clock.moved),
    currentTimeNanosUnsafe: () => BigInt(start + clock.moved) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(start + clock.moved) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(start + clock.moved) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(start + clock.moved) * 1_000_000n),
    sleep: (duration: Duration.Duration) => live.sleep(duration),
  }
  return clock
}

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) {
  return Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)))
}

async function status(url: string) {
  return fetch(new URL("/api/info", url), { signal: AbortSignal.timeout(1_000) }).then((response) => response.json())
}
