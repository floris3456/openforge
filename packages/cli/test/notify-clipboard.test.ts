import { describe, expect, test } from "bun:test"
import type { Attention } from "@opencode/schema/attention"
import { PlayerClipboard } from "../src/notify/clipboard"
import { Relay } from "../src/notify/relay"

const text = (value: string) => ({
  status: "read" as const,
  representation: { mimeType: "text/plain", bytes: new TextEncoder().encode(value) },
})
type Read = Awaited<ReturnType<ReturnType<NonNullable<Parameters<typeof PlayerClipboard.create>[0]["host"]>>["read"]>>

describe("the player's clipboard", () => {
  const player = (input: { pressed?: () => boolean; result?: () => Promise<Read> }) => {
    const reads = { count: 0 }
    const clipboard = PlayerClipboard.create({
      route: { target: "server" },
      computer: "desk",
      pressed: async () => {
        const here = input.pressed?.() ?? true
        return { here, terminals: here ? 1 : 0 }
      },
      host: () => ({
        read: () => {
          reads.count++
          return input.result?.() ?? Promise.resolve(text("hello"))
        },
      }),
    })
    const ask = (question: "where" | "content") => clipboard.asked({ type: "clipboard", id: "1", ask: question })
    return { ask, reads }
  }

  test("is read only after a key pressed here, once for each", async () => {
    const { ask, reads } = player({})
    expect(await ask("content")).toEqual({ type: "where", here: false, terminals: 0 })
    expect(await ask("where")).toEqual({ type: "where", here: true, terminals: 1 })
    expect(reads.count).toBe(0)
    expect(await ask("content")).toEqual({ type: "content", mime: "text/plain", data: btoa("hello") })
    expect(await ask("content")).toEqual({ type: "where", here: false, terminals: 0 })
    expect(reads.count).toBe(1)
  })

  test("isn't read when the key was pressed elsewhere", async () => {
    const { ask, reads } = player({ pressed: () => false })
    expect(await ask("where")).toEqual({ type: "where", here: false, terminals: 0 })
    expect(await ask("content")).toEqual({ type: "where", here: false, terminals: 0 })
    expect(reads.count).toBe(0)
  })

  test("says why it gave nothing, and never what it holds", async () => {
    for (const [result, why] of [
      [async () => ({ status: "empty" }), "empty"],
      [async () => text(""), "empty"],
      [async () => ({ status: "limit-exceeded" }), "too_large"],
      [async () => ({ status: "timed-out" }), "timed_out"],
      [async () => ({ status: "unsupported" }), "unsupported"],
      [async () => Promise.reject(new Error("could not convert: my secret")), "failed"],
    ] as [() => Promise<Read>, Attention.ClipboardFailure][]) {
      const { ask } = player({ result })
      await ask("where")
      expect(await ask("content")).toEqual({ type: "nothing", why })
    }
  })

  test("the programs that lead to the other machine", () => {
    expect(PlayerClipboard.programs({ target: "server" })).toEqual(["ssh"])
    expect(PlayerClipboard.programs({ via: ["/usr/bin/docker", "exec", "-i", "box"] })).toEqual(["docker"])
    expect(PlayerClipboard.programs(undefined)).toEqual(["openforge", "tmux"])
  })

  test("a container reached over ssh may also be entered by its own program, no other container", () => {
    const leads = PlayerClipboard.container({
      via: "ssh middle docker --context far exec -i -u me box /opt/iso /home/other".split(" "),
    })
    const command = (text: string) => leads?.(text.split(" "))
    expect(command("docker --context far exec -it -u me -w /home/me -e TERM box sh -c tmux")).toBe(true)
    expect(command("/usr/bin/docker exec -it box bash")).toBe(true)
    expect(command("docker exec -it another bash")).toBe(false)
    expect(command("docker exec -it another echo box")).toBe(false)
    expect(command("docker logs -f box")).toBe(false)
    // What ssh leads to is counted by its name already.
    expect(command("ssh elsewhere docker exec -it box bash")).toBe(false)
  })

  test("a route without ssh before a container counts what it did", () => {
    expect(PlayerClipboard.container(undefined)).toBeUndefined()
    expect(PlayerClipboard.container({ target: "server" })).toBeUndefined()
    expect(PlayerClipboard.container({ via: ["ssh", "server", "env", "HOME=/home/me"] })).toBeUndefined()
    expect(PlayerClipboard.container({ via: ["docker", "--context", "far", "exec", "-i", "box"] })).toBeUndefined()
  })

  test("a paste being answered when the setting goes off hands over nothing", async () => {
    const deferred = Promise.withResolvers<Read>()
    const disposed = { count: 0 }
    const clipboard = PlayerClipboard.create({
      route: { target: "server" },
      computer: "desk",
      pressed: async () => ({ here: true, terminals: 1 }),
      host: () => ({
        read: () => deferred.promise,
        dispose: async () => {
          disposed.count++
        },
      }),
    })
    expect(await clipboard.asked({ type: "clipboard", id: "1", ask: "where" })).toEqual({
      type: "where",
      here: true,
      terminals: 1,
    })
    const pending = clipboard.asked({ type: "clipboard", id: "2", ask: "content" })
    await Bun.sleep(10)
    // Switch off while host.read() is still answering.
    clipboard.dispose()
    deferred.resolve(text("secret"))
    expect(await pending).toEqual({ type: "where", here: false, terminals: 0 })
    expect(disposed.count).toBeGreaterThanOrEqual(1)
  })
})

describe("a relay between its service and its player's clipboard", () => {
  test("hears from the player's first line whether it reads one, and passes question and answer on", async () => {
    const written: unknown[] = []
    const stdin = new TransformStream<Uint8Array, Uint8Array>()
    const writer = stdin.writable.getWriter()
    const relay = Relay.clipboard((line) => written.push(line))
    void Relay.playerGone(stdin.readable, 60_000, relay.said)
    const send = (line: string) => writer.write(new TextEncoder().encode(line))
    void send(Relay.playerAlive("desk"))
    const player = await relay.player()
    expect(player?.computer).toBe("desk")
    const ask = { type: "clipboard", id: "7", ask: "content" } as const
    const answer = player!.asked(ask)
    expect(written).toEqual([ask])
    const data = Buffer.alloc(2 * 1024 * 1024, "b").toString("base64")
    const line = Relay.encode({
      type: "clipboard_reply",
      id: "7",
      reply: { type: "content", mime: "image/png", data },
    })
    // In pieces, as a pipe brings a long line.
    for (let at = 0; at < line.length; at += 65_536) void send(line.slice(at, at + 65_536))
    expect(await answer).toEqual({ type: "content", mime: "image/png", data })
  })

  test("a player from before says nothing of it, or nothing at all", async () => {
    const older = Relay.clipboard(() => {})
    older.said({ type: "alive" })
    expect(await older.player()).toBeUndefined()
    expect(await Relay.clipboard(() => {}).player()).toBeUndefined()
  })

  test("a relay whose player turns clipboard off while a paste waits answers nothing and reports the change", async () => {
    const relay = Relay.clipboard(() => {})
    const seen: (string | undefined)[] = []
    relay.said({ type: "alive", clipboard: "desk" })
    const initial = await relay.player()
    expect(initial?.computer).toBe("desk")
    const control = relay.control()
    control.onChange((next) => seen.push(next?.computer))
    const pending = initial!.asked({ type: "clipboard", id: "9", ask: "content" })
    relay.said({ type: "alive" })
    expect(await pending).toEqual({ type: "where", here: false, terminals: 0 })
    expect(control.get()).toBeUndefined()
    relay.said({ type: "alive", clipboard: "desk" })
    expect(control.get()?.computer).toBe("desk")
    expect(seen).toEqual([undefined, "desk"])
  })
})
