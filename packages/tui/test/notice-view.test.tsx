import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

// Spec notice-view: a notice line opens to what its message gave the chat; memory's entries one block each.

const MEMORY = "Memory close to the prompt"
const REMINDER = "What changed in the chat's prompt"
const IMAGES = "The next image will compact this chat first."
// The board's news for the chat after a prompt, never labelled memory (the workspace's task a42h1j187wqc).
const NEWS = "Board news"

test.each([44, 120])("a notice opens to its text, memory's entries laid out, at width %s", async (width) => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width, height: 60, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const session = {
    id: "ses_notice_view",
    title: "Notice view",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = [
    { id: "user-0", type: "user", text: "Put the login back", time: { created: 0 } },
    {
      id: "notice-memory",
      type: "synthetic",
      description: MEMORY,
      text: [
        "Memory holds these entries close to this prompt; they may be wrong or out of date:",
        "- [7k9fxkcbmav3] Restart the test server after a put (and drop it; always) (verified by Main as build; global; 2026-11-13; basis: login.sh refused (98 s before))",
        "- [0ga7ba99k1nc] A note goes into his current chat (words of Ada, noted as build; role build; 2026-11-14)",
        "- [478p7693cnd7] Which colour does the lead's badge take? Answer: Violet. (decision of Dashboard, noted as owner, in task yb7ybhc6jpwf; global; 2026-11-28; basis: The person's answer in review, round 1)",
        '- [ykgknrcrp0hh] Yes totally agree. (words of Main, noted as build, answering "Shall I write the spec first?", read as: approved without a spec review; global; 2026-11-28)',
      ].join("\n"),
      metadata: {
        memoryPrompt: {
          project: "p",
          recall: "r",
          entries: ["7k9fxkcbmav3", "0ga7ba99k1nc", "478p7693cnd7", "ykgknrcrp0hh"],
          prompt: "user-0",
        },
      },
      time: { created: 1 },
    },
    {
      id: "notice-reminder",
      type: "synthetic",
      description: REMINDER,
      text: "<system-reminder>\nThe tool read's description changed.\n</system-reminder>",
      metadata: {},
      time: { created: 2 },
    },
    {
      id: "notice-instructions",
      type: "synthetic",
      description: "Loaded AGENTS.md",
      text: `Instructions from: ${directory}/AGENTS.md\nIndent with tabs in this project.`,
      metadata: { instruction: { paths: [`${directory}/AGENTS.md`] } },
      time: { created: 3 },
    },
    {
      id: "notice-images",
      type: "synthetic",
      description: IMAGES,
      text: IMAGES,
      metadata: { source: "images" },
      time: { created: 4 },
    },
    {
      id: "notice-news",
      type: "synthetic",
      description: NEWS,
      text: [
        "Decisions since you last heard (the person's rulings):",
        '- [478p7693cnd7] His ruling: "Ship the dark theme first."',
      ].join("\n"),
      metadata: { boardNews: { project: "p", prompt: "user-0" } },
      time: { created: 5 },
    },
    // Stored before the news had a notice of its own: a prompt's message without entries holds only the news.
    {
      id: "notice-news-before",
      type: "synthetic",
      description: MEMORY,
      text: ["Reviewed since you last heard:", "- [q2m8vd4tkx7c] Fix the login: passed → done"].join("\n"),
      metadata: { memoryPrompt: { project: "p", recall: "r2", entries: [], prompt: "user-0" } },
      time: { created: 6 },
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
        get: async () => ({ animations: false, tabs: { mode: "off" } }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  const flat = () => setup.captureCharFrame().replace(/\s+/g, "")
  const click = async (label: string) => {
    setup.renderer.clearSelection()
    const lines = setup.captureCharFrame().split("\n")
    const y = lines.findIndex((line) => line.includes(label.slice(0, 12)))
    expect(y).toBeGreaterThanOrEqual(0)
    await setup.mockMouse.click(lines[y].indexOf(label.slice(0, 12)) + 1, y)
  }
  try {
    await setup.waitForFrame((frame) => frame.replace(/\s+/g, "").includes(`${MEMORY}·4entries`.replace(/\s+/g, "")))
    await setup.waitForVisualIdle()
    expect(flat()).not.toContain("7k9fxkcbmav3")

    await click(MEMORY)
    await setup.waitForFrame((frame) => frame.includes("ykgknrcrp0hh"))
    const open = flat()
    const order = [
      "Memory holds these entries close to this prompt; they may be wrong or out of date:",
      "7k9fxkcbmav3",
      "verified by Main as build · global · 2026-11-13",
      "Restart the test server after a put (and drop it; always)",
      "basis: login.sh refused (98 s before)",
      // The person's words and his rulings read as the dashboard labels them: his words, his decision.
      "0ga7ba99k1nc",
      "his words · of Ada, noted as build · role build · 2026-11-14",
      "A note goes into his current chat",
      "478p7693cnd7",
      "his decision · of Dashboard, noted as owner, in task yb7ybhc6jpwf · global · 2026-11-28",
      "Which colour does the lead's badge take? Answer: Violet.",
      "basis: The person's answer in review, round 1",
      "ykgknrcrp0hh",
      "his words · of Main, noted as build · global · 2026-11-28",
      "Yes totally agree.",
      'answering "Shall I write the spec first?"',
      "read as: approved without a spec review",
    ].map((part) => open.indexOf(part.replace(/\s+/g, "")))
    expect(order.every((at) => at >= 0)).toBe(true)
    expect(order).toEqual(order.toSorted((a, b) => a - b))
    expect(open).not.toContain("(verifiedbyMain")
    expect(open).not.toContain("decisionofDashboard")
    expect(open).not.toContain("wordsofAda")
    expect(open).not.toContain("wordsofMain")

    await click(MEMORY)
    await setup.waitForFrame((frame) => !frame.includes("ykgknrcrp0hh"))

    expect(flat()).not.toContain("Thetoolread'sdescriptionchanged.")
    await click(REMINDER)
    await setup.waitForFrame((frame) => frame.replace(/\s+/g, "").includes("Thetoolread'sdescriptionchanged."))
    expect(flat()).not.toContain("system-reminder")

    await click("Instructions: 1 file")
    await setup.waitForFrame((frame) => frame.includes("Loaded AGENTS.md"))
    expect(flat()).not.toContain("Indentwithtabsinthisproject.")
    await click("Loaded AGENTS.md")
    await setup.waitForFrame((frame) => frame.replace(/\s+/g, "").includes("Indentwithtabsinthisproject."))

    await setup.waitForVisualIdle()
    const before = setup.captureCharFrame()
    await click(IMAGES)
    await setup.waitForVisualIdle()
    expect(setup.captureCharFrame()).toBe(before)

    // The board's news reads as such, the one stored under memory's line before it had its own too; only the memory
    // notice has memory's line, and its count of entries.
    const labelled = (label: string) =>
      setup
        .captureCharFrame()
        .split("\n")
        .filter((row) => row.includes(label))
    expect(labelled(MEMORY)).toHaveLength(1)
    expect(labelled(NEWS)).toHaveLength(2)
    expect(labelled(NEWS).some((row) => row.includes("entr"))).toBe(false)
    await click(NEWS)
    await setup.waitForFrame((frame) => frame.replace(/\s+/g, "").includes('Shipthedarkthemefirst."'))
    expect(flat()).toContain(
      `Decisionssinceyoulastheard(theperson'srulings):-[478p7693cnd7]Hisruling:"Shipthedarkthemefirst."`,
    )
    await click(NEWS)
    await setup.waitForFrame((frame) => !frame.includes("478p7693cnd7"))
    setup.renderer.clearSelection()
    const rows = setup.captureCharFrame().split("\n")
    const y = rows.findLastIndex((row) => row.includes(NEWS))
    await setup.mockMouse.click(rows[y].indexOf(NEWS) + 1, y)
    await setup.waitForFrame((frame) => frame.includes("q2m8vd4tkx7c"))
    expect(flat()).toContain("Reviewedsinceyoulastheard:-[q2m8vd4tkx7c]Fixthelogin:passed→done")
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
})

// CLIProxyPacer's short form since the standing-text rule (workspace spec `docs/specs/standing-text.md`): an entry is
// its id and statement, labelled when it is the owner's decision or words; the start block's other `- [id]` lines (its
// done steps) stay text.
test("memory's short entries open one block each, the owner's labelled", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 100, height: 60, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const session = {
    id: "ses_notice_short",
    title: "Short entries",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const START = "Memory"
  const messages = [
    {
      id: "notice-start",
      type: "synthetic",
      description: START,
      text: [
        "Your task [t1]: Draw the counter (active)",
        "Done steps, newest first:",
        "- [s1] Fix the table: passed in review: run `bun run gen` first",
        "What memory holds nearest to this prompt; it may not be about it:",
        "- [k3m9x2v7p0qa] The counter is drawn from its card (the owner's decision)",
      ].join("\n"),
      metadata: { memory: { project: "p", entries: ["k3m9x2v7p0qa"] } },
      time: { created: 0 },
    },
    { id: "user-0", type: "user", text: "Draw the bakery counter", time: { created: 1 } },
    {
      id: "notice-prompt",
      type: "synthetic",
      description: MEMORY,
      text: [
        "Memory holds these entries close to this prompt:",
        "- [7k9fxkcbmav3] Restart the test server after a put (and drop it; always)",
        "- [478p7693cnd7] The badge stays violet (the owner's decision)",
        "- [0ga7ba99k1nc] It must read at 675 x 450 (the owner's words)",
      ].join("\n"),
      metadata: {
        memoryPrompt: {
          project: "p",
          recall: "r",
          entries: ["7k9fxkcbmav3", "478p7693cnd7", "0ga7ba99k1nc"],
          prompt: "user-0",
        },
      },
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
        get: async () => ({ animations: false, tabs: { mode: "off" } }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  const flat = () => setup.captureCharFrame().replace(/\s+/g, "")
  const click = async (label: string) => {
    setup.renderer.clearSelection()
    const lines = setup.captureCharFrame().split("\n")
    const y = lines.findIndex((line) => line.trimStart().startsWith(`◈ ${label}`))
    expect(y).toBeGreaterThanOrEqual(0)
    await setup.mockMouse.click(lines[y].indexOf(label) + 1, y)
  }
  const inOrder = (parts: string[]) => {
    const open = flat()
    const at = parts.map((part) => open.indexOf(part.replace(/\s+/g, "")))
    expect(at.every((index) => index >= 0)).toBe(true)
    expect(at).toEqual(at.toSorted((a, b) => a - b))
  }
  try {
    await setup.waitForFrame((frame) => frame.replace(/\s+/g, "").includes(`${MEMORY}·3entries`.replace(/\s+/g, "")))
    await setup.waitForVisualIdle()
    expect(flat()).toContain(`${START}·1entry`)

    await click(MEMORY)
    await setup.waitForFrame((frame) => frame.includes("0ga7ba99k1nc"))
    inOrder([
      "Memory holds these entries close to this prompt:",
      "7k9fxkcbmav3",
      "Restart the test server after a put (and drop it; always)",
      "478p7693cnd7",
      "his decision",
      "The badge stays violet",
      "0ga7ba99k1nc",
      "his words",
      "It must read at 675 x 450",
    ])
    expect(flat()).not.toContain("(theowner's")
    await click(MEMORY)
    await setup.waitForFrame((frame) => !frame.includes("0ga7ba99k1nc"))

    await click(`${START} ·`)
    await setup.waitForFrame((frame) => frame.includes("k3m9x2v7p0qa"))
    inOrder([
      "Your task [t1]: Draw the counter (active)",
      "- [s1] Fix the table: passed in review: run `bun run gen` first",
      "What memory holds nearest to this prompt; it may not be about it:",
      "k3m9x2v7p0qa",
      "his decision",
      "The counter is drawn from its card",
    ])
    expect(flat()).not.toContain("(theowner'sdecision)")
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
})
