import { NodeServices } from "@effect/platform-node"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { testEffect } from "../../../core/test/lib/effect"
import { ReleaseLayout } from "../../src/upgrade/layout"
import { ReleaseMachineBuilds } from "../../src/upgrade/machine-builds"
import { layer, paths, publish, releaseServer, root } from "./fixture/fixture"

// Workspace task 3qzcrk2j99w5: a machine of another system gets this release's program built for it, from the same
// published release and with the same checks as an upgrade.

const it = testEffect(NodeServices.layer)
const mac = { os: "darwin", arch: "arm64" }

const setup = Effect.fnUntraced(function* (assets?: Parameters<typeof publish>[2]) {
  const directory = yield* root
  const releases: Record<string, Record<string, string | Uint8Array>> = {
    "0.0.2": yield* Effect.promise(() => publish(directory, "0.0.2", assets)),
  }
  const server = yield* releaseServer(releases)
  const layout = ReleaseLayout.at(paths(directory).data)
  const make = (version = "0.0.2") =>
    ReleaseMachineBuilds.make({ layout, base: server.url, version }).pipe(Effect.provide(layer(directory)))
  const archives = () => server.requests.filter((request) => request.endsWith(".tar.gz"))
  return { directory, releases, server, layout, make, archives }
})

describe("machine builds", () => {
  it.live("fetches the program for a machine's system once per release and keeps it with that release", () =>
    Effect.gen(function* () {
      const test = yield* setup()
      const builds = yield* test.make()
      // Two machines of one system at once share the download.
      const [file, same] = yield* Effect.all([builds.get(mac), builds.get(mac)], { concurrency: 2 })
      expect(file).toBe(path.join(test.layout.releases, "0.0.2", "machines", "darwin-arm64", "openforge"))
      expect(same).toBe(file)
      expect(test.archives()).toEqual(["/releases/download/v0.0.2/openforge-darwin-arm64.tar.gz"])
      // The next service of this release has it, with nothing to ask the release server for.
      delete test.releases["0.0.2"]
      expect(yield* (yield* test.make()).get(mac)).toBe(file)
      expect(yield* Effect.promise(() => fs.readdir(test.layout.releases))).toEqual(["0.0.2"])
      // It is no release of its own to switch to.
      expect(yield* ReleaseLayout.installed(test.layout)).toEqual([])
    }),
  )

  it.live("fetches a kept program again when it is no longer what was kept", () =>
    Effect.gen(function* () {
      const test = yield* setup()
      const builds = yield* test.make()
      const file = yield* builds.get(mac)
      const whole = yield* Effect.promise(() => fs.readFile(file, "utf8"))
      yield* Effect.promise(() => fs.truncate(file, 10))
      expect(yield* builds.get(mac)).toBe(file)
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(whole)
      expect(test.archives()).toHaveLength(2)
    }),
  )

  it.live("says when no release is built for the system, and when this one was never published", () =>
    Effect.gen(function* () {
      const test = yield* setup()
      expect(yield* (yield* test.make()).get({ os: "darwin", arch: "x64" }).pipe(Effect.flip)).toEqual({
        reason: "no openforge release is built for that system",
        never: true,
      })
      expect(test.server.requests).toEqual([])
      const own = yield* test.make("0.0.3-mine")
      const never = {
        reason: "openforge 0.0.3-mine was never published, so there is no build of it for that system",
        never: true,
      }
      expect(yield* own.get(mac).pipe(Effect.flip)).toEqual(never)
      expect(yield* own.get(mac).pipe(Effect.flip)).toEqual(never)
      expect(test.server.requests).toEqual(["/releases/download/v0.0.3-mine/release.json"])
    }),
  )

  it.effect("uses no broken download, tries again after 1, 5 and 30 minutes, then not before it starts anew", () =>
    Effect.gen(function* () {
      const test = yield* setup({ manifestSha: () => "0".repeat(64), sums: () => "0".repeat(64) })
      const builds = yield* test.make()
      const refusal = builds.get(mac).pipe(Effect.flip)
      const first = yield* refusal
      expect(first.reason).toStartWith(
        "the build of openforge 0.0.2 for that system could not be fetched: the SHA-256 of the downloaded openforge-darwin-arm64.tar.gz is ",
      )
      expect(first).toMatchObject({ never: false, next: 60_000 })
      yield* refusal
      expect(test.archives()).toHaveLength(1)
      yield* TestClock.adjust("1 minute")
      yield* refusal
      yield* TestClock.adjust("5 minutes")
      yield* refusal
      yield* TestClock.adjust("30 minutes")
      const last = yield* refusal
      expect(test.archives()).toHaveLength(4)
      expect(last.next).toBeUndefined()
      yield* TestClock.adjust("1 day")
      yield* refusal
      expect(test.archives()).toHaveLength(4)
      expect(existsSync(ReleaseMachineBuilds.file(test.layout, "0.0.2", "darwin-arm64"))).toBe(false)
      expect(yield* Effect.promise(() => fs.readdir(test.layout.releases))).toEqual([])
      // Started anew it tries at once, and gets the one published whole meanwhile.
      test.releases["0.0.2"] = yield* Effect.promise(() => publish(test.directory, "0.0.2"))
      yield* (yield* test.make()).get(mac)
    }),
  )
})
