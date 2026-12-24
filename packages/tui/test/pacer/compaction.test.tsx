import { describe, expect, test } from "bun:test"
import { createAppFixture } from "../fixture/app"
import { waitForHighlightedFrame } from "../fixture/frame"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"
import { compactionDone, compactionNumbers, compactionPhase, compactionRunning } from "../../src/pacer/compaction"

// Workspace task g68n6rva4atw: while a compaction runs, one line says how long, who writes the summary, on which model
// and after what; at the summary's end, where the screen stands, a line says that again and the next ones give the
// numbers in words. Each part shows only when known, and a narrow window drops the least of them first.

const ref = (id: string) => ({ providerID: "cliproxypacer", id })
const opus = ref("claude-opus-5-6")
const known = [
  { ...opus, name: "Claude Opus 5.6" },
  // The same id at another provider is another model.
  { providerID: "anthropic", id: "gemini-3.8", name: "Not this one" },
  { ...ref("nameless"), name: "" },
]

describe("the running line, after its time", () => {
  test("who writes it and on which model; nothing before that is known", () => {
    expect(compactionRunning({}, 200)).toBe("")
    expect(compactionRunning({ writer: { by: "cliproxypacer" }, model: opus }, 200)).toBe(
      " · by CLIProxyPacer on claude-opus-5-6",
    )
    expect(compactionRunning({ writer: { by: "cliproxypacer", provider: true }, model: opus }, 200)).toBe(
      " · by the provider on claude-opus-5-6",
    )
    // A chat on another provider: openforge writes every summary there, so no writer is named.
    expect(compactionRunning({ model: opus }, 200)).toBe(" · on claude-opus-5-6")
  })

  test("what went before: another writer, another model, or the same model once more", () => {
    expect(compactionRunning({ writer: { by: "openforge", fallback: "it answered\n 501" }, model: opus }, 200)).toBe(
      " · by openforge on claude-opus-5-6 · CLIProxyPacer couldn't: it answered 501",
    )
    expect(
      compactionRunning(
        {
          writer: { by: "cliproxypacer", cold: true },
          model: opus,
          after: { model: ref("gemini-3.8"), reason: "cut" },
        },
        200,
      ),
    ).toBe(" · by CLIProxyPacer on claude-opus-5-6 · cold · after gemini-3.8 failed: cut")
    expect(
      compactionRunning({ writer: { by: "cliproxypacer" }, model: opus, after: { model: opus, reason: "403" } }, 200),
    ).toBe(" · by CLIProxyPacer on claude-opus-5-6 · again after: 403")
  })

  test("a narrow window cuts and drops the reason, then cold, then the writer; the model is cut last", () => {
    const message = {
      writer: { by: "cliproxypacer" as const, cold: true },
      model: opus,
      after: { model: ref("gemini-3.8"), reason: "no answer in time" },
    }
    expect(compactionRunning(message, 80)).toBe(
      " · by CLIProxyPacer on claude-opus-5-6 · cold · after gemini-3.8 failed: no ans…",
    )
    expect(compactionRunning(message, 60)).toBe(" · by CLIProxyPacer on claude-opus-5-6 · cold")
    expect(compactionRunning(message, 40)).toBe(" · by CLIProxyPacer on claude-opus-5-6")
    expect(compactionRunning(message, 30)).toBe(" · on claude-opus-5-6 · cold")
    // Too long a writer leaves room for what is short.
    expect(compactionRunning(message, 25)).toBe(" · on claude-opus-5-6")
    expect(compactionRunning(message, 12)).toBe(" · on claud…")
    expect(compactionRunning(message, 0)).toBe("")
  })
})

// Workspace task nhht5qdzq0p1: a glance says which of the two it does, and since when.
describe("what its model does", () => {
  const time = { created: 1_000 }
  const writes = { writer: { by: "cliproxypacer" as const }, model: opus }

  test("it thinks, then it writes; neither where nobody can tell", () => {
    expect(compactionPhase({ time })).toEqual({ label: "Compacting", since: 1_000 })
    expect(compactionPhase({ time: { ...time, thinking: 2_000 } })).toEqual({
      label: "Compacting · thinking",
      since: 2_000,
    })
    expect(compactionPhase({ time: { ...time, thinking: 2_000, writing: 10_200 } })).toEqual({
      label: "Compacting · writing",
      since: 10_200,
    })
  })

  test("how long it thought shows once it writes, and goes before who writes it does", () => {
    expect(compactionRunning({ ...writes, time: { ...time, thinking: 2_000 } }, 200, known)).toBe(
      " · by CLIProxyPacer on Claude Opus 5.6",
    )
    const writing = { ...writes, time: { ...time, thinking: 2_000, writing: 10_200 } }
    expect(compactionRunning(writing, 200, known)).toBe(" · thought 8.2s · by CLIProxyPacer on Claude Opus 5.6")
    expect(compactionRunning(writing, 45, known)).toBe(" · by CLIProxyPacer on Claude Opus 5.6")
    expect(compactionRunning(writing, 37, known)).toBe(" · thought 8.2s · on Claude Opus 5.6")
    expect(compactionRunning({ time: writing.time }, 200)).toBe(" · thought 8.2s")
    // The first word came at once: that says nothing.
    expect(compactionRunning({ ...writes, time: { ...time, thinking: 2_000, writing: 2_099 } }, 200, known)).toBe(
      " · by CLIProxyPacer on Claude Opus 5.6",
    )
  })
})

describe("the model's name, as the line under an answer has it", () => {
  test("in both lines, whoever writes, and for a model that failed before", () => {
    const after = { model: opus, reason: "cut" }
    expect(compactionRunning({ writer: { by: "cliproxypacer" }, model: opus }, 200, known)).toBe(
      " · by CLIProxyPacer on Claude Opus 5.6",
    )
    expect(compactionRunning({ writer: { by: "openforge" }, model: ref("gemini-3.8"), after }, 200, known)).toBe(
      " · by openforge on gemini-3.8 · after Claude Opus 5.6 failed: cut",
    )
    expect(compactionDone({ writer: { by: "openforge" }, model: opus }, "4.0s", 200, known)).toBe(
      "Compacted in 4.0s by openforge on Claude Opus 5.6",
    )
    expect(compactionRunning({ model: opus }, 14, known)).toBe(" · on Claude …")
  })

  test("a model the terminal doesn't list, or one without a name, keeps its id", () => {
    for (const id of ["gemini-3.8", "deepseek/deepseek-v4.1-flash", "nameless"]) {
      expect(compactionRunning({ writer: { by: "cliproxypacer" }, model: ref(id) }, 200, known)).toBe(
        ` · by CLIProxyPacer on ${id}`,
      )
      expect(compactionDone({ model: ref(id) }, undefined, 200, known)).toBe(`Compacted on ${id}`)
    }
  })
})

describe("the finished lines", () => {
  test("who wrote it, on which model and in what time", () => {
    expect(compactionDone({ writer: { by: "cliproxypacer", cold: true }, model: opus }, "46.2s", 200)).toBe(
      "Compacted in 46.2s by CLIProxyPacer on claude-opus-5-6 · cold",
    )
    expect(
      compactionDone({ writer: { by: "openforge", fallback: "it answered 501" }, model: opus }, "1m 4s", 200),
    ).toBe("Compacted in 1m 4s by openforge on claude-opus-5-6 · CLIProxyPacer couldn't: it answered 501")
    // A provider's own compaction, and a record from before the time and the writer were kept.
    expect(compactionDone({ native: { messages: [{}] }, model: opus }, "4.0s", 200)).toBe(
      "Compacted in 4.0s by the provider on claude-opus-5-6",
    )
    expect(compactionDone({}, undefined, 200)).toBe("Compacted")
    expect(compactionDone({ writer: { by: "cliproxypacer", cold: true }, model: opus }, "46.2s", 45)).toBe(
      "Compacted in 46.2s on claude-opus-5-6 · cold",
    )
  })

  // The numbers of a real summary (CLIProxyPacer's guide, 4.2).
  const usage = { input: 4, output: 5_772, reasoning: 436, cache: { read: 498_318, write: 114 } }
  const size = { output: 6_208, summary: 5_772, added: 7_110, estimated: ["added" as const] }
  const summary = "x".repeat(5_772 * 4)

  test("what the model read and wrote, and what the summary comes to with all that was added", () => {
    expect(
      compactionNumbers(
        { summary, size, tokens: usage, writer: { by: "cliproxypacer", userMessages: 10 } },
        "y".repeat(4_800),
      ),
    ).toEqual([
      "The model read 498.4K tokens and wrote 6.2K, 436 of them thinking",
      "In all ~14.1K tokens: summary 5.8K + 10 of your messages ~7.1K + memory ~1.2K (~ estimated, the rest counted)",
    ])
  })

  // Workspace task nhht5qdzq0p1.
  test("how long the model thought and then wrote, before the other numbers; nothing where nobody can tell", () => {
    const time = { created: 1_000, thinking: 2_000, writing: 10_200, completed: 74_300 }
    const tokens = { input: 1_200, output: 300, reasoning: 0, cache: { read: 0, write: 0 } }
    const first = "The model thought for 8.2s, then wrote for 1m 4s"
    expect(compactionNumbers({ summary: "Done.", tokens, time })).toEqual([
      first,
      "The model read 1.2K tokens and wrote 300",
    ])
    expect(compactionNumbers({ summary: "Done.", time })).toEqual([first])
    for (const other of [{ writing: undefined }, { writing: 2_099 }, { completed: undefined }])
      expect(compactionNumbers({ summary: "Done.", time: { ...time, ...other } })).toEqual([])
  })

  test("a summary nothing was added to; one whose text is an estimate too", () => {
    const bare = { output: 300, summary: 300, added: 0, estimated: [] }
    expect(compactionNumbers({ summary: "short", size: bare })).toEqual([
      "The model wrote 300 tokens",
      "The summary is 300 tokens",
    ])
    expect(compactionNumbers({ summary: "short", size: { ...bare, estimated: ["summary"] } })[1]).toBe(
      "The summary is ~300 tokens (~ estimated)",
    )
  })

  test("after a try that failed, only the last one's output counts as the summary's", () => {
    expect(
      compactionNumbers({
        summary,
        size: { ...size, added: 0, estimated: [] },
        tokens: { ...usage, output: 9_000 },
      })[0],
    ).toBe("The model wrote 6.2K tokens")
  })

  test("a record from before the sizes were kept has its usage only, and one without a usage no numbers", () => {
    const tokens = { input: 1_200, output: 300, reasoning: 0, cache: { read: 0, write: 0 } }
    expect(compactionNumbers({ summary: "Old.", tokens })).toEqual(["The model read 1.2K tokens and wrote 300"])
    expect(compactionNumbers({ summary: "Old." })).toEqual([])
  })
})

// The whole TUI. A finished compaction ends with its lines; a running one keeps its line below the text it streams.
const session = {
  id: "ses_summaries",
  title: "Summaries",
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "cliproxypacer", id: "claude-haiku-5-5" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
}
const child = { ...session, id: "ses_child", title: "Look around", parentID: session.id, cost: 0.45 }
const finished = {
  id: "msg_c1",
  type: "compaction",
  time: { created: 1_000, thinking: 1_200, writing: 9_400, completed: 47_200 },
  status: "completed",
  reason: "auto",
  summary: "The summary.",
  model: opus,
  writer: { by: "cliproxypacer", cold: true, userMessages: 12 },
  size: { output: 214, summary: 200, added: 50, estimated: ["added"] },
  tokens: { input: 20_182, output: 200, reasoning: 14, cache: { read: 0, write: 0 } },
}
const running = (created: number) => ({
  id: "msg_c2",
  type: "compaction",
  time: { created },
  status: "running",
  reason: "auto",
  summary: "",
  model: opus,
  writer: { by: "cliproxypacer" },
})
const prompt = (index: number) => ({
  id: `msg_a${index}`,
  type: "user",
  text: `Question ${index}`,
  time: { created: index },
})

const listed = {
  ...opus,
  modelID: opus.id,
  name: "Claude Opus 5.6",
  api: { type: "aisdk", package: "test" },
  enabled: true,
  status: "active",
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  request: { headers: {}, body: {} },
  variants: [],
  limit: { context: 1_000_000, output: 64_000 },
  time: { released: 0 },
}
const answer = {
  id: "msg_b2",
  type: "assistant",
  agent: "build",
  model: opus,
  time: { created: 2, completed: 3 },
  finish: "stop",
  content: [{ type: "text", text: "An answer." }],
}

async function chat(messages: readonly unknown[], width = 120, height = 40) {
  const state = await tmpdir()
  const setup = await createAppFixture({
    width,
    height,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/model") return json({ location: { directory }, data: [listed] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === "/api/session" && url.searchParams.get("parentID") === session.id)
        return json({ data: [child], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      return undefined
    },
  })
  return { setup, state }
}
const shown = (frame: string) => frame.split("\n").map((line) => line.trim())

describe("in the chat", () => {
  test("a finished summary ends with who wrote it, in what time, and its numbers", async () => {
    const { setup, state } = await chat([finished])
    await using _state = state
    await using _ = setup
    const lines = shown(
      await waitForHighlightedFrame(
        setup,
        (frame) => frame.includes("The summary.") && frame.includes("Claude Opus 5.6"),
      ),
    )
    const text = lines.indexOf("The summary.")
    expect(lines[text + 2]).toMatch(/^── ✓ Compacted in 46\.2s by CLIProxyPacer on Claude Opus 5\.6 · cold ─+$/)
    expect(lines.slice(text + 3, text + 6)).toEqual([
      "The model thought for 8.2s, then wrote for 37.8s",
      "The model read 20.2K tokens and wrote 214, 14 of them thinking",
      "In all ~250 tokens: summary 200 + 12 of your messages ~50 (~ estimated, the rest counted)",
    ])
  })

  test("the model has the name it has under an answer; one the terminal doesn't list keeps the id the server gave", async () => {
    const gone = { ...finished, id: "msg_c0", summary: "An older summary.", model: ref("gemini-3.8-gone") }
    // As a release before 0.0.162 stored it: no time of its end, no sizes.
    const { completed: _, ...time } = finished.time
    const { size: _size, ...rest } = finished
    const old = { ...rest, id: "msg_a1", summary: "The oldest summary.", time }
    const { setup, state } = await chat([old, gone, answer, finished], 120, 60)
    await using _state = state
    await using _setup = setup
    const lines = shown(
      await waitForHighlightedFrame(
        setup,
        (frame) => frame.includes("The summary.") && frame.includes("Claude Opus 5.6"),
      ),
    )
    const said = (text: string) => lines.slice(lines.indexOf(text)).find((line) => line.includes("Compacted"))
    expect(lines.find((line) => line.startsWith("Build · "))).toMatch(/^Build · Claude Opus 5\.6/)
    expect(said("The oldest summary.")).toMatch(/✓ Compacted by CLIProxyPacer on Claude Opus 5\.6 · cold ─/)
    expect(said("An older summary.")).toMatch(/✓ Compacted in 46\.2s by CLIProxyPacer on gemini-3\.8-gone · cold ─/)
    expect(said("The summary.")).toMatch(/✓ Compacted in 46\.2s by CLIProxyPacer on Claude Opus 5\.6 · cold ─/)
  })

  test("a running one, opened midway, shows its time since the start, its writer and its model", async () => {
    const { setup, state } = await chat([prompt(1), running(Date.now() - 75_000)])
    await using _state = state
    await using _ = setup
    const frame = await waitForHighlightedFrame(
      setup,
      (frame) => frame.includes("Compacting") && frame.includes("Claude Opus 5.6"),
    )
    expect(frame).toMatch(/── ⋯ Compacting 1m 1\ds · by CLIProxyPacer on Claude Opus 5\.6 ─+/)
  })

  test("the running line stays in sight below a text longer than the screen, and above the input once scrolled up", async () => {
    const { setup, state } = await chat([prompt(1), running(Date.now())], 100, 30)
    await using _state = state
    await using _ = setup
    await waitForHighlightedFrame(setup, (frame) => frame.includes("Compacting"))
    const text = Array.from({ length: 80 }, (_, index) => `- fact ${index + 1}`).join("\n")
    setup.events.emit({
      id: "evt_delta",
      created: 5,
      type: "session.compaction.delta",
      data: { sessionID: session.id, text },
    })
    const at = await waitForHighlightedFrame(setup, (frame) => frame.includes("fact 80"))
    expect(at).toContain("Compacting")
    expect(at).not.toContain("Jump to latest")

    await setup.mockMouse.scroll(20, 10, "up")
    await setup.mockMouse.scroll(20, 10, "up")
    await setup.mockMouse.scroll(20, 10, "up")
    const up = await waitForHighlightedFrame(
      setup,
      (frame) => frame.includes("Jump to latest") && !frame.includes("fact 80"),
    )
    expect(up).toMatch(/⋯ Compacting \d+\.\ds · by CLIProxyPacer on Claude Opus 5\.6 +Jump to latest ↓/)
  })

  test("the parent's row of a subagent that compacts says so, with its time, until it ends", async () => {
    const assistant = {
      id: "msg_b1",
      type: "assistant",
      agent: "build",
      model: opus,
      time: { created: 1 },
      content: [
        {
          type: "tool",
          id: "call_1",
          name: "subagent",
          time: { created: 1, ran: 2 },
          state: {
            status: "running",
            input: { agent: "explore", description: "Look around" },
            metadata: { sessionID: child.id },
          },
        },
      ],
    }
    const { setup, state } = await chat([prompt(1), assistant])
    await using _state = state
    await using _ = setup
    const row = (frame: string) => shown(frame).find((line) => line.includes("Look around"))
    await setup.waitForFrame((frame) => row(frame) !== undefined)
    const event = { durable: { aggregateID: child.id, seq: 1, version: 1 as const } }
    setup.events.emit({
      ...event,
      id: "evt_started",
      created: Date.now(),
      type: "session.compaction.started",
      data: { sessionID: child.id, reason: "auto" },
    })
    expect(row(await setup.waitForFrame((frame) => row(frame)?.includes("compacting") === true))).toMatch(
      /Explore Subagent — Look around · \$0\.45.* compacting \d+\.\ds/,
    )
    setup.events.emit({
      ...event,
      id: "evt_ended",
      created: Date.now(),
      type: "session.compaction.ended",
      data: { sessionID: child.id, reason: "auto", text: "Done." },
    })
    await setup.waitForFrame((frame) => row(frame)?.includes("compacting") === false)
  })
})
