import { describe, expect } from "bun:test"
import { chmod, copyFile } from "node:fs/promises"
import path from "node:path"
import { Duration, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { ShellRunaway } from "@opencode/core/shell/runaway"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)
const minute = 60_000

/** Watches a command whose use at each moment `read` tells, for `minutes`, and gives what the watch found. */
const watched = (read: (elapsed: number) => ShellRunaway.Usage | undefined, minutes = 60) =>
  Effect.gen(function* () {
    let elapsed = 0
    const fiber = yield* ShellRunaway.wait(1).pipe(
      Effect.map((found) => ({ ...found, at: elapsed })),
      Effect.provideService(ShellRunaway.Usage, async () => read(elapsed)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const step = Duration.toMillis(ShellRunaway.LOOK)
    for (; elapsed < minutes * minute && !fiber.pollUnsafe(); ) {
      yield* Effect.promise(() => Bun.sleep(0))
      elapsed += step
      yield* TestClock.adjust(step)
    }
    const found = fiber.pollUnsafe() ? yield* Fiber.join(fiber) : undefined
    yield* Fiber.interrupt(fiber)
    return found
  })

describe("ShellRunaway.wait", () => {
  it.effect("finds a command that computes in silence", () =>
    Effect.gen(function* () {
      const found = yield* watched((elapsed) => ({ processor: elapsed * 0.96, written: 10 }))
      expect(found).toMatchObject({ silent: 5 * minute, processor: 4.8 * minute })
    }),
  )

  it.effect("counts from the last thing it wrote", () =>
    Effect.gen(function* () {
      const found = yield* watched((elapsed) => ({
        processor: elapsed,
        written: Math.min(elapsed, 20 * minute),
      }))
      expect(found).toMatchObject({ silent: 5 * minute, processor: 5 * minute })
      expect(found?.at).toBeGreaterThanOrEqual(25 * minute)
    }),
  )

  it.effect("leaves a command that writes now and then alone", () =>
    Effect.gen(function* () {
      expect(
        yield* watched((elapsed) => ({ processor: elapsed * 8, written: Math.floor(elapsed / (4 * minute)) })),
      ).toBeUndefined()
    }),
  )

  it.effect("leaves a build that is silent for a moment on many cores alone", () =>
    Effect.gen(function* () {
      expect(
        yield* watched((elapsed) => ({ processor: elapsed * 16, written: Math.floor(elapsed / (2 * minute)) })),
      ).toBeUndefined()
    }),
  )

  it.effect("leaves a command that waits alone", () =>
    Effect.gen(function* () {
      expect(yield* watched((elapsed) => ({ processor: elapsed * 0.01, written: 0 }), 240)).toBeUndefined()
    }),
  )

  it.effect("says nothing while it can't tell what the command uses", () =>
    Effect.gen(function* () {
      expect(yield* watched(() => undefined)).toBeUndefined()
      expect(
        yield* watched((elapsed) => (elapsed % (4 * minute) === 0 ? undefined : { processor: elapsed, written: 0 })),
      ).toBeUndefined()
    }),
  )

  it.effect("goes on after a reading that fails", () =>
    Effect.gen(function* () {
      const found = yield* watched((elapsed) => {
        if (elapsed === 0) throw new Error("no such process")
        return { processor: elapsed, written: 0 }
      })
      expect(found).toMatchObject({ silent: 5 * minute })
    }),
  )
})

describe.skipIf(process.platform !== "linux")("ShellRunaway.usage", () => {
  const spawned = (command: string) => Bun.spawn(["/bin/sh", "-c", command], { detached: true, stdout: "ignore" })
  const settled = async (pid: number, enough: (usage: ShellRunaway.Usage) => boolean) => {
    for (let tries = 0; tries < 400; tries++) {
      const usage = await ShellRunaway.usage(pid)
      if (usage && enough(usage)) return usage
      await Bun.sleep(25)
    }
    throw new Error("it never used that much")
  }

  it.live("counts what a command's children use and write, ended ones included", () =>
    withTempDir((tmp) =>
      Effect.promise(async () => {
        const file = path.join(tmp.path, "written")
        const child = spawned(
          `sh -c 'i=0; while [ $i -lt 1000000 ]; do i=$((i+1)); done; head -c 5000 /dev/zero > ${file}'; sleep 60 & wait`,
        )
        try {
          const usage = await settled(child.pid, (usage) => usage.written >= 5_000)
          expect(usage.written).toBeLessThan(6_000)
          // The loop's process has ended by now.
          expect(usage.processor).toBeGreaterThanOrEqual(100)
          const later = await ShellRunaway.usage(child.pid)
          expect(later).toEqual(usage)
        } finally {
          process.kill(-child.pid, "SIGKILL")
          await child.exited
        }
      }),
    ),
  )

  it.live("counts a process whose parent has ended", () =>
    Effect.promise(async () => {
      const child = spawned("(sh -c 'while :; do :; done' &); sleep 60")
      try {
        const usage = await settled(child.pid, (usage) => usage.processor >= 200)
        expect(usage.written).toBe(0)
      } finally {
        process.kill(-child.pid, "SIGKILL")
        await child.exited
      }
    }),
  )

  it.live("counts a process that left the command's session", () =>
    Effect.promise(async () => {
      const child = spawned("setsid sh -c 'while :; do :; done' & wait")
      try {
        const usage = await settled(child.pid, (usage) => usage.processor >= 200)
        expect(usage.written).toBe(0)
      } finally {
        for (const line of Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="]).stdout.toString().split("\n")) {
          const [pid, parent] = line.trim().split(/\s+/).map(Number)
          if (parent === child.pid) process.kill(pid!, "SIGKILL")
        }
        await child.exited
      }
    }),
  )

  it.live("doesn't know a process that is gone", () =>
    Effect.promise(async () => {
      const child = spawned("exit 0")
      await child.exited
      expect(await ShellRunaway.usage(child.pid)).toBeUndefined()
    }),
  )

  // Linux keeps what a program its user may run but not read has done from that user, as it does another user's.
  const other = process.getuid?.() === 0 ? it.live.skip : it.live
  other("doesn't know a command with a process it may not read", () =>
    withTempDir((tmp) =>
      Effect.promise(async () => {
        const program = path.join(tmp.path, "sleep")
        await copyFile(Bun.which("sleep")!, program)
        await chmod(program, 0o111)
        const child = spawned(`${program} 60 & wait`)
        try {
          for (let tries = 0; tries < 400 && (await ShellRunaway.usage(child.pid)); tries++) await Bun.sleep(25)
          expect(await ShellRunaway.usage(child.pid)).toBeUndefined()
          expect(child.exitCode).toBeNull()
        } finally {
          process.kill(-child.pid, "SIGKILL")
          await child.exited
        }
      }),
    ),
  )
})
