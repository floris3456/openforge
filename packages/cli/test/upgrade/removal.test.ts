// What a release switch no longer needs, and how the background service removes it.
import { NodeServices } from "@effect/platform-node"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Schedule } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { testEffect } from "../../../core/test/lib/effect"
import { ReleaseDatabase } from "../../src/upgrade/database"
import { paced } from "../../src/upgrade/database-worker"
import { ReleaseLayout } from "../../src/upgrade/layout"
import { ReleaseRemoval } from "../../src/upgrade/removal"
import { fakeBinary, layer, paths, root } from "./fixture/fixture"

const it = testEffect(NodeServices.layer)
const megabyte = 1024 * 1024

const setUp = Effect.gen(function* () {
  const directory = yield* root
  const layout = ReleaseLayout.at(paths(directory).data)
  const provide = Effect.provide(layer(directory))
  yield* Effect.promise(() => fakeBinary(ReleaseLayout.binary(layout, "0.0.1"), "0.0.1"))
  const copy = path.join(ReleaseLayout.folder(layout, "0.0.1"), "opencode.db")
  yield* Effect.promise(() => fs.writeFile(copy, new Uint8Array(40 * megabyte).fill(1)))
  return { layout, provide, copy }
})

// The files below `directory` with their sizes.
const sizes = (directory: string) =>
  Effect.promise(async () => {
    const names = await fs.readdir(directory, { recursive: true }).catch(() => [])
    const found = await Promise.all(
      names.map(async (name) => ({ name, info: await fs.stat(path.join(directory, name)) })),
    )
    return found
      .filter((file) => file.info.isFile())
      .map((file) => ({ name: path.basename(file.name), size: file.info.size }))
  })

describe("removing what a switch set aside", () => {
  it.live("leaves nothing, and says what went and how long it took", () =>
    Effect.gen(function* () {
      const { layout, provide, copy } = yield* setUp
      yield* ReleaseDatabase.setAside(ReleaseLayout.folder(layout, "0.0.1"), layout.old).pipe(provide)
      expect(yield* Effect.promise(() => fs.exists(copy))).toBe(false)
      const log: string[] = []
      yield* ReleaseRemoval.clear(layout, { log: (message) => Effect.sync(() => void log.push(message)) }).pipe(provide)
      expect(yield* Effect.promise(() => fs.readdir(layout.old))).toEqual([])
      expect(log).toHaveLength(1)
      expect(log[0]).toMatch(/^removed 0\.0\.1 in \d+\.\d s$/)
    }),
  )

  it.live("goes on where it was cut off", () =>
    Effect.gen(function* () {
      const { layout, provide, copy } = yield* setUp
      const whole = 8192 * megabyte
      yield* Effect.promise(() => fs.truncate(copy, whole))
      yield* ReleaseDatabase.setAside(ReleaseLayout.folder(layout, "0.0.1"), layout.old).pipe(provide)
      const left = Effect.map(
        sizes(layout.old),
        (files) => files.find((file) => file.name === "opencode.db")?.size ?? 0,
      )
      const removing = yield* ReleaseRemoval.clear(layout).pipe(provide, Effect.forkChild({ startImmediately: true }))
      yield* left.pipe(Effect.repeat({ until: (size) => size < whole, schedule: Schedule.spaced("5 millis") }))
      yield* Fiber.interrupt(removing).pipe(Effect.timeout("2 seconds"))
      const rest = yield* left
      expect(rest).toBeGreaterThan(0)
      expect(rest).toBeLessThan(whole)
      yield* Effect.sleep("300 millis")
      expect(yield* left).toBe(rest)
      yield* ReleaseRemoval.clear(layout).pipe(provide)
      expect(yield* Effect.promise(() => fs.readdir(layout.old))).toEqual([])
    }),
  )

  it.live("never empties a file that is still in use under another name", () =>
    Effect.gen(function* () {
      const { layout, provide, copy } = yield* setUp
      const live = path.join(layout.data, "opencode.db")
      yield* Effect.promise(() => fs.link(copy, live))
      yield* ReleaseDatabase.setAside(copy, layout.old).pipe(provide)
      yield* ReleaseRemoval.clear(layout).pipe(provide)
      expect(yield* Effect.promise(() => fs.readdir(layout.old))).toEqual([])
      expect((yield* Effect.promise(() => fs.stat(live))).size).toBe(40 * megabyte)
    }),
  )
})

// Work that takes as long as the pieces it meets, on a disk whose files lie in many: what is spent is time, not bytes.
test("a step is as short on a file in many pieces, and is followed by a longer rest", async () => {
  const took: number[] = []
  const rested: number[] = []
  let done = 0
  const flushed: number[] = []
  const spend = (time: number) => {
    const until = performance.now() + time
    while (performance.now() < until);
  }
  await paced(100 * megabyte, "removal", {
    work: (at, length) => {
      expect(at).toBe(done)
      done += length
      took.push(length / (64 * 1024))
      spend(length / (64 * 1024))
    },
    // On a busy disk a flush takes long whatever it writes, which says nothing about the step.
    flush: () => {
      flushed.push(took.length)
      spend(50)
    },
    rest: async (time) => void rested.push(time),
  })
  expect(done).toBe(100 * megabyte)
  // The first ones read what the disk has not in memory yet: little at once, then up to 16 steps.
  expect(took[0]).toBe(1)
  expect(flushed.slice(0, 6)).toEqual([1, 3, 7, 15, 31, 47])
  expect(flushed.at(-1)).toBe(took.length)
  // 64 MB in one step would be 1,024 ms.
  expect(Math.max(...took)).toBeLessThanOrEqual(40)
  expect(took.length).toBeLessThan(700)
  expect(rested.length).toBe(took.length - 1)
  for (const [index, time] of rested.entries()) expect(time).toBeGreaterThanOrEqual(took[index]! * 2)
})
