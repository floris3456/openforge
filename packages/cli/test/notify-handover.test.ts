import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { copyFile, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Exit, Scope } from "effect"
import { filename } from "../src/services/service-config"
import { SwitchLock } from "../src/upgrade/switch-lock"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

// An installed player restarts on a new release in place, and none of the notifications its service tells meanwhile is
// missed. The releases are this source, run by a copy of bun in the release's folder, as a player knows its release by
// the folder it runs from.

const cli = path.join(import.meta.dir, "../src/index.ts")

/** A service that tells its players a new occurrence every 25 ms, each with a sound file of its own in `sounds`. */
function service(sounds: string) {
  const players = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const state = { told: 0, none: 0, joined: 0 }
  const encoder = new TextEncoder()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info")
        return Response.json({ version: "0.1.0", pid: process.pid, urls: [], paths: { tmp: "/tmp" } })
      if (url.pathname !== "/api/experimental/attention/follow") return new Response("not found", { status: 404 })
      let player: ReadableStreamDefaultController<Uint8Array> | undefined
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            player = controller
            state.joined++
            players.add(controller)
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "following", version: "0.1.0" })}\n\n`))
          },
          cancel: () => void (player && players.delete(player)),
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const tells = setInterval(() => {
    if (state.joined === 0) return
    const id = state.told++
    if (players.size === 0) state.none++
    writeFileSync(path.join(sounds, String(id)), "sound")
    const occurrence = {
      kind: "done",
      title: "Chat",
      message: `number ${id}`,
      notify: true,
      sound: { name: "done", file: path.join(sounds, String(id)) },
      focused: false,
    }
    for (const player of players)
      player.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "occurrence", occurrence })}\n\n`))
  }, 25)
  return {
    url: `http://127.0.0.1:${server.port}`,
    state,
    players: () => players.size,
    quiet: () => clearInterval(tells),
    stop: () => {
      clearInterval(tells)
      return server.stop(true)
    },
  }
}

/** Holds the lock of a release switch until the returned function is called. */
async function switching(data: string) {
  const scope = Scope.makeUnsafe()
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* EffectFlock.Service).acquire(SwitchLock.key, SwitchLock.directory(data))
    }).pipe(Scope.provide(scope), Effect.provide(LayerNode.compile(EffectFlock.node))),
  )
  return () => Effect.runPromise(Scope.close(scope, Exit.void))
}

const until = async (what: string, ok: () => boolean | Promise<boolean>) => {
  const deadline = performance.now() + 40_000
  while (!(await ok())) {
    if (performance.now() > deadline) throw new Error(`never happened: ${what}`)
    await Bun.sleep(20)
  }
}

test.skipIf(process.platform === "win32")(
  "an installed player restarts on a new release in place and misses nothing told meanwhile",
  async () => {
    await using dir = await tmpdir()
    const data = path.join(dir.path, "data", "openforge")
    const state = path.join(dir.path, "state", "openforge")
    for (const version of ["0.1.0", "0.1.1"]) {
      const folder = path.join(data, "releases", version)
      await mkdir(folder, { recursive: true })
      await copyFile(process.execPath, path.join(folder, "bun"))
      await writeFile(
        path.join(folder, "openforge"),
        `#!/bin/sh\necho ${version} >> '${dir.path}/ran'\nexec '${folder}/bun' '${cli}' "$@"\n`,
        { mode: 0o755 },
      )
    }
    const point = async (version: string) => {
      await rm(path.join(data, "current"), { force: true })
      await symlink(path.join("releases", version), path.join(data, "current"))
    }
    await point("0.1.0")
    const played = path.join(dir.path, "played")
    const sound = path.join(dir.path, "sound")
    await writeFile(sound, `#!/bin/sh\ncat > /dev/null\necho "$1" >> '${played}'\n`, { mode: 0o755 })
    const heard = async () =>
      new Set((await readFile(played, "utf8").catch(() => "")).split("\n").flatMap((line) => line.match(/\d+$/) ?? []))
    const sounds = path.join(dir.path, "sounds")
    await mkdir(sounds)
    const running = service(sounds)
    await mkdir(state, { recursive: true })
    await writeFile(
      path.join(state, filename()),
      JSON.stringify({ version: "0.1.0", url: running.url, pid: process.pid }),
    )
    const log = path.join(dir.path, "log")
    const child = Bun.spawn(
      [path.join(data, "current", "openforge"), "notify", "--sound-command", sound, "--installed"],
      {
        env: isolatedEnv(dir.path, { OPENFORGE_PLAYER_CHECK_MS: "100" }),
        stdin: "ignore",
        stdout: Bun.file(log),
        stderr: Bun.file(log),
      },
    )
    try {
      await until("the player follows", () => running.players() === 1)
      await until("it plays", async () => (await heard()).size > 3)
      // While a switch runs, whose release may still turn out not to start, the player stays.
      const release = await switching(data)
      await point("0.1.1")
      const passed = (await heard()).size
      await until("a second goes by", async () => (await heard()).size > passed + 40)
      expect(running.state.joined).toBe(1)
      await release()
      // The old player, its stand-in and the new one; then the new one alone.
      await until("the new player follows", () => running.state.joined === 3)
      await until("it is alone", () => running.players() === 1)
      running.quiet()
      await until("the last one is played", async () => (await heard()).has(String(running.state.told - 1)))
      expect(running.state.none).toBe(0)
      const all = await heard()
      expect(Array.from({ length: running.state.told }, (_, id) => String(id)).filter((id) => !all.has(id))).toEqual([])
      // In place: the same process, which the service that keeps it running never saw end.
      expect(child.exitCode).toBe(null)
      expect((await readFile(path.join(dir.path, "ran"), "utf8")).trim().split("\n")).toEqual(["0.1.0", "0.1.1"])
      expect(await readFile(log, "utf8")).toContain("openforge 0.1.1 is installed; restarting")
      const standsIn = () =>
        Bun.spawnSync(["ps", "-A", "-o", "args="])
          .stdout.toString()
          .split("\n")
          .some((line) => line.includes(dir.path) && line.includes("--stand-in"))
      await until("the stand-in has ended", () => !standsIn())
      child.kill("SIGINT")
      await child.exited
      expect(stopLeftovers(dir.path)).toEqual([])
    } finally {
      child.kill("SIGKILL")
      stopLeftovers(dir.path)
      await running.stop()
    }
  },
  60_000,
)
