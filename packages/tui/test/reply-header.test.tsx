import { describe, expect, test } from "bun:test"
import { ReplyHeader } from "@opencode/util/reply-header"
import { contrast } from "@opencode/theme/tui"
import { REPLY_COLOURS, replyInk, replyShown } from "../src/routes/session/reply-header"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json, worktree } from "./fixture/tui-client"
import { pacerFake, status } from "./pacer/fixture"

// The workspace's spec `docs/specs/replies-to-person.md`: a reply shows without the marker its first line opens with; a
// top-level chat's for the person has a header there, in its kind's colour, also while it is written.

const kinds = ["done", "look", "question", "blocked"] as const

const reply = (id: string, text: string, completed = true) => ({
  id,
  type: "assistant" as const,
  agent: "build",
  model: { providerID: "test", id: "test" },
  content: [
    { type: "reasoning" as const, text: "A thought", time: { created: 1, completed: 1 } },
    { type: "text" as const, text },
  ],
  time: { created: 1, ...(completed && { completed: 2 }) },
  ...(completed && { finish: "stop" as const }),
})

async function open(options: {
  flag: boolean
  theme?: string
  parentID?: string
  messages: ReturnType<typeof reply>[]
  /** Answers CLIProxyPacer's routes. */
  pacer?: ReturnType<typeof pacerFake>
}) {
  const state = await tmpdir()
  const session = {
    id: "ses_label",
    title: "Replies with a label",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "test", id: "test" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    ...(options.parentID && { parentID: options.parentID }),
  }
  const setup = await createAppFixture({
    width: 90,
    height: 80,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" }, theme: { name: options.theme } },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      const pacer = await options.pacer?.handle(url, request)
      if (pacer) return pacer
      if (url.pathname === "/api/experimental/flag")
        return json({
          location: { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } },
          data: { replies_to_person: options.flag },
        })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${options.parentID}`)
        return json({ data: { ...session, id: options.parentID, parentID: undefined } })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: options.messages.toReversed(), cursor: {} })
      if (["inbox", "permission"].some((part) => url.pathname === `/api/session/${session.id}/${part}`))
        return json({ data: [] })
      return undefined
    },
  })
  return {
    setup,
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

const lines = (frame: string) => frame.split("\n").map((line) => line.trim())

describe("a reply for the person", () => {
  test("has a header as wide as the reply, in its kind's colour whatever the theme, with symbol, kind and outcome", async () => {
    await using view = await open({
      flag: true,
      theme: "one-dark",
      messages: kinds.map((kind) =>
        reply(`msg_${kind}`, `[person: ${kind}] The outcome of ${kind}.\n\nMore of ${kind}.`),
      ),
    })
    const frame = await waitForHighlightedFrame(view.setup, (frame) =>
      kinds.every((kind) => frame.includes(`outcome of ${kind}`) && frame.includes(`More of ${kind}`)),
    )
    expect(frame).not.toContain("[person")
    const rows = view.setup.captureSpans().lines
    const colours = kinds.map((kind) => {
      const head = `${ReplyHeader.SYMBOLS[kind]}  ${ReplyHeader.LABELS[kind].toUpperCase()}`
      const at = rows.findIndex((row) => row.spans.some((span) => span.text.includes(head)))
      const spans = rows[at]!.spans
      const text = spans.map((span) => span.text).join("")
      expect(text.trim()).toBe(`${head}   The outcome of ${kind}.`)
      // The outcome isn't said again under it.
      expect(frame.split(`The outcome of ${kind}.`)).toHaveLength(2)
      // Filled from the first word to the reply's right edge, and half a row more above and below.
      const filled = spans.filter(
        (span) => span.bg.toString() === spans.find((one) => one.text.includes(head))!.bg.toString(),
      )
      const width = (all: typeof spans) => all.reduce((sum, span) => sum + span.width, 0)
      expect(width(filled)).toBeGreaterThan(80)
      const colour = filled[0]!.bg.toString()
      for (const [row, edge] of [
        [at - 1, "▄"],
        [at + 1, "▀"],
      ] as const) {
        const line = rows[row]!.spans.filter((span) => span.text.includes(edge))
        expect(width(line)).toBe(width(filled))
        expect(line[0]!.fg.toString()).toBe(colour)
      }
      return colour
    })
    expect(colours).toEqual(kinds.map((kind) => REPLY_COLOURS.dark[kind].toString()))
  })

  test("a long outcome wraps inside its header; a list keeps its form under a header without a title", async () => {
    await using view = await open({
      flag: true,
      messages: [
        reply("msg_long", `[person: look] ${"word ".repeat(30).trim()} **end** `),
        reply("msg_heading", "[person: decision]\n\n## Two ways\n\nI'd take the first."),
        reply("msg_list", "[person: done]\n- first\n- second"),
        reply("msg_alone", "[person: blocked]"),
      ],
    })
    const frame = await waitForHighlightedFrame(
      view.setup,
      (frame) => frame.includes("second") && frame.includes("end"),
    )
    const shown = lines(frame).filter((line) => line && !/^[▄▀]+$/.test(line))
    const long = shown.findIndex((line) => line.startsWith("◉  LOOK   word word"))
    expect(shown[long + 1]).toStartWith("word")
    expect(shown[long + 2]).toEndWith("end")
    expect(shown).toContain("?  QUESTION   Two ways")
    expect(shown).toContain("I'd take the first.")
    const list = shown.indexOf("✓  DONE")
    expect(shown.slice(list, list + 3)).toEqual(["✓  DONE", "- first", "- second"])
    expect(shown).toContain("!  BLOCKED")
  })

  test("names a task as the text under it does, once the reply is written", async () => {
    const pacer = pacerFake()
    pacer.status = status("on")
    pacer.features = { ...pacer.features, names: true }
    pacer.names = (text) => {
      const start = text.indexOf("7rm9fa7ctm35")
      return start < 0 ? [] : [{ start, end: start + 12, kind: "task", word: "Task", name: "Kitchen window" }]
    }
    await using view = await open({
      flag: true,
      pacer,
      messages: [reply("msg_look", "[person: look] The drawings for 7rm9fa7ctm35 are in", false)],
    })
    await waitForHighlightedFrame(view.setup, (frame) => frame.includes("The drawings for 7rm9fa7ctm35 are in"))
    view.setup.events.emit({
      id: "evt_ended",
      created: 3,
      type: "session.step.ended",
      durable: { aggregateID: "ses_label", seq: 3, version: 1 },
      data: {
        ...{ sessionID: "ses_label", assistantMessageID: "msg_look", finish: "stop", cost: 0 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    } as never)
    await waitForHighlightedFrame(view.setup, (frame) =>
      frame.replaceAll("\u00a0", " ").includes("The drawings for Task: Kitchen window are in"),
    )
  })

  test("a subagent's chat shows its report's label, and drops a header for the person", async () => {
    await using view = await open({
      flag: true,
      parentID: "ses_parent",
      messages: [
        reply("msg_1", "[parent: done] The doors are in."),
        reply("msg_2", "[person: look] The windows too."),
        reply("msg_3", "[parent: decision] Oak or ash."),
      ],
    })
    const shown = lines(
      await waitForHighlightedFrame(view.setup, (frame) => frame.includes("doors") && frame.includes("Oak or ash")),
    )
    expect(shown).toContain("✓  DONE   The doors are in.")
    expect(shown).toContain("The windows too.")
    expect(shown).toContain("◆  DECISION   Oak or ash.")
  })

  test("with the flag off a reply shows as it was written", async () => {
    await using view = await open({ flag: false, messages: [reply("msg_1", "[parent: done] The doors are in.")] })
    await waitForHighlightedFrame(view.setup, (frame) => frame.includes("[parent: done] The doors are in."))
  })
})

describe("the text of a reply as it shows", () => {
  const chat = { top: true }
  const of = (message: ReturnType<typeof reply>, part = message.content[1]!, on: typeof chat | undefined = chat) =>
    part.type === "text" ? replyShown(message, part, on) : undefined

  test("while it is written, no part of a marker shows", () => {
    const text = "[person: decision] Two ways."
    const seen = Array.from({ length: text.length }, (_, end) => of(reply("msg_1", text.slice(0, end + 1), false)))
    const marker = text.indexOf("]")
    for (const one of seen.slice(0, marker)) expect(one).toEqual({ text: "" })
    for (const one of seen.slice(marker)) expect(one?.label).toBe("question")
    expect(seen.at(-1)).toEqual({ label: "question", text: "Two ways." })
  })

  test("only the reply's first text can open with one", () => {
    const message = reply("msg_1", "First.")
    const later = { type: "text" as const, text: "[person: done] Later." }
    message.content.push(later)
    expect(of(message, later)).toEqual({ text: "[person: done] Later." })
    expect(of(reply("msg_2", "[person: done] It."))).toEqual({ label: "done", text: "It." })
  })

  test("what stands on each kind's colour can be read, and no two kinds look alike", () => {
    for (const colours of Object.values(REPLY_COLOURS)) {
      const all = Object.values(colours)
      for (const colour of all) expect(contrast(replyInk(colour), colour)).toBeGreaterThanOrEqual(4.5)
      expect(new Set(all.map(String)).size).toBe(all.length)
    }
  })
})
