import { describe, expect, test } from "bun:test"
import { createECDH } from "node:crypto"
import { statSync, writeSync } from "node:fs"
import { chmod, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import type { Attention } from "@opencode/schema/attention"
import { Push } from "@opencode/schema/push"
import { SessionID } from "@opencode/schema/session-id"
import { ServerProcess } from "@opencode/server/process"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { it } from "../../core/test/lib/effect"
import { Desktop } from "../src/notify/desktop"
import { Follow } from "../src/notify/follow"
import { Front } from "../src/notify/front"
import { Once } from "../src/notify/once"
import { Player } from "../src/notify/player"
import { Relay } from "../src/notify/relay"
import { Speaker } from "../src/notify/speaker"
import { ServiceConfig } from "../src/services/service-config"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

// `openforge notify`: the relay's lines, playing the same occurrence once, reconnecting, and never starting a service.

/**
 * A PATH with only sh and sleep, for the stand-ins of the other machine: their openforge is the one a test puts in
 * ~/.local/bin, never one installed on this machine.
 */
async function tools(root: string) {
  const bin = path.join(root, "tools")
  await mkdir(bin, { recursive: true })
  for (const name of ["sh", "sleep"]) await symlink(Bun.which(name)!, path.join(bin, name))
  return bin
}

const occurrence = (input: Partial<Attention.Occurrence> = {}): Attention.Occurrence => ({
  kind: "done",
  sessionID: SessionID.make("ses_0000000000000000000000000a"),
  title: "openforge test",
  message: "Chat A is done",
  notify: true,
  sound: { name: "done" },
  focused: false,
  ...input,
})

describe("relay lines", () => {
  test("each line goes as one JSON line and reads back the same", () => {
    const lines: Relay.Encoded[] = [
      { type: "hello", version: Relay.VERSION },
      { type: "status", text: "No openforge service runs here; waiting for one to start." },
      { type: "debug", text: "detail" },
      { type: "following", url: "http://127.0.0.1:48020", version: "0.0.6" },
      { type: "alive" },
      { type: "occurrence", occurrence: occurrence(), test: true },
      {
        type: "occurrence",
        occurrence: occurrence({ sound: { name: "question", file: "/sounds/q.wav" } }),
        sound: { file: "/sounds/q.wav", data: Buffer.from("RIFF").toString("base64") },
      },
      { type: "occurrence", occurrence: occurrence(), sound: { file: "/sounds/q.wav", error: "ENOENT" } },
    ]
    for (const line of lines) {
      const text = Relay.encode(line)
      expect(text.endsWith("\n")).toBe(true)
      expect(text.slice(0, -1)).not.toContain("\n")
      const decoded: unknown = Relay.decode(text.trimEnd())
      expect(decoded).toEqual(line)
    }
  })

  test("a relay hears its player go: stdin closed, or quiet after it said it is there", async () => {
    const stdin = () => {
      const control = { stream: undefined as unknown as ReadableStreamDefaultController<Uint8Array> }
      const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (control.stream = controller) })
      return {
        stream,
        say: () => control.stream.enqueue(Buffer.from(Relay.PLAYER_ALIVE)),
        close: () => control.stream.close(),
      }
    }
    const within = (promise: Promise<string>, ms: number) =>
      Promise.race([promise, Bun.sleep(ms).then(() => "still there")])

    const closed = stdin()
    const closedGone = Relay.playerGone(closed.stream, 100)
    closed.close()
    expect(await within(closedGone, 1_000)).toBe("closed")

    // A player that said it is there, then nothing, while stdin stays open: as a docker exec whose client ended.
    const quiet = stdin()
    const quietGone = Relay.playerGone(quiet.stream, 100)
    quiet.say()
    await Bun.sleep(60)
    quiet.say()
    expect(await within(quietGone, 60)).toBe("still there")
    expect(await within(quietGone, 1_000)).toBe("quiet")

    // A player from before the heartbeat says nothing: only the close counts.
    const old = stdin()
    expect(await within(Relay.playerGone(old.stream, 100), 400)).toBe("still there")
  })

  test("what is not a relay line reads as none", () => {
    // What a shell startup file on the other machine prints, a line of a newer release, a broken occurrence.
    for (const text of [
      "Last login: Tue Nov  3 10:00:00 on ttys001",
      "{}",
      '{"type":"unknown"}',
      '{"type":"occurrence","occurrence":{"kind":"done"}}',
      '{"type":"hello"',
    ])
      expect(Relay.decode(text)).toBeUndefined()
  })

  test("the relay's command over ssh and through --via", () => {
    const flags = Relay.flags({ desktop: true, test: "question", verbose: false })
    expect(flags).toEqual(["--desktop", "--test=question"])
    const script = Relay.script(flags)
    expect(Relay.command({ target: "me@mac" }, flags)).toEqual([
      "ssh",
      "-T",
      "-o",
      "ConnectTimeout=20",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "--",
      "me@mac",
      `sh -c '${script}'`,
    ])
    // --via runs its arguments as they are, so the script needs no quoting of its own.
    expect(Relay.command({ via: Relay.via("  ocp   run ") }, flags)).toEqual(["ocp", "run", "sh", "-c", script])
    expect(script).not.toContain("'")
  })

  test("a --via command whose program is ssh gets the script as one quoted word, as an ssh target does", () => {
    const flags = Relay.flags({ desktop: false, verbose: true })
    const quoted = `sh -c '${Relay.script(flags)}'`
    expect(Relay.command({ via: Relay.via("ssh cachyos docker exec -i -u bliss ocp") }, flags)).toEqual([
      "ssh",
      "cachyos",
      "docker",
      "exec",
      "-i",
      "-u",
      "bliss",
      "ocp",
      quoted,
    ])
    expect(Relay.command({ via: Relay.via("/usr/bin/ssh -p 2222 box") }, flags)).toEqual([
      "/usr/bin/ssh",
      "-p",
      "2222",
      "box",
      quoted,
    ])
    // Only the program's name counts: a command that merely has ssh in it stays as it is.
    expect(Relay.command({ via: Relay.via("ocp run ssh") }, flags)).toEqual([
      "ocp",
      "run",
      "ssh",
      "sh",
      "-c",
      Relay.script(flags),
    ])
    expect(Relay.command({ via: Relay.via("sshpass box") }, flags).slice(-3)).toEqual(["sh", "-c", Relay.script(flags)])
  })

  test.skipIf(process.platform === "win32")(
    "through ssh, the shell at the other end runs the relay's script whole",
    async () => {
      // ssh joins its command's words into one line and hands it to the login shell there. This stand-in does the
      // same: it drops its host and runs the rest as one line with sh -c; its `docker` runs its arguments as they are.
      await using dir = await tmpdir()
      const bin = await tools(dir.path)
      const local = path.join(dir.path, ".local", "bin")
      await mkdir(local, { recursive: true })
      await writeFile(path.join(local, "openforge"), '#!/bin/sh\necho "found $*"\n')
      await writeFile(path.join(bin, "ssh"), '#!/bin/sh\nshift\nexec sh -c "$*"\n')
      await writeFile(path.join(bin, "docker"), '#!/bin/sh\nshift 3\nexec "$@"\n')
      for (const file of [path.join(local, "openforge"), path.join(bin, "ssh"), path.join(bin, "docker")])
        await chmod(file, 0o755)
      const words = Relay.command(
        { via: Relay.via("ssh cachyos docker exec -i ocp") },
        Relay.flags({ desktop: true, verbose: false }),
      )
      const child = Bun.spawn([path.join(bin, words[0]!), ...words.slice(1)], {
        env: { HOME: dir.path, PATH: bin },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ stdout, stderr, code }).toEqual({ stdout: "found notify --relay --desktop\n", stderr: "", code: 0 })
    },
  )

  test.skipIf(process.platform === "win32")(
    "the script finds openforge in ~/.local/bin, or says it is not there",
    async () => {
      // Windows has no POSIX sh for the script; the relay runs on the machine the service runs on.
      await using dir = await tmpdir()
      const local = path.join(dir.path, ".local", "bin")
      await mkdir(local, { recursive: true })
      await writeFile(path.join(local, "openforge"), '#!/bin/sh\necho "found $*"\n')
      await chmod(path.join(local, "openforge"), 0o755)
      const bin = await tools(dir.path)
      const run = async (home: string) => {
        const child = Bun.spawn(["sh", "-c", Relay.script(["--desktop"])], {
          env: { HOME: home, PATH: bin },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        return { stdout, stderr, code }
      }
      expect(await run(dir.path)).toEqual({ stdout: "found notify --relay --desktop\n", stderr: "", code: 0 })
      const missing = await run(path.join(dir.path, "nobody"))
      expect(missing.stderr.trim()).toBe(Relay.NOT_FOUND)
      expect(missing.code).toBe(127)
      expect(Relay.ended("mac", true, missing.code, missing.stderr.trim())).toBe(
        "openforge is not installed on mac (looked on PATH and in ~/.local/bin)",
      )
      expect(Relay.ended("mac", true, 255, "ssh: connect to host mac port 22: Connection refused")).toBe(
        "ssh mac failed: ssh: connect to host mac port 22: Connection refused",
      )
    },
  )

  test("a custom sound file is sent with the first occurrence that names it, in order", async () => {
    const written: Relay.Encoded[] = []
    const reads: string[] = []
    const slow = Promise.withResolvers<void>()
    const send = Relay.createSender(
      (line) => written.push(line),
      async (file) => {
        reads.push(file)
        if (file === "/missing.wav") throw new Error("ENOENT: no such file")
        if (file === "/big.wav") return new Uint8Array(4 * 1024 * 1024 + 1)
        await slow.promise
        return new TextEncoder().encode("RIFF")
      },
    )
    const custom = occurrence({ sound: { name: "done", file: "/a.wav" } })
    // Two TUIs on the same chat: the second copy comes after the first and does not carry the file again.
    const first = send({ occurrence: custom })
    const second = send({ occurrence: { ...custom, focused: true } })
    const plain = send({ occurrence: occurrence({ message: "other" }) })
    slow.resolve()
    await Promise.all([first, second, plain])
    expect(written).toEqual([
      {
        type: "occurrence",
        occurrence: custom,
        sound: { file: "/a.wav", data: Buffer.from("RIFF").toString("base64") },
      },
      { type: "occurrence", occurrence: { ...custom, focused: true } },
      { type: "occurrence", occurrence: occurrence({ message: "other" }) },
    ])
    expect(reads).toEqual(["/a.wav"])

    // A file that can't be read is tried again the next time; one too large is not sent.
    const missing = occurrence({ sound: { name: "error", file: "/missing.wav" } })
    await send({ occurrence: missing })
    await send({ occurrence: missing })
    await send({ occurrence: occurrence({ sound: { name: "error", file: "/big.wav" } }) })
    expect(written.slice(3).map((line) => (line.type === "occurrence" ? line.sound : undefined))).toEqual([
      { file: "/missing.wav", error: "ENOENT: no such file" },
      { file: "/missing.wav", error: "ENOENT: no such file" },
      { file: "/big.wav", error: "it is larger than 4 MB" },
    ])
  })
})

describe("player", () => {
  const setup = (show = true) => {
    const played: string[] = []
    const shown: string[] = []
    const logged: string[] = []
    const timers: (() => void)[] = []
    const player = Player.create({
      play: async (sound) => {
        played.push(sound.name)
        return sound.name
      },
      show: show
        ? async (title, message) => {
            shown.push(`${title}: ${message}`)
          }
        : undefined,
      log: (line) => logged.push(line),
      debug: () => {},
      wait: (ms, then) => {
        expect(ms).toBe(Player.SAME_MS)
        timers.push(then)
      },
    })
    // The end of each 300 ms window.
    const elapse = async () => {
      timers.splice(0).forEach((then) => then())
      await Bun.sleep(0)
    }
    return { player, played, shown, logged, elapse }
  }

  test("the same occurrence within 300 ms plays once and shows once", async () => {
    const it = setup()
    it.player.receive(occurrence())
    it.player.receive(occurrence())
    await Bun.sleep(0)
    expect(it.played).toEqual(["done"])
    // The desktop notification waits for the end of the window.
    expect(it.shown).toEqual([])
    await it.elapse()
    expect(it.shown).toEqual(["openforge test: Chat A is done"])

    // After the window it is a new occurrence.
    it.player.receive(occurrence())
    await it.elapse()
    expect(it.played).toEqual(["done", "done"])
    expect(it.shown).toHaveLength(2)
  })

  test("a copy from a focused TUI suppresses the desktop notification, not the sound", async () => {
    const it = setup()
    it.player.receive(occurrence())
    it.player.receive(occurrence({ focused: true }))
    await it.elapse()
    expect(it.played).toEqual(["done"])
    expect(it.shown).toEqual([])
  })

  test("other chats and other messages are other occurrences", async () => {
    const it = setup()
    it.player.receive(occurrence())
    it.player.receive(occurrence({ sessionID: SessionID.make("ses_0000000000000000000000000b") }))
    it.player.receive(occurrence({ message: "Chat A failed", kind: "error", sound: { name: "error" } }))
    await it.elapse()
    expect(it.played).toEqual(["done", "done", "error"])
    expect(it.shown).toHaveLength(3)
  })

  test("what the TUI shows no notification or sound for gets none", async () => {
    const it = setup()
    it.player.receive(occurrence({ notify: false, sound: undefined }))
    await it.elapse()
    expect(it.played).toEqual([])
    expect(it.shown).toEqual([])
    // A copy that has the sound plays it.
    it.player.receive(occurrence({ notify: false, sound: undefined }))
    it.player.receive(occurrence({ notify: false }))
    await it.elapse()
    expect(it.played).toEqual(["done"])
    expect(it.shown).toEqual([])
  })

  // Each service here tells of the same thing on CLIProxyPacer (workspace task vm0q8yr6b1y8).
  test("what every service tells sounds and shows once on this computer; anything else each time", async () => {
    await using dir = await tmpdir()
    const told: string[] = []
    const player = (name: string, folder = "told") =>
      Player.create({
        play: async () => (told.push(`${name} plays`), "alert-01"),
        show: async () => void told.push(`${name} shows`),
        log: () => {},
        debug: () => {},
        first: Once.shared(path.join(dir.path, folder)),
        wait: (_ms, then) => then(),
      })
    const players = [player("one"), player("two")]
    for (const each of players) each.receive(occurrence({ kind: "default", key: "pacer/0123" }))
    expect(told).toEqual(["one plays", "one shows"])
    for (const each of players) each.receive(occurrence({ kind: "default", key: "pacer/4567", notify: false }))
    expect(told.slice(2)).toEqual(["one plays"])
    for (const each of players) each.receive(occurrence({ key: "ses_1/evt_1" }))
    expect(told.slice(3)).toEqual(["one plays", "one shows", "two plays", "two shows"])
    player("another computer's", "other").receive(occurrence({ kind: "default", key: "pacer/0123" }))
    expect(told.at(-1)).toBe("another computer's shows")

    const first = Once.shared(path.join(dir.path, "told"), 20)
    expect(first("pacer/89", "sound")).toBe(true)
    expect(first("pacer/89", "sound")).toBe(false)
    await Bun.sleep(30)
    expect(first("pacer/89", "sound")).toBe(true)
  })

  test("without --desktop it only plays; a failing sound is told once", async () => {
    const logged: string[] = []
    const player = Player.create({
      play: () => Promise.reject(new Error("no sound device could be opened")),
      log: (line) => logged.push(line),
      debug: () => {},
      wait: (_ms, then) => then(),
    })
    player.receive(occurrence())
    player.receive(occurrence({ message: "next" }))
    await Bun.sleep(0)
    expect(logged).toEqual(["Sound done did not play: no sound device could be opened"])
  })

  // Found 2026-12-22: a device left open mixes silence 100 times a second and keeps the sound card on for days.
  test("the sound device closes once nothing has played for a while, and opens again with the next sound", async () => {
    const calls: string[] = []
    const state = { started: false, voices: 0 }
    const speaker = Speaker.openTui({
      available: () => true,
      restMs: 20,
      create: () => ({
        on: () => {},
        loadSound: () => calls.push("load"),
        isStarted: () => state.started,
        start: () => (calls.push("start"), (state.started = true)),
        stop: () => (calls.push("stop"), !(state.started = false)),
        getStats: () => ({ voicesActive: state.voices }),
        play: () => (calls.push("play"), (state.voices = 1)),
        dispose: () => void calls.push("dispose"),
      }),
    })
    const play = () => speaker.play("done", () => Promise.resolve(new Uint8Array()), 0.4)
    await play()
    // A sound longer than the wait plays to its end.
    await Bun.sleep(80)
    expect(calls).toEqual(["load", "start", "play"])
    state.voices = 0
    await Bun.sleep(80)
    expect(calls).toEqual(["load", "start", "play", "stop"])
    await play()
    expect(calls.slice(4)).toEqual(["start", "play"])
    speaker.dispose()
    state.voices = 0
    await Bun.sleep(80)
    expect(calls.slice(6)).toEqual(["dispose"])
  })

  test("what the sound device's library prints as it fails to open is in the reason, not on the terminal", async () => {
    const speaker = Speaker.openTui({
      available: () => true,
      create: () => ({
        on: () => {},
        loadSound: () => 1,
        isStarted: () => false,
        start: () => (writeSync(2, "ALSA lib: the device is busy\n"), false),
        stop: () => true,
        getStats: () => null,
        play: () => null,
        dispose: () => {},
      }),
    })
    const played = speaker.play("done", () => Promise.resolve(new Uint8Array()), 0.4)
    await expect(played).rejects.toThrow("no sound device could be opened (none)\nALSA lib: the device is busy")
  })

  // Found 2026-11-08 in the owner's devbox-theorysnap container: opening the audio with no sound server or card printed
  // 35 lines of libasound's errors to the terminal before it failed.
  test("a machine without a sound device says so, and never opens the audio", async () => {
    const speaker = Speaker.openTui({ available: () => false })
    const reads: string[] = []
    const play = Speaker.player({
      speaker,
      volume: 0.4,
      builtin: (name) => {
        reads.push(name)
        return path.join(import.meta.dir, "notify.test.ts")
      },
      custom: () => Promise.reject(new Error("unused")),
    })
    await expect(play({ name: "done" })).rejects.toThrow(
      "this machine has no sound device (no PulseAudio server or ALSA card)",
    )
    // Not even the sound's file was asked for, so nothing was read or decoded either.
    expect(reads).toEqual([])
    speaker.dispose()
  })

  test("a custom file that can't be had plays the built-in sound", async () => {
    const played: string[] = []
    const play = Speaker.player({
      speaker: {
        play: async (key, bytes, volume) => {
          await bytes()
          played.push(`${key} ${volume}`)
        },
        dispose: () => {},
      },
      volume: 0.2,
      builtin: () => path.join(import.meta.dir, "notify.test.ts"),
      custom: () => Promise.reject(new Error("mac did not send it")),
    })
    expect(await play({ name: "question", file: "/sounds/q.wav" })).toBe(
      "bip-bop-03 (built-in; /sounds/q.wav did not play: mac did not send it)",
    )
    expect(played).toEqual(["bip-bop-03 0.2"])
  })

  // openforge (notifications step 2): a TUI names the event's sound by its ID; this install has all 45.
  test("plays the file, else the built-in sound the TUI named by ID, else its kind's", async () => {
    const keys: string[] = []
    const files: string[] = []
    const play = Speaker.player({
      speaker: {
        play: async (key, bytes) => {
          await bytes()
          keys.push(key)
        },
        dispose: () => {},
      },
      volume: 0.4,
      builtin: (id) => {
        files.push(id)
        return path.join(import.meta.dir, "notify.test.ts")
      },
      custom: async () => new Uint8Array([1]),
    })
    expect(await play({ name: "done", id: "alert-07" })).toBe("alert-07")
    expect(await play({ name: "permission" })).toBe("bip-bop-03")
    expect(await play({ name: "reply" })).toBe("bip-bop-01")
    expect(await play({ name: "error", id: "yup-02", file: "/sounds/e.wav" })).toBe("/sounds/e.wav")
    expect(keys).toEqual(["alert-07", "bip-bop-03", "bip-bop-01", "file:/sounds/e.wav"])
    expect(files).toEqual(["alert-07", "bip-bop-03", "bip-bop-01"])
  })

  test("every built-in sound a TUI may name is in this install", async () => {
    const { SOUND_FILES } = await import("@opencode/tui/attention")
    const { Attention } = await import("@opencode/schema/attention")
    for (const id of Attention.sounds) expect(Bun.file(SOUND_FILES[id]).size).toBeGreaterThan(0)
  })

  test("the desktop command takes the text as arguments, never as code", () => {
    expect(Desktop.command("linux", "openforge test", "a <b> & c")).toEqual([
      "notify-send",
      "--app-name=openforge",
      "--",
      "openforge test",
      "a &lt;b&gt; &amp; c",
    ])
    expect(Desktop.command("darwin", 'say "hi"', "x")).toEqual([
      "osascript",
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      'say "hi"',
      "x",
    ])
  })
})

describe("following", () => {
  test("reconnecting waits 1 s, then twice as long each time, up to 30 s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(Follow.reconnectDelay)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ])
  })

  test("with no service it looks once and then only when the registration file changes", async () => {
    await using dir = await tmpdir()
    const registration = path.join(dir.path, "state", "openforge", "service.json")
    const said: string[] = []
    const looked = { count: 0, next: Promise.withResolvers<void>() }
    const stop = new AbortController()
    const done = Follow.local(
      {
        desktop: false,
        discover: async () => {
          looked.count++
          looked.next.resolve()
          return undefined
        },
        registration,
        say: (line) => said.push(line),
        debug: () => {},
        following: () => {},
        occurrence: () => {},
      },
      stop.signal,
    )
    await looked.next.promise
    // Nothing runs, so nothing is asked: a poll would have looked again by now.
    await Bun.sleep(400)
    expect(looked.count).toBe(1)
    looked.next = Promise.withResolvers()
    // Moved in whole, one change: written in place, it is made and then filled, and a slow disk shows both.
    await writeFile(path.join(dir.path, "written"), "{}")
    await rename(path.join(dir.path, "written"), registration)
    await looked.next.promise
    expect(looked.count).toBe(2)
    stop.abort()
    await done
    expect(said).toEqual(["No openforge service runs here; waiting for one to start."])
  })

  test("a service that is still starting is asked again on a timer; one that failed is not", async () => {
    await using dir = await tmpdir()
    const registration = path.join(dir.path, "service.json")
    const endpoint = { url: "http://127.0.0.1:1" }
    const said: string[] = []
    const debug: string[] = []
    const answers: ("waiting" | "failed")[] = ["waiting", "failed"]
    const looked = { count: 0, failed: Promise.withResolvers<void>() }
    const stop = new AbortController()
    const done = Follow.local(
      {
        desktop: false,
        discover: async () => {
          looked.count++
          const state = answers.shift()
          if (state === "failed") looked.failed.resolve()
          return state === undefined ? undefined : { endpoint, state }
        },
        registration,
        say: (line) => said.push(line),
        debug: (line) => debug.push(line),
        following: () => {},
        occurrence: () => {},
      },
      stop.signal,
    )
    await looked.failed.promise
    await Bun.sleep(400)
    expect(looked.count).toBe(2)
    stop.abort()
    await done
    expect(debug).toEqual(["The service at http://127.0.0.1:1 is starting; looking again in 250 ms."])
    expect(said).toEqual([
      "No openforge service runs here; waiting for one to start.",
      "The service at http://127.0.0.1:1 failed to start; waiting for one to start.",
    ])
  })

  test.skipIf(process.platform === "win32")(
    "through --via: lost connections are made again with longer waits, the test asked for once",
    async () => {
      // A stand-in openforge on the other end: a shell banner, the relay's lines, then it ends.
      await using dir = await tmpdir()
      const bin = path.join(dir.path, ".local", "bin")
      await mkdir(bin, { recursive: true })
      const lines = [
        { type: "hello", version: Relay.VERSION },
        { type: "following", url: "http://127.0.0.1:48020", version: "9.9.9" },
        {
          type: "occurrence",
          occurrence: occurrence({ sound: { name: "done", file: "/a.wav" } }),
          sound: { file: "/a.wav", data: Buffer.from("RIFF").toString("base64") },
        },
      ].map((line) => `echo '${JSON.stringify(line)}'`)
      await writeFile(
        path.join(bin, "openforge"),
        ["#!/bin/sh", 'echo "$*" >> "$HOME/args.log"', "echo 'Welcome to the container'", ...lines, "exit 3", ""].join(
          "\n",
        ),
      )
      await chmod(path.join(bin, "openforge"), 0o755)
      const said: string[] = []
      const got: string[] = []
      const files: string[] = []
      const delays: number[] = []
      const stop = new AbortController()
      await Follow.remote(
        {
          route: { via: ["env", `HOME=${dir.path}`, `PATH=${await tools(dir.path)}`] },
          label: "the container",
          desktop: true,
          verbose: false,
          test: "question",
          soundFile: (file, data) => files.push(`${file} ${data instanceof Error ? data.message : data.byteLength}`),
          sleep: async (ms) => {
            delays.push(ms)
            if (delays.length === 3) stop.abort()
          },
          say: (line) => said.push(line),
          debug: () => {},
          following: (url, version) => got.push(`following ${url} ${version}`),
          occurrence: (item, isTest) => got.push(`${item.kind} ${isTest}`),
        },
        stop.signal,
      )
      expect(delays).toEqual([1_000, 2_000, 4_000])
      expect(said).toEqual([
        "Lost the connection to the container: the relay on the container ended (exit 3). Reconnecting in 1 s.",
        "Lost the connection to the container: the relay on the container ended (exit 3). Reconnecting in 2 s.",
        "Lost the connection to the container: the relay on the container ended (exit 3). Reconnecting in 4 s.",
      ])
      expect(got).toEqual(Array(3).fill(["following http://127.0.0.1:48020 9.9.9", "done false"]).flat())
      expect(files).toEqual(Array(3).fill("/a.wav 4"))
      // The test is asked of the first relay that followed its service only.
      expect((await Bun.file(path.join(dir.path, "args.log")).text()).trim().split("\n")).toEqual([
        "notify --relay --desktop --test=question",
        "notify --relay --desktop",
        "notify --relay --desktop",
      ])
    },
  )

  test.skipIf(process.platform === "win32")("through --via: the player tells its relay it is there", async () => {
    await using dir = await tmpdir()
    const bin = path.join(dir.path, ".local", "bin")
    await mkdir(bin, { recursive: true })
    // A stand-in relay that keeps what the player writes on its stdin, then ends.
    await writeFile(
      path.join(bin, "openforge"),
      [
        "#!/bin/sh",
        `echo '${JSON.stringify({ type: "hello", version: Relay.VERSION })}'`,
        'read first; read second; echo "$first" > "$HOME/heard"; echo "$second" >> "$HOME/heard"',
        "exit 3",
        "",
      ].join("\n"),
    )
    await chmod(path.join(bin, "openforge"), 0o755)
    const stop = new AbortController()
    await Follow.remote(
      {
        route: { via: ["env", `HOME=${dir.path}`, `PATH=${await tools(dir.path)}`] },
        label: "the container",
        desktop: false,
        verbose: false,
        aliveMs: 50,
        soundFile: () => {},
        sleep: async () => stop.abort(),
        say: () => {},
        debug: () => {},
        following: () => {},
        occurrence: () => {},
      },
      stop.signal,
    )
    expect((await Bun.file(path.join(dir.path, "heard")).text()).trim().split("\n")).toEqual([
      Relay.PLAYER_ALIVE.trim(),
      Relay.PLAYER_ALIVE.trim(),
    ])
  })

  test.skipIf(process.platform === "win32")(
    "through --via: no openforge there, another release's lines, a relay gone quiet",
    async () => {
      await using dir = await tmpdir()
      const bin = path.join(dir.path, ".local", "bin")
      await mkdir(bin, { recursive: true })
      const tooled = await tools(dir.path)
      const run = async (body: string) => {
        await writeFile(path.join(bin, "openforge"), `#!/bin/sh\n${body}\n`)
        await chmod(path.join(bin, "openforge"), 0o755)
        const said: string[] = []
        const stop = new AbortController()
        await Follow.remote(
          {
            route: {
              via: ["env", `HOME=${body === "" ? path.join(dir.path, "nobody") : dir.path}`, `PATH=${tooled}`],
            },
            label: "mac",
            desktop: false,
            verbose: false,
            idleMs: 200,
            soundFile: () => {},
            sleep: async () => stop.abort(),
            say: (line) => said.push(line),
            debug: () => {},
            following: () => {},
            occurrence: () => {},
          },
          stop.signal,
        )
        return said
      }
      expect(await run("")).toEqual([
        "Could not reach openforge on mac: openforge is not installed on mac (looked on PATH and in ~/.local/bin). Trying again in 1 s.",
      ])
      expect(await run(`echo '{"type":"hello","version":2}'; exec sleep 30`)).toEqual([
        "Lost the connection to mac: openforge there writes relay lines of version 2, this one reads 1; update both. Reconnecting in 1 s.",
      ])
      // A connection that died without closing: no line, not even "alive", for the idle time.
      expect(await run(`echo '{"type":"hello","version":1}'; exec sleep 30`)).toEqual([
        "Lost the connection to mac: no word from the relay for 0.2 s. Reconnecting in 1 s.",
      ])
    },
  )
})

// He types in a window of one service while a reply comes in the other: each service knows only its own clients.
describe("where the person is, between the services of one computer", () => {
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 10_000
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error(`not within 10 s: ${what}`)
      await Bun.sleep(20)
    }
  }

  test("a player's word reaches the others, the latest counts, and one that ended without a word is forgotten", async () => {
    await using dir = await tmpdir()
    const folder = path.join(dir.path, "front")
    const one = Front.shared(folder, "local", { beatMs: 50, goneMs: 400 })
    const two = Front.shared(folder, "via-docker", { beatMs: 50, goneMs: 400 })
    try {
      expect(two.others()).toBeUndefined()
      const now = Date.now()
      one.heard({ at: "pc", time: now })
      await until("the first's word", () => two.others() !== undefined)
      expect(two.others()).toEqual({ at: "pc", time: now })
      // Its own is no other's.
      expect(one.others()).toBeUndefined()
      // The same moment with other kinds is another word.
      one.heard({ at: "phone", time: now, kinds: ["done"] })
      await until("the kinds", () => two.others()?.kinds !== undefined)
      expect(two.others()).toEqual({ at: "phone", time: now, kinds: ["done"] })
      one.heard({ at: "phone", time: now, kinds: ["done", "look"] })
      await until("the new kinds", () => two.others()?.kinds?.length === 2)
      one.heard({ at: "pc", time: now })
      await until("the first's word again", () => two.others()?.at === "pc")

      await writeFile(
        path.join(folder, "ssh-mac.1.json"),
        JSON.stringify({ at: "phone", time: now + 1, said: Date.now() }),
      )
      await until("the later word", () => two.others()?.at === "phone")
      // It is of a player that ended without taking it back: no beat follows.
      await until("its end", () => two.others()?.at === "pc")
      expect(await readdir(folder)).not.toContain("ssh-mac.1.json")

      one.heard(undefined)
      await until("no word", () => two.others() === undefined)
      one.heard({ at: "pc", time: now })
      await until("the word again", () => two.others() !== undefined)
      one.dispose()
      await until("the end of the player", () => two.others() === undefined)
    } finally {
      one.dispose()
      two.dispose()
    }
  })

  test("a word goes over the relay with how long ago it was, and none as none", () => {
    const line = Relay.decode(Relay.front({ at: "pc", time: Date.now() - 1_000 }))
    if (line?.type !== "front") throw new Error("not a word")
    const heard = Front.wordOf(line)!
    expect(Date.now() - heard.time).toBeGreaterThanOrEqual(1_000)
    expect(Front.wordOf(line)).not.toHaveProperty("kinds")
    const app = Relay.decode(Relay.front({ at: "phone", time: Date.now(), kinds: ["done"] }))
    if (app?.type !== "front") throw new Error("not a word")
    expect(Front.wordOf(app)).toMatchObject({ at: "phone", kinds: ["done"] })
    expect(Relay.decode(Relay.front(undefined))).toEqual({ type: "front" })
    expect(Front.wordOf({})).toBeUndefined()
  })

  it.live("a window of one service in use counts in the other one too, until it is left", () =>
    Effect.gen(function* () {
      const service = Effect.map(
        ServerProcess.start<never, never>({
          hostname: "127.0.0.1",
          port: 0,
          password: "secret",
          app: { version: "test-version" },
          config: { content: JSON.stringify({ push: { relays: ["https://relay.example"] } }) },
          database: { path: ":memory:" },
        }),
        (server) => {
          const url = HttpServer.formatAddress(server.address)
          return {
            url,
            api: OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${btoa("opencode:secret")}` } }),
          }
        },
      )
      const one = yield* service
      const two = yield* service
      yield* Effect.promise(async () => {
        await using dir = await tmpdir()
        const stop = new AbortController()
        const following: string[] = []
        const player = (name: string, url: string) => {
          const fronts = Front.shared(path.join(dir.path, "front"), name)
          return Follow.local(
            {
              desktop: false,
              discover: async () => ({
                endpoint: { url, auth: { type: "basic", username: "opencode", password: "secret" } },
                state: "ready",
              }),
              registration: path.join(dir.path, name, "service.json"),
              say: () => {},
              debug: () => {},
              following: () => following.push(name),
              occurrence: () => {},
              fronts,
            },
            stop.signal,
          ).finally(() => fronts.dispose())
        }
        const players = [player("one", one.url), player("two", two.url)]
        const client = async (api: typeof one.api, at: "pc" | "phone") => {
          const feed = api.event.subscribe({ signal: stop.signal })[Symbol.asyncIterator]()
          const connected = (await feed.next()).value
          const stream = connected?.type === "server.connected" ? connected.data.stream : undefined
          if (!stream) throw new Error("no stream ID")
          return (front: boolean, kinds?: string[]) =>
            api.experimental.attention.front({ stream, at, front, ...(kinds && { kinds }) })
        }
        const heard: { readonly sound?: unknown }[] = []
        try {
          await until("both players", () => following.length === 2)
          const listener = two.api.experimental.attention.follow({ desktop: false }, { signal: stop.signal })
          void (async () => {
            for await (const event of listener) if (event.type === "occurrence") heard.push(event.occurrence)
          })().catch(() => {})
          /** Whether a reply in the second service makes a sound at the PC. */
          const sounds = async () => {
            const key = `ses_1/evt_${heard.length}`
            const from = heard.length
            await two.api.experimental.attention.occurrence(occurrence({ key }))
            await until("the reply", () => heard.length > from)
            return heard.at(-1)!.sound !== undefined
          }
          const app = await client(two.api, "phone")
          const window = await client(one.api, "pc")
          await until("the listener", async () => {
            await two.api.experimental.attention.occurrence(occurrence({ key: `ses_1/first_${Date.now()}` }))
            return heard.length > 0
          })
          await app(true)
          expect(await sounds()).toBe(false)
          await window(true)
          await until("the window's word", sounds)
          await window(false)
          await until("the app's again", async () => !(await sounds()))
          // The app in front of the other service, for its kinds alone; the occurrence is a Done.
          await app(false)
          const keys = createECDH("prime256v1")
          keys.generateKeys()
          await two.api.experimental.push.device.register({
            deviceID: Push.DeviceID.make(crypto.randomUUID()),
            callbackURL: "https://relay.example/v2/notify/phone",
            expiresAt: Date.now() + 86_400_000,
            publicKey: keys.getPublicKey("base64"),
            platform: "android",
            name: "Phone",
          })
          const other = await client(one.api, "phone")
          await other(true, ["done"])
          await until("the other's app", async () => !(await sounds()))
          await other(true, ["look"])
          await until("the other's app without this kind", sounds)
        } finally {
          stop.abort()
          await Promise.all(players)
        }
        expect(await readdir(path.join(dir.path, "front"))).toEqual([])
      })
    }),
  )
})

describe("the command", () => {
  const cli = path.join(import.meta.dir, "../src/index.ts")
  const decoder = new TextDecoder()
  const registrations = async (root: string) =>
    (await readdir(path.join(root, "state", "openforge")).catch(() => [])).filter((name) => name.startsWith("service"))
  // Bun's own timeout would abandon a test and leave what its CLI started running, so a test bounds its wait itself.
  const ANSWER_MS = 20_000
  const within = async (what: string, run: () => Promise<void>) => {
    const timer = { id: undefined as ReturnType<typeof setTimeout> | undefined }
    const late = new Promise<never>((_, reject) => {
      timer.id = setTimeout(() => reject(new Error(`no ${what} within ${ANSWER_MS / 1_000} s`)), ANSWER_MS)
    })
    await Promise.race([run(), late]).finally(() => clearTimeout(timer.id))
  }
  const readUntil = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    output: { text: string },
    done: (text: string) => boolean,
  ) => {
    while (!done(output.text)) {
      const chunk = await reader.read()
      if (chunk.done) return
      output.text += decoder.decode(chunk.value, { stream: true })
    }
  }

  test("the relay says it waits for a service, starts none, and ends when its stdin closes", async () => {
    await using dir = await tmpdir()
    const child = Bun.spawn([process.execPath, cli, "notify", "--relay", "--test=error"], {
      env: isolatedEnv(dir.path),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    const output = { text: "" }
    try {
      await within("status line and end", async () => {
        const reader = child.stdout.getReader()
        await readUntil(reader, output, (text) => text.includes('"status"'))
        child.stdin.end()
        await readUntil(reader, output, () => false)
        await child.exited
      })
    } finally {
      child.kill("SIGKILL")
      expect(stopLeftovers(dir.path)).toEqual([])
    }
    expect(await new Response(child.stderr).text()).toBe("")
    expect(child.exitCode).toBe(0)
    expect(
      output.text
        .trim()
        .split("\n")
        .map((line) => Relay.decode(line)),
    ).toEqual([
      { type: "hello", version: Relay.VERSION, at: expect.stringMatching(/^[^:]+:\//) },
      { type: "status", text: "No openforge service runs here; waiting for one to start." },
    ])
    expect(await registrations(dir.path)).toEqual([])
  })

  test("a player that restarts leaves one relay, though the old relay's stdin stays open", async () => {
    await using dir = await tmpdir()
    const relay = () => {
      const child = Bun.spawn([process.execPath, cli, "notify", "--relay"], {
        env: isolatedEnv(dir.path, { OPENFORGE_RELAY_QUIET_MS: "500" }),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
      const say = () => {
        child.stdin.write(Relay.PLAYER_ALIVE)
        void child.stdin.flush()
      }
      say()
      return { child, beats: setInterval(say, 100) }
    }
    const running = (child: Bun.Subprocess) => child.exitCode === null && child.signalCode === null
    const first = relay()
    const second = { started: undefined as ReturnType<typeof relay> | undefined }
    try {
      await within("the first relay's status", async () => {
        await readUntil(first.child.stdout.getReader(), { text: "" }, (text) => text.includes('"status"'))
      })
      // The player restarts: the first relay hears no more from it, but its stdin is never closed.
      clearInterval(first.beats)
      second.started = relay()
      await within("the first relay's end", async () => void (await first.child.exited))
      await Bun.sleep(700)
      expect([running(first.child), running(second.started.child)]).toEqual([false, true])
      expect(first.child.exitCode).toBe(0)
      clearInterval(second.started.beats)
      second.started.child.stdin.end()
      await within("the second relay's end", async () => void (await second.started!.child.exited))
    } finally {
      clearInterval(first.beats)
      if (second.started) clearInterval(second.started.beats)
      first.child.kill("SIGKILL")
      second.started?.child.kill("SIGKILL")
      expect(stopLeftovers(dir.path)).toEqual([])
    }
    expect(await new Response(first.child.stderr).text()).toBe("")
    expect(await registrations(dir.path)).toEqual([])
  })

  test("the player says it waits for a service, starts none, and stops on Ctrl+C", async () => {
    await using dir = await tmpdir()
    const child = Bun.spawn([process.execPath, cli, "notify", "--test", "--volume", "0.2"], {
      env: isolatedEnv(dir.path),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const output = { text: "" }
    try {
      await within("wait and stop", async () => {
        const reader = child.stdout.getReader()
        await readUntil(reader, output, (text) => text.includes("waiting for one to start"))
        child.kill("SIGINT")
        await readUntil(reader, output, () => false)
        await child.exited
      })
    } finally {
      child.kill("SIGKILL")
      expect(stopLeftovers(dir.path)).toEqual([])
    }
    expect(await new Response(child.stderr).text()).toBe("")
    expect(output.text.split("\n").map((line) => line.slice(13))).toEqual([
      "No openforge service runs here; waiting for one to start.",
      "Stopped.",
      "",
    ])
    expect(await registrations(dir.path)).toEqual([])
  })

  const watchesPts = async (pid: number) => {
    const ino = statSync("/dev/pts").ino.toString(16)
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => [])
    for (const fd of fds) {
      const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8").catch(() => "")
      if (new RegExp(`^inotify\\b.*\\bino:${ino}\\b`, "m").test(info)) return true
    }
    return false
  }

  it.live(
    "the helper watches keys and offers its clipboard unless cli.json turns it off, while notifications still arrive",
    () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return
        const server = yield* ServerProcess.start<never, never>({
          hostname: "127.0.0.1",
          port: 0,
          password: "secret",
          app: { version: "test-version" },
          database: { path: ":memory:" },
        })
        const url = HttpServer.formatAddress(server.address)
        const api = OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${btoa("opencode:secret")}` } })

        yield* Effect.promise(async () => {
          for (const setting of [undefined, false, true] as const) {
            await using dir = await tmpdir()
            const stateDir = path.join(dir.path, "state", "openforge")
            await mkdir(stateDir, { recursive: true })
            await writeFile(
              path.join(stateDir, ServiceConfig.filename()),
              JSON.stringify({ url, pid: process.pid, version: "test-version", password: "secret" }),
            )
            if (setting !== undefined) {
              const configDir = path.join(dir.path, "config")
              await mkdir(configDir, { recursive: true })
              await writeFile(
                path.join(configDir, "cli.json"),
                JSON.stringify({ experimental: { "clipboard-elsewhere": setting } }),
              )
            }
            const played = path.join(dir.path, "played.log")
            const sound = path.join(dir.path, "sound.sh")
            await writeFile(sound, `#!/bin/sh\necho played >> "${played}"\n`)
            await chmod(sound, 0o755)

            const child = Bun.spawn([process.execPath, cli, "notify", "--desktop", "--sound-command", sound], {
              env: isolatedEnv(dir.path, { OPENCODE_DISABLE_AUTOUPDATE: "1" }),
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            })
            const output = { text: "" }
            try {
              await within("following line", async () => {
                await readUntil(child.stdout.getReader(), output, (text) => text.includes("Following"))
              })
              const on = setting !== false
              if (process.platform === "linux") expect(await watchesPts(child.pid)).toBe(on)
              const ask = await api.experimental.attention.clipboard({ terminals: 1 })
              if (on) {
                expect(ask.type === "unknown" ? ask.players : 1).toBe(1)
              } else {
                expect(ask).toEqual({ type: "unknown", computers: [], players: 0 })
                // Notifications still arrive as before.
                const report = await api.experimental.attention.occurrence(
                  occurrence({ key: `ses_notify/off_${String(setting)}` }),
                )
                expect(report.sound).toBe(true)
                await within("sound played", async () => {
                  while (!(await Bun.file(played).exists())) await Bun.sleep(25)
                })
                expect((await Bun.file(played).text()).trim()).toBe("played")
              }
              child.kill("SIGINT")
              await within("player exit", async () => void (await child.exited))
            } finally {
              child.kill("SIGKILL")
              expect(stopLeftovers(dir.path)).toEqual([])
            }
          }
        })
      }),
  )

  it.live(
    "the helper toggles key watch and clipboard offer live on cli.json rename (off -> on -> off), with notifications continuing without a gap",
    () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return
        const server = yield* ServerProcess.start<never, never>({
          hostname: "127.0.0.1",
          port: 0,
          password: "secret",
          app: { version: "test-version" },
          database: { path: ":memory:" },
        })
        const url = HttpServer.formatAddress(server.address)
        const api = OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${btoa("opencode:secret")}` } })

        yield* Effect.promise(async () => {
          await using dir = await tmpdir()
          const stateDir = path.join(dir.path, "state", "openforge")
          const configDir = path.join(dir.path, "config")
          const cliFile = path.join(configDir, "cli.json")
          await mkdir(stateDir, { recursive: true })
          await mkdir(configDir, { recursive: true })
          await writeFile(
            path.join(stateDir, ServiceConfig.filename()),
            JSON.stringify({ url, pid: process.pid, version: "test-version", password: "secret" }),
          )
          const replaceConfig = async (on: boolean) => {
            const temp = `${cliFile}.tmp`
            await writeFile(temp, JSON.stringify({ experimental: { "clipboard-elsewhere": on } }))
            await rename(temp, cliFile)
          }
          await replaceConfig(false)
          const played = path.join(dir.path, "played.log")
          const sound = path.join(dir.path, "sound.sh")
          await writeFile(sound, `#!/bin/sh\necho "$1" >> "${played}"\n`)
          await chmod(sound, 0o755)
          const playCount = async () =>
            (await Bun.file(played).exists())
              ? (await Bun.file(played).text()).trim().split("\n").filter(Boolean).length
              : 0

          const child = Bun.spawn([process.execPath, cli, "notify", "--desktop", "--sound-command", sound], {
            env: isolatedEnv(dir.path, { OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_FILEWATCHER: undefined }),
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          })
          const output = { text: "" }
          try {
            await within("following line", async () => {
              await readUntil(child.stdout.getReader(), output, (text) => text.includes("Following"))
            })
            const pid = child.pid
            // 1. Starts off.
            if (process.platform === "linux") expect(await watchesPts(pid)).toBe(false)
            expect(await api.experimental.attention.clipboard({ terminals: 1 })).toEqual({
              type: "unknown",
              computers: [],
              players: 0,
            })

            // 2. Off -> on via atomic rename: begins watching keys and offering clipboard, same process.
            await replaceConfig(true)
            await within("clipboard turned on", async () => {
              for (;;) {
                const pts = process.platform !== "linux" || (await watchesPts(pid))
                const ask = await api.experimental.attention.clipboard({ terminals: 1 })
                if (pts && (ask.type !== "unknown" || ask.players === 1)) return
                await Bun.sleep(50)
              }
            })
            expect(child.exitCode).toBeNull()
            const rep1 = await api.experimental.attention.occurrence(
              occurrence({ key: "ses_live/on", message: "while on" }),
            )
            expect(rep1.sound).toBe(true)
            await within("first sound", async () => {
              while ((await playCount()) < 1) await Bun.sleep(25)
            })

            // 3. On -> off via atomic rename: closes key watch, stops offering clipboard, notifications have no gap.
            await replaceConfig(false)
            const repDuring = await api.experimental.attention.occurrence(
              occurrence({ key: "ses_live/during", message: "during switch off" }),
            )
            expect(repDuring.sound).toBe(true)
            await within("clipboard turned off", async () => {
              for (;;) {
                const pts = process.platform === "linux" ? await watchesPts(pid) : false
                const ask = await api.experimental.attention.clipboard({ terminals: 1 })
                if (!pts && ask.type === "unknown" && ask.players === 0) return
                await Bun.sleep(50)
              }
            })
            expect(child.exitCode).toBeNull()
            const rep2 = await api.experimental.attention.occurrence(
              occurrence({ key: "ses_live/after", message: "after off" }),
            )
            expect(rep2.sound).toBe(true)
            await within("all three sounds", async () => {
              while ((await playCount()) < 3) await Bun.sleep(25)
            })
            expect(await playCount()).toBe(3)

            child.kill("SIGINT")
            await within("player exit", async () => void (await child.exited))
          } finally {
            child.kill("SIGKILL")
            expect(stopLeftovers(dir.path)).toEqual([])
          }
        })
      }),
  )
})
