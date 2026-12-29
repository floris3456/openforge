import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Clip } from "@opencode/util/clip"
import { Effect, Fiber } from "effect"
import { PacerClips } from "../../src/pacer/clips"
import { clipRoutes, sha, standInFfmpeg } from "../../../util/test/fixture/clips"
import { workerMachine } from "../fixture/worker-machine"
import { it } from "../lib/effect"

// A video on another machine, handed in from here: the machine's own worker runs ffmpeg, keeps the temporary folder and
// reads the files, as it does for a chat, so what it doesn't take shows here. ffmpeg itself is stood in for.

const NAME = "walk [left] 100% (1) 'b'.bin"
/** More than the machine gives in one piece. */
const VIDEO = `VIDEO\n${"moving ".repeat(1_500_000)}`
let root = ""
let routes: ReturnType<typeof clipRoutes>
let server: ReturnType<typeof Bun.serve>
const before = process.env.PATH

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openforge-away-test-"))
  await standInFfmpeg(path.join(root, "bin"))
  await Bun.write(path.join(root, "clips here", NAME), VIDEO)
  await Bun.write(path.join(root, "clips here", "voice.mp3"), "SOUND\n")
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => (await routes.answer(request)) ?? new Response(null, { status: 404 }),
  })
})
beforeEach(() => {
  process.env.PATH = `${path.join(root, "bin")}:${before}`
  routes = clipRoutes(() => server.url.origin)
})
afterAll(async () => {
  process.env.PATH = before
  await server.stop(true)
  await fs.rm(root, { recursive: true, force: true })
})

const cpp = (): Clip.Server => ({
  asked: Effect.sync(() => routes.state.asked as Clip.Asked | undefined),
  known: (sha256) => Effect.sync(() => routes.state.clips.has(sha256)),
  row: () => Effect.void,
  store: (name, body) =>
    Effect.promise(async () => {
      const response = await routes.store(name, body)
      return { status: response.status, body: await response.json() }
    }),
  register: (sha256, clip) => Effect.sync(() => void routes.register(sha256, { ...clip })),
})

const handIn = Effect.fnUntraced(function* (name: string, said: string[] = []) {
  const { machine } = yield* workerMachine("box")
  const environment = { ...machine.environment, home: Effect.succeed(path.join(root, "home")) }
  const file = { path: path.join(root, "clips here", name), written: `box:${name}` }
  return yield* Clip.handIn(PacerClips.computer(environment), cpp(), file, (doing) =>
    Effect.sync(() => void said.push(doing)),
  )
})
const left = async () => [
  ...(await fs.readdir(path.join(root, "home/.cache")).catch(() => [])),
  ...(await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("openforge-clip-")),
]

describe("a video or a sound file on another machine", () => {
  it.live("is made ready there and laid in the store whole, whatever its name", () =>
    Effect.gen(function* () {
      const said: string[] = []
      expect(yield* handIn(NAME, said)).toBe(sha(VIDEO))
      expect(Buffer.from(routes.state.stored.get(sha(VIDEO))!).equals(Buffer.from(VIDEO))).toBe(true)
      const clip = routes.state.clips.get(sha(VIDEO))!
      expect(clip).toMatchObject({ bytes: VIDEO.length, ms: 5240, small: { sha256: sha("made small.mp4") } })
      expect(clip.stills).toHaveLength(3)
      expect(clip.speech).toHaveLength(2)
      expect(said).toContain(`making the small version of box:${NAME}, 50 %`)
      expect(yield* handIn("voice.mp3")).toBe(sha("SOUND\n"))
      expect(routes.state.clips.get(sha("SOUND\n"))).toMatchObject({ wave: { sha256: sha("made wave.png") } })
      expect(yield* Effect.promise(left)).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.live("is refused by name when that machine has no ffmpeg", () =>
    Effect.gen(function* () {
      process.env.PATH = path.join(root, "nowhere")
      const refused = yield* handIn(NAME).pipe(Effect.flip)
      expect(refused.message).toContain("The computer it is on needs ffmpeg to hand in a video or a sound file.")
    }).pipe(Effect.scoped),
  )

  it.live("ended in the midst of its ffmpeg, leaves neither that nor a folder there", () =>
    Effect.gen(function* () {
      const pid = path.join(root, "pid")
      process.env.STAND_IN_FFMPEG_WAITS = pid
      yield* Effect.addFinalizer(() => Effect.sync(() => void delete process.env.STAND_IN_FFMPEG_WAITS))
      const fiber = yield* handIn(NAME).pipe(Effect.scoped, Effect.forkScoped)
      const running = Effect.promise(async () => {
        while (!(await Bun.file(pid).exists()) || !(await Bun.file(pid).text())) await Bun.sleep(5)
        return Number(await Bun.file(pid).text())
      })
      const id = yield* Effect.raceFirst(running, Effect.andThen(Fiber.join(fiber), Effect.die("it ended by itself")))
      yield* Fiber.interrupt(fiber)
      expect(() => process.kill(id, 0)).toThrow()
      expect(yield* Effect.promise(() => Bun.file(`${pid}.told`).exists())).toBe(false)
      expect(routes.state.clips.size).toBe(0)
      expect(yield* Effect.promise(left)).toEqual([])
    }).pipe(Effect.scoped),
  )
})
