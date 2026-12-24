import { NodeServices } from "@effect/platform-node"
import { describe, expect } from "bun:test"
import { Duration, Effect, Fiber } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { testEffect } from "../../../core/test/lib/effect"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { AutoUpdateDriver } from "../../src/upgrade/auto-update"
import { Updater } from "../../src/upgrade/updater"

// Settings › Updates "Automatic updates" is the global config's `update` (spec auto-update): on writes `auto`, off
// writes `notify`, in the file whose value counts, and the updater reads it back from there.

const it = testEffect(NodeServices.layer)

const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))

describe("the setting", () => {
  it.live("on and off write auto and notify into a new opencode.jsonc", () =>
    Effect.gen(function* () {
      const config = (yield* tmpdirScoped("openforge-auto-update-")).path
      yield* AutoUpdateDriver.write(config, "auto")
      const file = path.join(config, "opencode.jsonc")
      expect(Updater.decodePolicy(yield* read(file))).toBe("auto")
      yield* AutoUpdateDriver.write(config, "notify")
      expect(Updater.decodePolicy(yield* read(file))).toBe("notify")
    }),
  )

  it.live("writes into the last of the config files, keeping what else it says, over the older autoupdate", () =>
    Effect.gen(function* () {
      const config = (yield* tmpdirScoped("openforge-auto-update-")).path
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(config, "config.json"), '{ "update": "auto" }\n')
        await fs.writeFile(
          path.join(config, "opencode.json"),
          '{\n  // mine\n  "shell": "zsh",\n  "autoupdate": true\n}\n',
        )
      })
      yield* AutoUpdateDriver.write(config, "notify")
      const text = yield* read(path.join(config, "opencode.json"))
      expect(text).toContain("// mine")
      expect(text).toContain('"shell": "zsh"')
      expect(Updater.decodePolicy(text)).toBe("notify")
      expect(yield* read(path.join(config, "config.json"))).toBe('{ "update": "auto" }\n')
      expect(yield* Effect.promise(() => fs.exists(path.join(config, "opencode.jsonc")))).toBe(false)
    }),
  )

  it.live("refuses a file that is not valid JSON and leaves it as it is", () =>
    Effect.gen(function* () {
      const config = (yield* tmpdirScoped("openforge-auto-update-")).path
      const file = path.join(config, "opencode.json")
      yield* Effect.promise(() => fs.writeFile(file, '{ "shell": '))
      const error = yield* AutoUpdateDriver.write(config, "auto").pipe(Effect.flip)
      expect(error.message).toContain("is not valid JSON")
      expect(yield* read(file)).toBe('{ "shell": ')
    }),
  )
})

describe("where no service runs", () => {
  // A process that looks every 10 ms; `news` is the release that is out.
  const looking = (
    options: {
      readonly policy?: "disable" | "notify" | "auto"
      readonly unavailable?: string
      readonly turn?: boolean
      readonly service?: boolean
      readonly fails?: boolean
    } = {},
  ) =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped("openforge-auto-update-")).path
      const registration = path.join(directory, "service.json")
      const did: string[] = []
      const state = { news: "0.1.1" as string | undefined, looks: 0 }
      if (options.service) {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch: () => Response.json({ version: "0.1.0", pid: process.pid, urls: [], paths: {} }),
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        yield* Effect.promise(() =>
          fs.writeFile(
            registration,
            JSON.stringify({ version: "0.1.0", url: `http://127.0.0.1:${server.port}`, pid: process.pid }),
          ),
        )
      }
      const fiber = yield* AutoUpdateDriver.looks({
        say: (line) => did.push(line),
        updating: (updating) => did.push(updating ? "begins" : "ends"),
        registration,
        turn: () => Effect.succeed(options.turn ?? true),
        driver: {
          policy: Effect.sync(() => {
            state.looks++
            return options.policy ?? "auto"
          }),
          unavailable: Effect.succeed(options.unavailable),
          newer: Effect.sync(() => {
            did.push("asks")
            return state.news
          }),
          switch: (version) =>
            Effect.suspend(() => {
              did.push(`installs ${version}`)
              state.news = undefined
              return options.fails ? Effect.fail(new Error("ended with 1")) : Effect.void
            }),
          failure: Effect.succeed(
            options.fails ? { version: "0.1.1", message: "the download broke", at: 1 } : undefined,
          ),
          interval: Duration.millis(10),
        },
      }).pipe(Effect.forkChild)
      const start = state.looks
      yield* Effect.promise(async () => {
        while (state.looks < start + 4) await Bun.sleep(5)
      })
      yield* Fiber.interrupt(fiber)
      return did
    })

  it.live("installs a release that is out, and goes on looking", () =>
    Effect.gen(function* () {
      const did = yield* looking()
      expect(did.slice(0, 6)).toEqual([
        "asks",
        "openforge 0.1.1 is out; installing it, as no service runs here that would",
        "begins",
        "installs 0.1.1",
        "ends",
        "asks",
      ])
    }),
  )

  it.live("says why an update failed, and goes on looking", () =>
    Effect.gen(function* () {
      const did = yield* looking({ fails: true })
      expect(did.slice(3, 7)).toEqual([
        "installs 0.1.1",
        "The update to openforge 0.1.1 failed: the download broke",
        "ends",
        "asks",
      ])
    }),
  )

  for (const [when, options] of [
    ["the setting is off", { policy: "notify" }],
    ["this openforge can't update itself", { unavailable: "a source checkout" }],
    ["a service runs, which does it itself", { service: true }],
    ["another process took the turn", { turn: false }],
  ] as const)
    it.live(`asks nothing while ${when}`, () =>
      Effect.gen(function* () {
        expect(yield* looking(options)).toEqual([])
      }),
    )
})
