import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { MediaArchive } from "@opencode/core/media/archive"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { waitUntil } from "../../core/test/lib/eventually"
import { chat } from "./fixture/turns"

// `media.archive_folder` written into the global config file of a running service, as a person sets it, and a picture's
// file moved there under it.

it.live(
  "a chat's picture moved to the second folder opens from there, is out of reach while its disk is away, and comes back",
  () =>
    Effect.gen(function* () {
      const home = { path: "" }
      const { fetch, turn, settled, post, sessionID } = yield* chat(
        (tmp) => {
          home.path = tmp
          return path.join(tmp, "store.db")
        },
        "fake",
        undefined,
        { watch: true },
      )
      const rest = MediaArchive.limits.rest
      MediaArchive.limits.rest = 50
      yield* Effect.addFinalizer(() => Effect.sync(() => (MediaArchive.limits.rest = rest)))
      const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
      const hash = createHash("sha256").update(bytes).digest("hex")
      yield* turn("hello")
      yield* settled
      yield* post(`/api/session/${sessionID}/prompt`, {
        text: "look",
        sender: "person",
        files: [{ uri: `data:image/svg+xml;base64,${bytes.toString("base64")}`, name: "drawing.svg" }],
      })
      yield* settled

      const here = path.join(home.path, "store-media", hash.slice(0, 2), hash)
      const archive = path.join(home.path, "far")
      const there = path.join(archive, hash.slice(0, 2), hash)
      const get = Effect.promise(() => fetch(`http://opencode.local/api/experimental/media/${hash}`))
      expect((yield* get).status).toBe(200)
      yield* Effect.promise(() => fs.mkdir(path.dirname(there), { recursive: true }))
      yield* Effect.promise(() => fs.rename(here, there))
      expect((yield* get).status).toBe(404)

      const file = path.join(home.path, "opencode.json")
      const before = JSON.parse(yield* Effect.promise(() => fs.readFile(file, "utf8"))) as object
      yield* Effect.promise(() => fs.rename(archive, `${archive}-off`))
      yield* Effect.promise(() => fs.writeFile(file, JSON.stringify({ ...before, media: { archive_folder: archive } })))
      yield* waitUntil(get.pipe(Effect.map(({ status }) => status === 503)))
      expect((yield* get).headers.get("retry-after")).toBe("30")

      yield* Effect.promise(() => fs.rename(`${archive}-off`, archive))
      yield* waitUntil(get.pipe(Effect.map(({ status }) => status === 200)))
      expect(Buffer.from(yield* Effect.promise(async () => (await get.pipe(Effect.runPromise)).arrayBuffer()))).toEqual(
        bytes,
      )
      yield* waitUntil(
        Effect.promise(() =>
          fs.readFile(here).then(
            (back) => back.equals(bytes),
            () => false,
          ),
        ),
      )
    }).pipe(Effect.scoped),
  60_000,
)
