import { describe, expect, test } from "bun:test"
import type { Attention } from "@opencode/schema/attention"
import { createOpener } from "../src/browser-elsewhere"

const url = "https://example.com/page"

const opener = (input: { remote?: boolean; own?: boolean; answer?: Attention.Browser | Error; copies?: boolean }) => {
  const did: string[] = []
  const said: string[] = []
  const open = createOpener({
    own: async (url) => {
      did.push(`own ${url}`)
      if (input.own === false) throw new Error("xdg-open: not found")
    },
    ask: async (ask) => {
      did.push(`ask ${ask.url} ${ask.terminals}`)
      if (input.answer instanceof Error) throw input.answer
      return input.answer ?? { type: "opened", computer: "desk" }
    },
    outside: async () => ((input.remote ?? true) ? { terminals: 1 } : undefined),
    copy: async (url) => {
      if (input.copies === false) throw new Error("no clipboard")
      did.push(`copy ${url}`)
    },
    say: (text) => said.push(text),
  })
  return { open, did, said }
}

describe("a link", () => {
  test("opens on this host when the person sits at it", async () => {
    const { open, did, said } = opener({ remote: false })
    expect(await open(url)).toBe("opened")
    expect([did, said]).toEqual([[`own ${url}`], []])
  })

  test("opens on the computer they sit at when openforge runs elsewhere, never here", async () => {
    const { open, did, said } = opener({})
    expect(await open(url)).toBe("opened")
    expect([did, said]).toEqual([[`ask ${url} 1`], []])
  })

  test("that nothing can open is copied, and they are told why", async () => {
    for (const [input, why] of [
      [{ remote: false, own: false }, "This computer's browser"],
      [{ answer: { type: "unknown", computers: [], players: 0 } }, "openforge notify --desktop"],
      [{ answer: { type: "unknown", computers: [], players: 1 } }, "None of the connected computers"],
      [{ answer: { type: "unknown", computers: ["desk", "laptop"], players: 2 } }, "desk and laptop"],
      [{ answer: { type: "unknown", computers: ["desk"], players: 1, unseen: true } }, "a terminal that isn't open"],
      [{ answer: { type: "failed", computer: "desk" } }, "The browser of desk"],
      [{ answer: new Error("404") }, "could not reach"],
    ] as [Parameters<typeof opener>[0], string][]) {
      const { open, did, said } = opener(input)
      expect(await open(url)).toBe("copied")
      expect(did.at(-1)).toBe(`copy ${url}`)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain(why)
      expect(said[0]).toContain("The address is copied")
    }
  })

  test("is shown in full when it can't be copied either", async () => {
    const { open, said } = opener({ answer: { type: "failed", computer: "desk" }, copies: false })
    expect(await open(url)).toBe("failed")
    expect(said[0]).toContain(url)
  })

  test("that is no web address goes nowhere", async () => {
    for (const other of ["file:///etc/hosts", "javascript:alert(1)", "src/a.ts"]) {
      const { open, did, said } = opener({})
      expect(await open(other)).toBe("failed")
      expect(did).toEqual([])
      expect(said[0]).toContain("Only http and https links")
    }
  })
})
