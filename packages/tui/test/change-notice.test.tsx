import { expect, test } from "bun:test"
import { TextAttributes } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { resolveThemeDocument } from "@opencode/theme/tui"
import { getOpenCodeTheme } from "../src/theme"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

// Workspace spec change-notices: a change of the chat's prompt, a tool or an instruction file, by verbosity. Low shows
// the line saying what changed; medium opens to the changed lines in red and green with the changed words marked; high
// adds the lines around them. No `@@` headers or fences show at any level. A blank line parts the notice's line from its
// changes; the signs take the diff's own colours; a gap says how many unchanged lines it skips; a list item's marker is
// the view's bullet.

const HEADER =
  "While this chat's prompt cache is warm, its system prompt and tool list stay as they were sent; these changes apply from now on, and come into them at its next cold point:"
const OLD = "- When **tests** fail, read the whole output before you change any code."
const NEW = "- When **tests** fail, read the first failing test before you change any code."

const reminder = [
  HEADER,
  "",
  "The agent's prompt changed; the new passages apply from now on. Here's the diff:",
  "```diff",
  "@@ -12,7 +12,7 @@",
  " Rule twelve.",
  " Rule thirteen.",
  " Rule fourteen.",
  `-${OLD}`,
  `+${NEW}`,
  " Rule sixteen.",
  " Rule seventeen.",
  " Rule eighteen.",
  "@@ -20,6 +20,7 @@",
  " Rule twenty.",
  " Rule twenty-one.",
  " Rule twenty-two.",
  "+- Never push without the owner's go.",
  " Rule twenty-three.",
  " Rule twenty-four.",
  " Rule twenty-five.",
  "```",
  "",
  "The tool read changed; its calls follow this from now on:",
  "Description: Reads a file or a directory.",
  `Input: ${JSON.stringify({ type: "object", properties: { path: { type: "string" }, offset: { type: "number" } } })}`,
].join("\n")

const update = [
  `The instructions from ${directory}/tools/AGENTS.md changed. Here's the diff:`,
  "```diff",
  "@@ -1,3 +1,3 @@",
  " # Tools",
  "-Indent with tabs here.",
  "+Indent with two spaces here.",
  " Keep it short.",
  "```",
].join("\n")

const PROMPT_LINE = "Prompt changed: the agent's prompt +2 −1, tool read +2 −2"
const FILE_LINE = "tools/AGENTS.md changed +1 −1"

async function render(input: { verbosity: "low" | "medium" | "high"; width: number; markdown?: "source" }) {
  const state = await tmpdir()
  const setup = await createTestRenderer({ width: input.width, height: 70, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const session = {
    id: "ses_change_notice",
    title: "Change notices",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = [
    { id: "user-0", type: "user", text: "Carry on", time: { created: 0 } },
    {
      id: "notice-prompt",
      type: "synthetic",
      description: "What changed in the chat's prompt, from its next cold point",
      text: reminder,
      metadata: { promptStart: true, tools: { read: { description: "Reads a file.", fields: ["path", "limit"] } } },
      reminder: true,
      time: { created: 1 },
    },
    {
      id: "notice-file",
      type: "system",
      description: "Instructions updated: core/instructions",
      text: update,
      // As the client mirrors it live, without the projector's notice metadata.
      metadata: {},
      time: { created: 2 },
    },
  ]
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
    if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    return undefined
  }, createEventStream())
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({
          animations: false,
          tabs: { mode: "off" },
          session: { verbosity: input.verbosity, ...(input.markdown ? { markdown: input.markdown } : {}) },
        }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  const flat = () => setup.captureCharFrame().replace(/\s+/g, "")
  const has = (text: string) => flat().includes(text.replace(/\s+/g, ""))
  const click = async (label: string) => {
    setup.renderer.clearSelection()
    const lines = setup.captureCharFrame().split("\n")
    const y = lines.findIndex((line) => line.includes(label.slice(0, 16)))
    expect(y).toBeGreaterThanOrEqual(0)
    await setup.mockMouse.click(lines[y]!.indexOf(label.slice(0, 16)) + 1, y)
  }
  await setup.waitForFrame((frame) => frame.replace(/\s+/g, "").includes(FILE_LINE.replace(/\s+/g, "")))
  await setup.waitForVisualIdle()
  return {
    setup,
    has,
    click,
    async [Symbol.asyncDispose]() {
      setup.renderer.destroy()
      await task
      await server.stop()
      await state[Symbol.asyncDispose]()
    },
  }
}

test("low: one line per notice, saying what changed and how much; a click opens it as medium", async () => {
  await using view = await render({ verbosity: "low", width: 100 })
  expect(view.has(PROMPT_LINE)).toBe(true)
  expect(view.has(FILE_LINE)).toBe(true)
  expect(view.has("read the whole output")).toBe(false)
  expect(view.has("The agent's prompt")).toBe(false)

  await view.click(PROMPT_LINE)
  await view.setup.waitForFrame((frame) => frame.replace(/\s+/g, "").includes("readthewholeoutput"))
  expect(view.has("Rule twelve.")).toBe(false)
  expect(view.has("Indent with tabs here.")).toBe(false)
})

test.each([100, 44])(
  "medium at width %s: the changed lines only, signed and marked, under a heading each",
  async (width) => {
    await using view = await render({ verbosity: "medium", width })
    const frame = view.setup.captureCharFrame()
    for (const text of [
      "The agent's prompt",
      `− • ${OLD.slice(2).replace("**tests**", "tests")}`,
      `+ • ${NEW.slice(2).replace("**tests**", "tests")}`,
      "Never push without the owner's go.",
      "Tool read",
      "+ Reads a file or a directory.",
      "− Input field limit",
      "+ Input field offset",
      "tools/AGENTS.md",
      "− Indent with tabs here.",
      "+ Indent with two spaces here.",
    ])
      expect(view.has(text)).toBe(true)
    // No headers, fences or lines around the changes; a gap between the prompt's two changes.
    for (const text of ["@@", "```", "Rule twelve.", "Rule twenty.", "# Tools", HEADER])
      expect(view.has(text)).toBe(false)
    expect(frame).toContain("… 7 unchanged lines skipped")

    // The changed words stand out from their line: a background of their own on the line's (checked where none wraps).
    if (width === 100) {
      const spans = view.setup.captureSpans().lines.flatMap((line) => line.spans)
      const background = (text: string) =>
        spans
          .find((span) => span.text === text)
          ?.bg.toInts()
          .join(",")
      const line = { removed: background(" before you change any code."), added: background("Reads a file ") }
      expect(background("whole output")).toBeDefined()
      expect(background("whole output")).not.toBe(background(" fail, read the "))
      expect(background("first failing test")).not.toBe(background("+ "))
      expect(background("tabs")).not.toBe(background(" here."))
      expect(background("two spaces")).not.toBe(background("tabs"))
      expect(line.removed).not.toBe(line.added)
    }

    // A click closes it; it stays closed.
    await view.click(PROMPT_LINE)
    await view.setup.waitForFrame((next) => !next.replace(/\s+/g, "").includes("readthewholeoutput"))
    await view.setup.waitForVisualIdle()
    expect(view.has("Indent with tabs here.")).toBe(true)
  },
)

test("high: the lines around each change too, as the model got them, and markdown as source when so set", async () => {
  await using view = await render({ verbosity: "high", width: 100, markdown: "source" })
  for (const text of [
    "Rule twelve.",
    "Rule eighteen.",
    "Rule twenty-five.",
    "# Tools",
    "Keep it short.",
    `− ${OLD}`,
    // As source, a list item keeps its marker.
    "+ - Never push without the owner's go.",
  ])
    expect(view.has(text)).toBe(true)
  for (const text of ["@@", "```diff"]) expect(view.has(text)).toBe(false)
})

test("a blank line parts each notice's line from its first change's heading", async () => {
  await using view = await render({ verbosity: "medium", width: 100 })
  const rows = view.setup.captureCharFrame().split("\n")
  for (const [line, heading] of [
    [PROMPT_LINE, "The agent's prompt"],
    [FILE_LINE, "tools/AGENTS.md"],
  ] as const) {
    const y = rows.findIndex((row) => row.includes(line))
    expect(y).toBeGreaterThanOrEqual(0)
    expect(rows[y + 1]!.trim()).toBe("")
    expect(rows[y + 2]!.trim()).toBe(heading)
  }
})

test("the signs in the diff's own green and red, bold, as its counts show them", async () => {
  await using view = await render({ verbosity: "medium", width: 100 })
  const theme = resolveThemeDocument(getOpenCodeTheme(), "dark")
  const spans = view.setup.captureSpans().lines.flatMap((line) => line.spans)
  const signs = {
    removed: spans.filter((span) => span.text === "− "),
    added: spans.filter((span) => span.text === "+ "),
  }
  // The prompt's, the tool's and the file's lines.
  expect(signs.removed.length).toBe(4)
  expect(signs.added.length).toBe(5)
  for (const span of signs.removed) expect(span.fg.toInts()).toEqual(theme.diff.text.removed.toInts())
  for (const span of signs.added) expect(span.fg.toInts()).toEqual(theme.diff.text.added.toInts())
  for (const span of [...signs.removed, ...signs.added]) expect(span.attributes & TextAttributes.BOLD).toBeTruthy()
})

test("a list item's marker shows as the view's bullet, in the transcript's list colour", async () => {
  await using view = await render({ verbosity: "medium", width: 100 })
  expect(view.has(`− • ${OLD.slice(2).replace("**tests**", "tests")}`)).toBe(true)
  expect(view.has("+ • Never push without the owner's go.")).toBe(true)
  expect(view.has("+ - Never push")).toBe(false)
  const theme = resolveThemeDocument(getOpenCodeTheme(), "dark")
  const bullets = view.setup
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .filter((span) => span.text === "•")
  expect(bullets.length).toBe(3)
  for (const span of bullets) expect(span.fg.toInts()).toEqual(theme.markdown.listItem.toInts())
})

test.each(["medium", "high"] as const)("%s: a gap says how many unchanged lines it skips", async (verbosity) => {
  await using view = await render({ verbosity, width: 100 })
  // At medium the three lines after the first change, the one between the hunks and the three before the second.
  expect(view.has(verbosity === "medium" ? "… 7 unchanged lines skipped" : "… 1 unchanged line skipped")).toBe(true)
})
