import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { waitUntil } from "../../core/test/lib/eventually"
import { chat } from "./fixture/turns"

// `media.subagent_picture_days` written into the global config file of a running service, as a person sets it.

it.live(
  "the days of subagents' pictures are set in the global config file and read back from the service, without a restart",
  () =>
    Effect.gen(function* () {
      const home = { path: "" }
      const { fetch } = yield* chat(
        (tmp) => {
          home.path = tmp
          return path.join(tmp, "store.db")
        },
        "fake",
        undefined,
        { watch: true },
      )
      const file = path.join(home.path, "opencode.json")
      const before = JSON.parse(yield* Effect.promise(() => fs.readFile(file, "utf8"))) as object
      const media = Effect.promise(async () => {
        const response = await fetch(
          `http://opencode.local/api/config?${new URLSearchParams({ "location[directory]": home.path })}`,
        )
        const entries = (await response.json()) as Array<{ info?: { media?: { subagent_picture_days?: number } } }>
        return entries.flatMap((entry) => (entry.info?.media ? [entry.info.media] : [])).at(-1)
      })
      const set = (media: object) => Effect.promise(() => fs.writeFile(file, JSON.stringify({ ...before, media })))

      expect(yield* media).toBeUndefined()
      yield* set({ image: { optimize: true }, subagent_picture_days: 7 })
      yield* waitUntil(media.pipe(Effect.map((now) => now !== undefined)))
      expect(yield* media).toMatchObject({ image: { optimize: true }, subagent_picture_days: 7 })
    }).pipe(Effect.scoped),
  60_000,
)
