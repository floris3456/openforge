// What a release switch no longer needs, and how the background service removes it.
import { NodeServices } from "@effect/platform-node"
import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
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
  it.live("goes in steps, none while a chat waits for its reply, and leaves nothing", () =>
    Effect.gen(function* () {
      const { layout, provide, copy } = yield* setUp
      yield* ReleaseDatabase.setAside(ReleaseLayout.folder(layout, "0.0.1"), layout.old).pipe(provide)
      expect(yield* Effect.promise(() => fs.exists(copy))).toBe(false)
      let chat = true
      const log: string[] = []
      const removing = yield* ReleaseRemoval.clear(layout, {
        waits: Effect.sync(() => chat),
        log: (message) => Effect.sync(() => void log.push(message)),
      }).pipe(provide, Effect.forkChild({ startImmediately: true }))
      yield* Effect.sleep("1 second")
      const [held] = (yield* sizes(layout.old)).filter((file) => file.name === "opencode.db")
      // The first step was done; the next waits for the chat.
      expect(held?.size).toBeGreaterThan(30 * megabyte)
      expect(held?.size).toBeLessThan(40 * megabyte)
      yield* Effect.sleep("500 millis")
      expect((yield* sizes(layout.old)).filter((file) => file.name === "opencode.db")).toEqual([held!])
      chat = false
      yield* Fiber.join(removing)
      expect(yield* Effect.promise(() => fs.readdir(layout.old))).toEqual([])
      expect(log).toHaveLength(1)
      expect(log[0]).toMatch(/^removed 0\.0\.1 in \d+\.\d s$/)
    }),
  )

  it.live("goes on where it was cut off", () =>
    Effect.gen(function* () {
      const { layout, provide } = yield* setUp
      yield* ReleaseDatabase.setAside(ReleaseLayout.folder(layout, "0.0.1"), layout.old).pipe(provide)
      const removing = yield* ReleaseRemoval.clear(layout, { waits: Effect.succeed(true) }).pipe(
        provide,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Effect.sleep("1 second")
      yield* Fiber.interrupt(removing).pipe(Effect.timeout("2 seconds"))
      const left = (yield* sizes(layout.old)).find((file) => file.name === "opencode.db")
      expect(left?.size).toBeLessThan(40 * megabyte)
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
  let flushed = 0
  const spend = (time: number) => {
    const until = performance.now() + time
    while (performance.now() < until);
  }
  await paced(100 * megabyte, {
    work: (at, length) => {
      expect(at).toBe(done)
      done += length
      took.push(length / (64 * 1024))
      spend(length / (64 * 1024))
    },
    // On a busy disk a flush takes long whatever it writes, which says nothing about the step.
    flush: () => {
      flushed++
      spend(50)
    },
    rest: async (time) => void rested.push(time),
  })
  expect(done).toBe(100 * megabyte)
  expect(flushed).toBe(2)
  // 64 MB in one step would be 1,024 ms.
  expect(Math.max(...took)).toBeLessThanOrEqual(40)
  expect(took.length).toBeLessThan(700)
  expect(rested.length).toBe(took.length - 1)
  for (const [index, time] of rested.entries()) expect(time).toBeGreaterThanOrEqual(took[index]! * 2)
})
