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
})
