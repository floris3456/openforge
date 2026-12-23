import { expect } from "bun:test"
import { mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { waitForExit } from "./service-timing"

// Windows has no catchable SIGTERM: process.kill ends the target at once with exit code 1, so the
// service's SIGTERM handler (record the signal, unregister a lingering server, exit 0) runs only on POSIX.
export const catchesSigterm = process.platform !== "win32"
export const stopSignal = catchesSigterm ? "SIGTERM" : undefined
export const stoppedExitCode = catchesSigterm ? 0 : 1

/** Every fixture of this test run, for {@link leftovers}. */
const fixtures = new Set<{ readonly registration: string; pids?: readonly number[] }>()

/**
 * The fixture services of this test run that still run, after every test disposed its fixture: a test that leaves one
 * behind leaves a process on the machine that ran the suite.
 */
export async function leftovers() {
  const pids = await Promise.all(
    [...fixtures].map(async (fixture) => fixture.pids ?? (await recorded(fixture.registration))),
  )
  return pids.flat().filter((pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  })
}

/**
 * The pids of the fixture services started for `registration`, each recorded by the service itself. A line still being
 * written has no end yet, and what is there of it would be another process's PID.
 */
const recorded = async (registration: string) =>
  (
    await Bun.file(registration + ".pids")
      .text()
      .catch(() => "")
  )
    .split("\n")
    .slice(0, -1)
    .map(Number)

export async function serviceFixture() {
  const directory = await mkdtemp(join(tmpdir(), "opencode-client-service-"))
  const registration = join(directory, "service.json")
  // Its services end when this test run is gone, also when it was killed before disposing them.
  await writeFile(join(directory, "runner"), String(process.pid))
  const entry: { readonly registration: string; pids?: readonly number[] } = { registration }
  fixtures.add(entry)
  const processes: Bun.Subprocess[] = []
  const pids = new Set<number>()
  const starts = async () =>
    (
      await Bun.file(registration + ".starts")
        .text()
        .catch(() => "")
    )
      .split("\n")
      .slice(0, -1)
      .map(Number)
  const command = (mode: string, ...args: string[]) => [
    process.execPath,
    join(import.meta.dir, "service.ts"),
    registration,
    mode,
    ...args,
  ]

  return {
    directory,
    registration,
    command,
    starts,
    // These waits have no bound of their own: the test's timeout bounds them. A count of attempts, 600 of 5 ms, ran
    // out in 4 s on a busy machine while the starts it waited for came.
    async waitForStarts(count: number) {
      while (true) {
        const result = await starts()
        if (result.length >= count) return result
        await Bun.sleep(5)
      }
    },
    async release(pid: number, action: "fail" | "hang" | "ready") {
      const file = registration + `.release-${pid}`
      await Bun.write(file + ".tmp", action)
      await rename(file + ".tmp", file)
      if (action === "fail") await waitForExit(pid)
    },
    spawn(mode: string, ...args: string[]) {
      const subprocess = Bun.spawn(command(mode, ...args), { stdout: "ignore", stderr: "inherit" })
      processes.push(subprocess)
      return subprocess
    },
    // The service's parent execs `sleep`, which never reaps it, so SIGKILL leaves a zombie that
    // still answers `kill(pid, 0)`. Terminating the returned parent lets init reap the service.
    spawnUnreaped(mode: string, ...args: string[]) {
      const subprocess = Bun.spawn(["sh", "-c", '"$@" & exec sleep 60', "sh", ...command(mode, ...args)], {
        stdout: "ignore",
        stderr: "inherit",
      })
      processes.push(subprocess)
      return subprocess
    },
    // Service.ensure detaches contenders; track the elected process before asserting.
    track(pid: number) {
      pids.add(pid)
    },
    // The signal the service recorded while shutting down, if its handler ran.
    signal() {
      return Bun.file(registration + ".signal")
        .text()
        .catch(() => undefined)
    },
    async waitForFile(file = registration) {
      while (!(await Bun.file(file).exists())) await Bun.sleep(5)
    },
    /** Dates the registration so many minutes from now, as the clock being set since does. */
    async date(minutes: number) {
      const time = new Date(Date.now() + minutes * 60_000)
      await utimes(registration, time, time)
    },
    /** What the clients wrote about the services they stopped. */
    record: () => Bun.file(join(directory, "service-record.log")).text(),
    async [Symbol.asyncDispose]() {
      // Every service it started, tracked or not: detached contenders that never registered, and services a test
      // started through `ensure` and failed before tracking.
      entry.pids = await recorded(registration)
      for (const pid of [...(await starts()), ...entry.pids]) pids.add(pid)
      await Promise.all([
        ...processes.map(async (subprocess) => {
          subprocess.kill("SIGTERM")
          await subprocess.exited
        }),
        ...[...pids].map(async (pid) => {
          try {
            process.kill(pid, "SIGTERM")
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
          }
          await waitForExit(pid)
        }),
      ]).finally(() => rm(directory, { recursive: true, force: true }))
    },
  }
}

/** The processes above `pid`, nearest first, up to init. */
export function ancestors(pid: number) {
  const parent = (child: number) =>
    Number(
      Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(child)])
        .stdout.toString()
        .trim(),
    )
  const chain: number[] = []
  for (let current = parent(pid); current > 1 && chain.length < 64; current = parent(current)) chain.push(current)
  return chain
}

// The service listens on an ephemeral port. Once it stops, any process may reuse that port for an outgoing connection
// (Windows hands them out from 49152 up, and other suites run alongside), so binding it again proves nothing. What the
// tests need is that nothing accepts connections there anymore.
export async function expectNotListening(url: string) {
  const outcome = await fetch(url).then(
    (response) => `listening (${response.status})`,
    () => "no response",
  )
  expect(outcome).toBe("no response")
}
