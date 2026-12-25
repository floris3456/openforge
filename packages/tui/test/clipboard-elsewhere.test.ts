import { describe, expect, test } from "bun:test"
import { ClientError } from "@opencode/client/promise"
import type { Attention } from "@opencode/schema/attention"
import { createElsewhere, setupCommand, whyNot } from "../src/clipboard-elsewhere"
import { pastesFromElsewhere } from "../src/config"

const paste = (input: { remote?: boolean; answer?: Attention.Clipboard; wait?: number }) => {
  const said: string[] = []
  const asked = { count: 0 }
  const read = createElsewhere({
    own: async () => ({ mime: "text/plain", data: "this host's" }),
    ask: async () => {
      asked.count++
      if (input.wait) await Bun.sleep(input.wait)
      return input.answer ?? { type: "unknown", computers: [], players: 0 }
    },
    outside: async () => ((input.remote ?? true) ? { terminals: 1 } : undefined),
    say: (text) => said.push(text),
    sayMs: 20,
  })
  return { read, said, asked }
}

describe("a paste where openforge runs on another machine", () => {
  test("reads this host's clipboard when the person sits at it", async () => {
    const { read, asked } = paste({ remote: false })
    expect(await read()).toEqual({ mime: "text/plain", data: "this host's" })
    expect(asked.count).toBe(0)
  })

  test("gives the text or picture of the computer they sit at", async () => {
    const text = Buffer.from("grüße\n").toString("base64")
    const answer = { type: "content", computer: "desk", mime: "text/plain", data: text } as const
    expect(await paste({ answer }).read()).toEqual({ mime: "text/plain", data: "grüße\n" })
    const picture = { type: "content", computer: "desk", mime: "image/png", data: "iVBORw==" } as const
    expect(await paste({ answer: picture }).read()).toEqual({ mime: "image/png", data: "iVBORw==" })
  })

  test("pastes nothing and says why when it can't tell, never this host's", async () => {
    await expect(paste({}).read()).rejects.toThrow("Nothing can read your clipboard")
    const both = { type: "unknown", computers: ["desk", "laptop"], players: 2 } as const
    await expect(paste({ answer: both }).read()).rejects.toThrow("desk and laptop")
  })

  test("says what it waits for only when that takes long", async () => {
    const answer = { type: "content", computer: "desk", mime: "text/plain", data: "YQ==" } as const
    const quick = paste({ answer })
    await quick.read()
    const slow = paste({ answer, wait: 200 })
    await slow.read()
    expect([quick.said.length, slow.said.length]).toEqual([0, 1])
  })

  test("reads this host's where the service is from before this", async () => {
    const own = { mime: "text/plain", data: "here" }
    const read = (status: number) =>
      createElsewhere({
        own: async () => own,
        ask: async () => {
          throw new ClientError("UnexpectedStatus", { cause: { status } })
        },
        outside: async () => ({ terminals: 1 }),
        say: () => {},
      })()
    expect(await read(404)).toBe(own)
    await expect(read(500)).rejects.toThrow()
  })

  test("stops when told to while it waits, without an error", async () => {
    const stops: ((() => void) | undefined)[] = []
    const read = createElsewhere({
      own: async () => undefined,
      ask: (_, signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        ),
      outside: async () => ({ terminals: 1 }),
      say: () => {},
      waiting: (stop) => stops.push(stop),
    })()
    await Bun.sleep(0)
    stops[0]!()
    expect(await read).toBeUndefined()
    expect(stops.length).toBe(2)
    expect(stops[1]).toBeUndefined()
  })

  test("offers the setup instead of an error where no computer with a helper took the key", async () => {
    const offered: Attention.Clipboard[] = []
    const read = (answer: Attention.Clipboard, shows: boolean) =>
      createElsewhere({
        own: async () => undefined,
        ask: async () => answer,
        outside: async () => ({ terminals: 1 }),
        say: () => {},
        offer: () => {
          offered.push(answer)
          return shows
        },
      })()
    const none = { type: "unknown", computers: [], players: 0 } as const
    expect(await read(none, true)).toBeUndefined()
    await expect(read(none, false)).rejects.toThrow("Nothing can read your clipboard")
    await expect(read({ ...none, computers: ["desk", "laptop"], players: 2 }, true)).rejects.toThrow("desk and laptop")
    expect(offered).toEqual([none, none])
    // A key on the PC and one in a terminal it doesn't have: never the PC's clipboard, and it may have its helper.
    const unseen = { ...none, computers: ["desk"], players: 1, unseen: true } as const
    await expect(read(unseen, true)).rejects.toThrow("in a terminal that isn't open there")
    expect(offered).toEqual([none, none])
  })

  test("the setup is one line for a release, and none for what no installer has", () => {
    expect(setupCommand("1.2.3", "box:/home/me")).toMatch(
      /^curl \S+ \S+install\.sh \| sh -s -- 1\.2\.3 && \S+ notify --install --desktop --clipboard --find box:\/home\/me$/,
    )
    expect(setupCommand("local", "box:/home/me")).toBeUndefined()
    expect(setupCommand("1.2.3", "box:/home/me; rm x")).toBeUndefined()
  })

  test("a sentence for each reason", () => {
    for (const why of ["empty", "too_large", "timed_out", "unsupported", "failed"] as const)
      expect(whyNot({ type: "nothing", computer: "desk", why })).toContain("desk")
  })

  test("off by default: missing or false are the same, only true turns it on", () => {
    expect(pastesFromElsewhere({})).toBe(false)
    expect(pastesFromElsewhere({ experimental: {} })).toBe(false)
    expect(pastesFromElsewhere({ experimental: { "clipboard-elsewhere": false } })).toBe(false)
    expect(pastesFromElsewhere({ experimental: { "clipboard-elsewhere": true } })).toBe(true)
  })
})
