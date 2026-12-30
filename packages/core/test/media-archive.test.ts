import { createHash } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { afterEach, describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigGlobal } from "@opencode/core/config/global"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { MediaArchive } from "@opencode/core/media/archive"
import { MediaFiles } from "@opencode/core/media/files"
import { MediaKeeper } from "@opencode/core/media/keeper"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionBlob } from "@opencode/core/session/blob"
import { LegacyBlobTable, type SessionMessageTable } from "@opencode/core/session/sql"
import { Document, type Entry, Event, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { waitUntil } from "./lib/eventually"

// Pictures in a second folder, on a disk that may be slow or away (the workspace's task wbcbrahf1bpg).

const it = testEffect(Layer.empty)
const usual = { limits: { ...MediaArchive.limits }, program: { ...MediaArchive.program } }
const used: string[] = []
afterEach(() => {
  Object.assign(MediaArchive.limits, usual.limits)
  Object.assign(MediaArchive.program, usual.program)
  for (const media of used.splice(0)) MediaArchive.use(media, undefined)
})

const hashOf = (name: string) => createHash("sha256").update(name).digest("hex")
const write = async (folder: string, name: string, content = name) => {
  const file = MediaFiles.file(folder, hashOf(name))
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

/** A media folder, and its archive with these pictures. */
const folders = Effect.fnUntraced(function* (names: readonly string[]) {
  const dir = (yield* tmpdirScoped("opencode-media-archive-")).path
  const [media, archive] = [path.join(dir, "media"), path.join(dir, "far/media")]
  yield* Effect.promise(async () => {
    await Promise.all([media, archive].map((folder) => mkdir(folder, { recursive: true })))
    for (const name of names) await write(archive, name)
  })
  MediaArchive.use(media, { folder: archive })
  used.push(media)
  return { media, archive }
})

/** Its readers have a disk that stands still while `gate` is there, and say in `began` which reads began. */
const standing = Effect.fnUntraced(function* () {
  const dir = (yield* tmpdirScoped("opencode-media-gate-")).path
  const [gate, began] = [path.join(dir, "gate"), path.join(dir, "began")]
  yield* Effect.promise(() => Promise.all([gate, began].map((file) => writeFile(file, ""))))
  MediaArchive.program.text = `
{
  const fs = require("node:fs")
  const { readFileSync } = fs
  fs.readFileSync = (file) => {
    fs.appendFileSync(${JSON.stringify(began)}, "x")
    while (fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    return readFileSync(file)
  }
}
${usual.program.text}`
  return { began: () => statSync(began).size, go: Effect.promise(() => rm(gate)) }
})

/** The keeper of a database in `dir`, going by what `service` says the global config holds and couldn't read. */
const keeper = (dir: string, service: { entries: Entry[]; refused: Config.Refused[] }) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, MediaKeeper.node]), [
    ConfigGlobal.node.replace(
      Layer.effect(
        ConfigGlobal.Service,
        Effect.map(Config.Service, (config) => ({
          ...config,
          entries: () => Effect.sync(() => service.entries),
          refused: () => Effect.sync(() => service.refused),
        })),
      ).pipe(Layer.provide(Config.testLayer())),
    ),
    Database.node.replace(Database.configured({ path: path.join(dir, "opencode.db") })),
  ])

const setting = (folder: string): Entry[] => [
  new Document({ type: "document", info: new Info({ media: { archive_folder: AbsolutePath.make(folder) } }) }),
]

const read = (folder: string, name: string) =>
  Effect.promise(() => MediaFiles.read(folder, hashOf(name))).pipe(
    Effect.map((found) => (found instanceof Uint8Array ? Buffer.from(found).toString() : found)),
  )

describe("MediaArchive", () => {
  it.live("a picture that lies in the second folder alone is read from there, and is back beside the database", () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 20 }, (_, index) => `picture ${index}`)
      const { media, archive } = yield* folders(names)
      expect(yield* Effect.forEach(names, (name) => read(media, name), { concurrency: 8 })).toEqual(names)
      yield* waitUntil(Effect.sync(() => names.every((name) => existsSync(MediaFiles.file(media, hashOf(name))))))
      expect(yield* Effect.promise(() => readFile(MediaFiles.file(media, hashOf("picture 7")), "utf8"))).toBe(
        "picture 7",
      )
      // Neither one that is nowhere nor one whose bytes aren't its own any more is given.
      yield* Effect.promise(() => write(archive, "spoiled", "something else"))
      expect([yield* read(media, "nowhere"), yield* read(media, "spoiled")]).toEqual([undefined, undefined])
      MediaArchive.use(media, undefined)
      yield* Effect.promise(() => write(archive, "later"))
      expect(yield* read(media, "later")).toBeUndefined()
    }),
  )

  it.live("a disk that stands still holds up no other file, nobody for long, and nothing is lost", () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 40 }, (_, index) => `held ${index}`)
      const { media } = yield* folders(names)
      yield* Effect.promise(() => write(media, "here"))
      const disk = yield* standing()
      Object.assign(MediaArchive.limits, { read: 1_500, rest: 400 })
      const began = Date.now()
      const all = Effect.forEach(names, (name) => read(media, name), { concurrency: "unbounded" })
      const waiting = yield* Effect.forkScoped(all, { startImmediately: true })
      yield* waitUntil(Effect.sync(() => disk.began() === 4))
      // The four that wait there hold no thread of ours: far more reads than it has go on.
      const others = Effect.forEach(Array.from({ length: 100 }), () => read(media, "here"), { concurrency: 50 })
      expect(new Set(yield* others)).toEqual(new Set(["here"]))
      expect(Date.now() - began).toBeLessThan(1_400)
      expect(new Set(yield* Fiber.join(waiting))).toEqual(new Set([MediaArchive.AWAY]))
      // From then on nobody waits for it, also once it is asked again and still stands.
      const again = Date.now()
      expect(yield* read(media, "held 1")).toBe(MediaArchive.AWAY)
      yield* Effect.sleep(450)
      expect(yield* read(media, "held 1")).toBe(MediaArchive.AWAY)
      expect(Date.now() - again).toBeLessThan(1_000)
      expect(disk.began()).toBe(4)
      yield* disk.go
      yield* waitUntil(read(media, "held 30").pipe(Effect.map((found) => found === "held 30")))
      expect(new Set(yield* all)).toEqual(new Set(names))
    }),
  )

  it.live("a picture that can't be read there is out of reach by itself, and every other one is read", () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 20 }, (_, index) => `beside ${index}`)
      const { media, archive } = yield* folders(names)
      yield* Effect.promise(() => mkdir(MediaFiles.file(archive, hashOf("broken")), { recursive: true }))
      expect(yield* read(media, "broken")).toBe(MediaArchive.AWAY)
      expect(yield* Effect.forEach(names, (name) => read(media, name), { concurrency: 8 })).toEqual(names)
    }),
  )

  it.live("without its folder the disk is away, not empty; it is read again once that is back", () =>
    Effect.gen(function* () {
      const { media, archive } = yield* folders(["one"])
      Object.assign(MediaArchive.limits, { rest: 100 })
      yield* Effect.promise(() => rename(archive, `${archive}-off`))
      expect(yield* read(media, "one")).toBe(MediaArchive.AWAY)
      yield* Effect.promise(() => rename(`${archive}-off`, archive))
      yield* waitUntil(read(media, "one").pipe(Effect.map((found) => found === "one")))
    }),
  )

  it.live(
    "the global config sets the folder of a running service; a chat's picture out of reach says so and comes back",
    () =>
      Effect.gen(function* () {
        const dir = (yield* tmpdirScoped("opencode-media-archive-")).path
        const [media, archive] = [path.join(dir, "media"), path.join(dir, "far")]
        used.push(media)
        Object.assign(MediaArchive.limits, { rest: 50 })
        const service = { entries: [] as Entry[], refused: [] }
        yield* Effect.gen(function* () {
          const db = (yield* Database.Service).db
          const bus = yield* Bus.Service
          const hash = hashOf("shot")
          yield* db
            .insert(LegacyBlobTable)
            .values({ hash, mime: "image/png", bytes: 4, data: Buffer.alloc(0), time_created: 1 })
            .run()
            .pipe(Effect.orDie)
          const row = {
            data: {
              files: [{ uri: `media:${hash}`, mime: "image/png", name: "shot.png", source: { type: "inline" } }],
            },
          } as unknown as typeof SessionMessageTable.$inferSelect
          const shown = SessionBlob.hydrate(db, [row]).pipe(
            Effect.map(([one]) => {
              const [file] = (one!.data as unknown as { files: { data: string }[] }).files
              return Buffer.from(file!.data, "base64").toString()
            }),
          )
          expect(yield* shown).toBe("[media unavailable: shot.png (image/png)]")
          service.entries = setting(archive)
          yield* bus.publish(Event.Updated, {})
          yield* waitUntil(
            shown.pipe(
              Effect.map(
                (text) => text === "[media out of reach for now, as its disk doesn't answer: shot.png (image/png)]",
              ),
            ),
          )
          yield* Effect.promise(() => write(archive, "shot"))
          yield* waitUntil(shown.pipe(Effect.map((text) => text === "shot")))
        }).pipe(Effect.provide(keeper(dir, service)))
      }),
  )

  for (const refused of [["$"], ["media"], ["media", "archive_folder"]])
    it.live(`while the config's ${refused.join(".")} can't be read the folder stays as it was`, () =>
      Effect.gen(function* () {
        const dir = (yield* tmpdirScoped("opencode-media-archive-")).path
        const [media, archive] = [path.join(dir, "media"), path.join(dir, "far")]
        used.push(media)
        for (const name of ["one", "two", "three"]) yield* Effect.promise(() => write(archive, name))
        const wrong = [{ source: "/config/opencode.jsonc", path: refused }]
        const service = { entries: [] as Entry[], refused: wrong as Config.Refused[] }
        yield* Effect.gen(function* () {
          const bus = yield* Bus.Service
          const set = (entries: Entry[], refused: Config.Refused[]) => {
            Object.assign(service, { entries, refused })
            return bus.publish(Event.Updated, {}).pipe(Effect.andThen(Effect.sleep("50 millis")))
          }
          // At a start nobody knows it yet: what isn't here may lie there.
          expect(yield* read(media, "one")).toBe(MediaArchive.AWAY)
          yield* set(setting(archive), [])
          expect(yield* read(media, "one")).toBe("one")
          yield* set([], wrong)
          expect(yield* read(media, "two")).toBe("two")
          // Another setting's wrong value says nothing about this one: it was taken out.
          yield* set([], [{ source: "/config/opencode.jsonc", path: ["media", "image"] }])
          expect(yield* read(media, "three")).toBeUndefined()
          // Known not to be set, it stays that.
          yield* set([], wrong)
          expect(yield* read(media, "three")).toBeUndefined()
        }).pipe(Effect.provide(keeper(dir, service)))
      }),
    )
})
