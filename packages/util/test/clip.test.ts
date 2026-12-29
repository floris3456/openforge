import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { Clip } from "../src/clip.js"
import { CrossSpawnSpawner } from "../src/cross-spawn-spawner.js"
import { LayerNode } from "../src/effect/layer-node.js"
import { FileStore } from "../src/file-store.js"
import { clipRoutes, ON, sha, standInFfmpeg } from "./fixture/clips.js"

// A video or a sound file on its way into a review: its parts made, laid in a store that checks each checksum, and
// registered last; on this computer and on one whose files are reached from here.

let root = ""
let routes: ReturnType<typeof clipRoutes>
let server: ReturnType<typeof Bun.serve>
let rows: Map<string, Uint8Array>
const before = process.env.PATH

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openforge-clip-test-"))
  await standInFfmpeg(path.join(root, "bin"))
  await Bun.write(path.join(root, "video.bin"), `VIDEO\n${"moving ".repeat(300_000)}`)
  await Bun.write(path.join(root, "silent.mp4"), "SILENT\n")
  await Bun.write(path.join(root, "sound.mp3"), "SOUND\n")
  await Bun.write(path.join(root, "other.mp4"), "nothing\n")
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => (await routes.answer(request)) ?? new Response(null, { status: 404 }),
  })
})
beforeEach(() => {
  process.env.PATH = `${path.join(root, "bin")}:${before}`
  routes = clipRoutes(() => server.url.origin)
  rows = new Map()
})
afterAll(async () => {
  process.env.PATH = before
  await server.stop(true)
  await fs.rm(root, { recursive: true, force: true })
})

/** The server as the hand-in reaches it, straight. */
const cpp = (): Clip.Server => ({
  asked: Effect.sync(() => routes.state.asked as Clip.Asked | undefined),
  known: (sha256) => Effect.sync(() => routes.state.clips.has(sha256)),
  row: (bytes, sha256) => Effect.sync(() => void rows.set(sha256, bytes)),
  store: (name, body) =>
    Effect.promise(async () => {
      const response = await routes.store(name, body)
      const wait = Number(response.headers.get("retry-after"))
      return { status: response.status, ...(wait ? { retryAfter: wait } : {}), body: await response.json() }
    }),
  register: (sha256, clip) => Effect.sync(() => void routes.register(sha256, { ...clip })),
})

const handing = (name: string, said: string[] = [], away = false) =>
  Effect.gen(function* () {
    const here = Clip.local(yield* ChildProcessSpawner.ChildProcessSpawner)
    const work = path.join(root, "away")
    const computer = away ? { ...here, local: false, temporary: Effect.succeed(work) } : here
    return yield* Clip.handIn(computer, cpp(), { path: path.join(root, name), written: name }, (doing) =>
      Effect.sync(() => void said.push(doing)),
    )
  }).pipe(Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)))
const handIn = (...input: Parameters<typeof handing>) => Effect.runPromise(handing(...input))
const refusal = (...input: Parameters<typeof handing>) => Effect.runPromise(Effect.flip(handing(...input)))
const left = async () => (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("openforge-clip-") && !name.startsWith("openforge-clip-test-"))

describe("Clip.handIn", () => {
  test.each([false, true])("lays a video and its parts in the store, then registers it (elsewhere: %p)", async (away) => {
    const said: string[] = []
    const original = await fs.readFile(path.join(root, "video.bin"))
    expect(await handIn("video.bin", said, away)).toBe(sha(original))
    const part = (text: string) => sha(text)
    expect(routes.state.clips.get(sha(original))).toEqual({
      mime: "video/mp4",
      bytes: original.byteLength,
      ms: 5240,
      video: { width: 1350, height: 900, fps: [25, 1], frames: 131 },
      sound: true,
      row: part("made row.jpg"),
      small: { sha256: part("made small.mp4"), mime: "video/mp4" },
      stills: [
        { sha256: part("still 1"), frame: 0 },
        { sha256: part("still 2"), frame: 65 },
        { sha256: part("still 3"), frame: 130 },
      ],
      speech: [
        { sha256: part("said 0"), mime: "audio/mp4" },
        { sha256: part("said 1"), mime: "audio/mp4" },
      ],
    })
    expect(Buffer.from(routes.state.stored.get(sha(original))!).equals(original)).toBe(true)
    // The row's picture is a file of the review, not of the store.
    expect([...rows.keys()]).toEqual([part("made row.jpg")])
    expect(routes.state.stored.has(part("made row.jpg"))).toBe(false)
    expect(routes.state.calls).toEqual(["group", "upload", "PUT place", "commit", "register"])
    expect(said).toEqual([
      "reading video.bin",
      "making the small version of video.bin",
      "making the small version of video.bin, 50 %",
      "making the small version of video.bin, 100 %",
      "sending video.bin to the project's file store",
    ])
    expect(await left()).toEqual([])
    if (away) expect(await fs.readdir(path.join(root, "away"))).toEqual([])
  })

  test("a sound has its wave and no stills, a video without sound no speech", async () => {
    const sound = (await handIn("sound.mp3"))!
    expect(routes.state.clips.get(sound)).toMatchObject({ mime: "audio/mpeg", ms: 12_000, sound: true })
    expect(Object.keys(routes.state.clips.get(sound)!)).not.toContain("stills")
    expect(routes.state.clips.get(sound)!.wave).toEqual({ sha256: sha("made wave.png"), mime: "image/png" })
    expect(routes.state.clips.get(sound)!.small).toEqual({ sha256: sha("made small.m4a"), mime: "audio/mp4" })
    const silent = (await handIn("silent.mp4"))!
    expect(routes.state.clips.get(silent)).toMatchObject({ sound: false })
    expect(Object.keys(routes.state.clips.get(silent)!)).not.toContain("speech")
  })

  test("one the server knows is neither made nor sent again", async () => {
    const first = await handIn("video.bin")
    routes.state.calls.length = 0
    expect(await handIn("video.bin")).toBe(first)
    expect(routes.state.calls).toEqual([])
  })

  test("is no clip by its name alone, nor while they are switched off or the server knows none", async () => {
    expect(await handIn("other.mp4")).toBeUndefined()
    routes.state.asked = { on: false, why: "switched off", reason: "switched_off" }
    expect(await handIn("video.bin")).toBeUndefined()
    routes.state.asked = undefined
    expect(await handIn("video.bin")).toBeUndefined()
  })

  test("is refused in the server's words by a project that can't take one, and without ffmpeg by name", async () => {
    routes.state.asked = { on: false, why: "this project has no file store", reason: "no_file_store" }
    expect(await refusal("video.bin")).toMatchObject({
      message: "video.bin: this project has no file store",
      again: false,
    })
    expect(await handIn("other.mp4")).toBeUndefined()
    routes.state.asked = ON
    process.env.PATH = path.join(root, "nowhere")
    expect((await refusal("video.bin")).message).toBe(
      "video.bin is not a picture or a text (.md, .txt). This computer needs ffmpeg to hand in a video or a sound file.",
    )
  })

  test("a store that takes nothing refuses it, and nothing is registered", async () => {
    routes.state.full = true
    expect(await refusal("video.bin")).toMatchObject({
      message: "video.bin could not be laid in the project's file store: the store holds the most it may",
      again: false,
    })
    expect(routes.state.clips.size).toBe(0)
    expect(await left()).toEqual([])
  })

  test.each(["ffmpeg", "sending"])("ended during its %s, it registers nothing and leaves no file here", async (when) => {
    const pid = path.join(root, `pid-${when}`)
    const reached = Promise.withResolvers<void>()
    if (when === "ffmpeg") process.env.STAND_IN_FFMPEG_WAITS = pid
    else routes.state.onPlace = () => reached.resolve()
    const fiber = Effect.runFork(handing("video.bin"))
    if (when === "ffmpeg") while (!(await Bun.file(pid).exists()) || !(await Bun.file(pid).text())) await Bun.sleep(5)
    else await reached.promise
    await Effect.runPromise(Fiber.interrupt(fiber))
    delete process.env.STAND_IN_FFMPEG_WAITS
    expect(routes.state.clips.size).toBe(0)
    expect(await left()).toEqual([])
    if (when === "ffmpeg") {
      expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow()
      expect(await Bun.file(`${pid}.told`).exists()).toBe(false)
    }
  })
})

describe("FileStore.put", () => {
  const file = async (name: string, bytes: Uint8Array): Promise<FileStore.File> => {
    const at = path.join(root, name)
    await Bun.write(at, bytes)
    return { path: at, sha256: sha(bytes), size: bytes.byteLength }
  }
  const put = (files: FileStore.File[]) => Effect.runPromise(FileStore.put(cpp().store, files, "here"))

  test("sends a large pack in parts, each by its own checksum", async () => {
    routes.state.parts = { from: 1000, size: 700 }
    const files = await Promise.all([
      file("one", new Uint8Array(1500).map((_, at) => at % 251)),
      file("two", new Uint8Array(333).fill(9)),
    ])
    await put(files)
    expect(routes.state.calls.filter((call) => call === "PUT place").length).toBeGreaterThan(2)
    expect([...routes.state.stored.keys()].toSorted()).toEqual(files.map((one) => one.sha256).toSorted())
  })

  test("asks again while the store says to wait, and leaves out what it has", async () => {
    routes.state.wait = 2
    const one = await file("three", new Uint8Array(10).fill(1))
    await put([one, one])
    expect(routes.state.calls.filter((call) => call === "commit")).toHaveLength(3)
    routes.state.calls.length = 0
    await put([one])
    expect(routes.state.calls).toEqual(["group"])
  })

  test("a file that changed since its checksum was taken is not sent", async () => {
    const one = await file("four", new Uint8Array(10).fill(1))
    await Bun.write(one.path, new Uint8Array(10).fill(2))
    await expect(put([one])).rejects.toThrow("the file changed while it was handed in")
    expect(routes.state.calls).toEqual(["group"])
  })
})

test("a file's first bytes and its name tell what can't be a clip", () => {
  const bytes = (text: string) => new Uint8Array(Buffer.from(text, "latin1"))
  expect(Clip.possible("a.mp4", bytes("\x00\x00\x00\x20ftypisom"))).toBe(true)
  expect(Clip.possible("a", bytes("RIFF\x24\x00\x00\x00WAVE"))).toBe(true)
  expect(Clip.possible("a.md", bytes("\x00\x00\x00\x20ftypisom"))).toBe(false)
  for (const picture of ["\x89PNG\r\n\x1a\n", "\xff\xd8\xff\xe0", "GIF89a", "RIFF\x24\x00\x00\x00WEBP", " <svg", "\x00\x00\x00\x20ftypavif"])
    expect(Clip.possible("a.mp4", bytes(picture))).toBe(false)
})

// What ffmpeg itself makes of a video and a sound, where the computer has it.
const real = Bun.which("ffmpeg") !== null && Bun.which("ffprobe") !== null
test.skipIf(!real)(
  "ffmpeg makes every part of a turned video with sound and of a sound",
  async () => {
    process.env.PATH = before
    const made = (...args: string[]) => {
      const run = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", ...args])
      expect(run.stderr.toString()).toBe("")
    }
    const video = path.join(root, "real.mp4")
    made(
      ...["-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=2", "-f", "lavfi", "-i", "sine=d=2"],
      ...["-c:v", "libx264", "-c:a", "aac", path.join(root, "flat.mp4")],
    )
    made("-display_rotation", "90", "-i", path.join(root, "flat.mp4"), "-c", "copy", video)
    const turned = routes.state.clips.get((await handIn("real.mp4"))!) as any
    expect(turned.video).toEqual({ width: 360, height: 640, fps: [25, 1], frames: 50 })
    expect(turned.stills.map((still: any) => still.frame)).toEqual([0, 25, 49])
    expect(turned.speech).toHaveLength(1)
    const still = path.join(root, "still.jpg")
    await Bun.write(still, routes.state.stored.get(turned.stills[2].sha256)!)
    const size = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", still])
    expect(size.stdout.toString().trim()).toBe("360,640")
    made("-f", "lavfi", "-i", "sine=d=3", path.join(root, "real.wav"))
    const sound = routes.state.clips.get((await handIn("real.wav"))!) as any
    expect(sound).toMatchObject({ mime: "audio/wav", ms: 3000, sound: true })
    expect(rows.get(sound.row)!.byteLength).toBeGreaterThan(500)
    // A text it would draw is none.
    await Bun.write(path.join(root, "notes.log"), "just words\n".repeat(50))
    expect(await handIn("notes.log")).toBeUndefined()
  },
  30_000,
)
