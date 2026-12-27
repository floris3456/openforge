import { describe, expect, test } from "bun:test"
import { ReplyHeader } from "@opencode/util/reply-header"
import { parseThemeDocument, resolveThemeDocument, themeModes } from "@opencode/theme/tui"
import { replyColour, replyContent, replyShown } from "../src/routes/session/reply-label"
import opencode from "../src/theme/assets/v2/opencode.json" with { type: "json" }
import classic from "../src/theme/assets/v2/opencode-classic.json" with { type: "json" }
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json, worktree } from "./fixture/tui-client"

// The workspace's spec `docs/specs/replies-to-person.md`: a reply shows without the header its first line opens with; a
// top-level chat's for the person shows its label there, in its kind's colour, also while it is written.

const kinds = ["done", "look", "decision", "question", "blocked"] as const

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

async function open(options: { flag: boolean; parentID?: string; messages: ReturnType<typeof reply>[] }) {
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
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: session.id },
    fetch: (url) => {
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
  test("shows each label in a colour of its own in front of its line, wrapped as one paragraph", async () => {
    const long = "word ".repeat(30).trim()
    await using view = await open({
      flag: true,
      messages: [
        ...kinds.map((kind) => reply(`msg_${kind}`, `[person: ${kind}] The outcome of ${kind}.\n\nMore of ${kind}.`)),
        reply("msg_long", `[person: look] ${long}`),
        reply("msg_list", "[person: done]\n- first\n- second"),
      ],
    })
    const frame = await waitForHighlightedFrame(view.setup, (frame) => frame.includes("second"))
    expect(frame).not.toContain("[person")
    const shown = lines(frame)
    for (const kind of kinds) expect(shown).toContain(`${ReplyHeader.LABELS[kind]} The outcome of ${kind}.`)
    expect(shown.some((line) => line.startsWith("Look word word"))).toBe(true)
    expect(shown[shown.findIndex((line) => line.startsWith("Look word")) + 1]).toStartWith("word")
    // A list keeps its form: the label stands above it.
    expect(shown.slice(shown.lastIndexOf("Done")).filter(Boolean).slice(0, 3)).toEqual(["Done", "- first", "- second"])
    const colours = kinds.map((kind) => {
      const span = view.setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .find((span) => span.text.trim() === ReplyHeader.LABELS[kind])
      return span?.fg.toString()
    })
    expect(colours).not.toContain(undefined)
    expect(new Set(colours).size).toBe(kinds.length)
  })

  test("a subagent's chat shows its report's label, and drops a header for the person", async () => {
    await using view = await open({
      flag: true,
      parentID: "ses_parent",
      messages: [reply("msg_1", "[parent: done] The doors are in."), reply("msg_2", "[person: look] The windows too.")],
    })
    const shown = lines(
      await waitForHighlightedFrame(view.setup, (frame) => frame.includes("doors") && frame.includes("windows")),
    )
    expect(shown).toContain("Done The doors are in.")
    expect(shown).toContain("The windows too.")
  })

  test("with the flag off a reply shows as it was written", async () => {
    await using view = await open({ flag: false, messages: [reply("msg_1", "[parent: done] The doors are in.")] })
    await waitForHighlightedFrame(view.setup, (frame) => frame.includes("[parent: done] The doors are in."))
  })
})

describe("the text of a reply as it shows", () => {
  const chat = { top: true }
  const of = (message: ReturnType<typeof reply>, part = message.content[1]!, on: typeof chat | undefined = chat) =>
    part.type === "text" ? replyContent(replyShown(message, part, on)).replace("\u2060", "") : undefined

  test("while it is written, no part of a header shows", () => {
    const text = "[person: decision] Two ways."
    const seen = Array.from({ length: text.length }, (_, end) => of(reply("msg_1", text.slice(0, end + 1), false)))
    expect([...new Set(seen)]).toEqual([
      "",
      "Decision",
      ...Array.from("Two ways.", (_, end) => `Decision ${"Two ways.".slice(0, end + 1).trim()}`).filter(
        (item, index, all) => all.indexOf(item) === index,
      ),
    ])
  })

  test("only the reply's first text can open with one", () => {
    const message = reply("msg_1", "First.")
    const later = { type: "text" as const, text: "[person: done] Later." }
    message.content.push(later)
    expect(of(message, later)).toBe("[person: done] Later.")
    expect(of(reply("msg_2", "[person: done] It."), undefined, undefined)).toBe("Done It.")
  })

  test("a question is purple in both built-in themes, light and dark, never the colour of another label", () => {
    const document = [opencode, classic].map((theme) => parseThemeDocument(theme))
    for (const theme of document.flatMap((item) => themeModes(item).map((mode) => resolveThemeDocument(item, mode)))) {
      expect(theme.source(replyColour(theme, "question"))?.hue).toBe("purple")
      expect(new Set(kinds.map((kind) => replyColour(theme, kind).toString())).size).toBe(kinds.length)
    }
  })
})
