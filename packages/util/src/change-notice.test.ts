import { describe, expect, test } from "bun:test"
import { ChangeNotice } from "./change-notice.js"

// Workspace spec change-notices: one parser of the stored reminder and instruction update, for the TUI and the app.

const HEADER =
  "While this chat's prompt cache is warm, its system prompt and tool list stay as they were sent; these changes apply from now on, and come into them at its next cold point:"

const LONG_BEFORE =
  "- When **tests** fail, read the whole output before you change any code, and fix the cause rather than the symptom you see."
const LONG_AFTER =
  "- When **tests** fail, read the first failing test before you change any code, and fix the cause rather than the symptom you see."

const promptDiff = [
  HEADER,
  "",
  "The agent's prompt changed; the new passages apply from now on. Here's the diff:",
  "```diff",
  "@@ -12,7 +12,7 @@",
  " Rule 12.",
  " Rule 13.",
  " Rule 14.",
  `-${LONG_BEFORE}`,
  `+${LONG_AFTER}`,
  " Rule 16.",
  " Rule 17.",
  " Rule 18.",
  "@@ -20,6 +20,7 @@",
  " Rule 20.",
  " Rule 21.",
  " Rule 22.",
  "+- Never push without the owner's go.",
  " Rule 23.",
  " Rule 24.",
  " Rule 25.",
  "```",
].join("\n")

/** A line as its type's initial and its text: `r` removed, `a` added, `c` context, `… n` a gap, `note` a note. */
const line = (item: ChangeNotice.Line) =>
  item.type === "gap"
    ? `… ${item.skipped ?? "?"}`
    : item.type === "note"
      ? `note ${ChangeNotice.note(item)}`
      : `${item.type[0]}${item.input ? " input" : ""} ${item.text}`

const toolChange = (name: string, description: string, input: unknown) =>
  [
    `The tool ${name} changed; its calls follow this from now on:`,
    `Description: ${description}`,
    `Input: ${JSON.stringify(input)}`,
  ].join("\n")

describe("ChangeNotice.parse", () => {
  test("a prompt change: its changed lines, the long line's three changed words marked, a gap between its hunks", () => {
    const notice = ChangeNotice.parse(promptDiff)!
    expect(notice.kind).toBe("prompt")
    expect(notice.other).toEqual([])
    expect(notice.changes).toHaveLength(1)
    const change = notice.changes[0]!
    expect(change).toMatchObject({
      kind: "prompt",
      subject: "",
      state: "changed",
      added: 2,
      removed: 1,
    })
    expect(ChangeNotice.summary(notice)).toBe("Prompt changed: the agent's prompt +2 −1")

    const medium = ChangeNotice.visible(change, "medium")
    expect(medium.map((line) => line.type)).toEqual(["removed", "added", "gap", "added"])
    // Between the two changes: three lines after the first, the line between the hunks, three before the second.
    expect(medium[2]).toEqual({ type: "gap", skipped: 7 })
    const [removed, added] = medium as Extract<ChangeNotice.Line, { marks: unknown }>[]
    const marked = (line: { text: string; marks: ReadonlyArray<ChangeNotice.Mark> }) =>
      line.marks.map((mark) => line.text.slice(mark.start, mark.end))
    expect(marked(removed!)).toEqual(["whole output"])
    expect(marked(added!)).toEqual(["first failing test"])

    const high = ChangeNotice.visible(change, "high")
    expect(ChangeNotice.heading(change)).toBe("The agent's prompt")
    expect(high.map(line)).toEqual([
      "c Rule 12.",
      "c Rule 13.",
      "c Rule 14.",
      `r ${LONG_BEFORE}`,
      `a ${LONG_AFTER}`,
      "c Rule 16.",
      "c Rule 17.",
      "c Rule 18.",
      "… 1",
      "c Rule 20.",
      "c Rule 21.",
      "c Rule 22.",
      "a - Never push without the owner's go.",
      "c Rule 23.",
      "c Rule 24.",
      "c Rule 25.",
    ])
  })

  test("a tool change with the earlier description and fields: its description as a word diff, its fields that came or went", () => {
    const text = [
      HEADER,
      toolChange("read", "Reads a file or a directory.\nPaths are absolute.", {
        type: "object",
        properties: { path: { type: "string" }, offset: { type: "number" } },
      }),
    ].join("\n\n")
    const notice = ChangeNotice.parse(text, {
      metadata: {
        promptStart: true,
        tools: { read: { description: "Reads a file.\nPaths are absolute.", fields: ["path", "limit"] } },
      },
    })!
    const change = notice.changes[0]!
    expect(change).toMatchObject({ kind: "tool", subject: "read", state: "changed", added: 2, removed: 2 })
    expect(ChangeNotice.heading(change)).toBe("Tool read")
    expect(ChangeNotice.summary(notice)).toBe("Prompt changed: tool read +2 −2")
    const lines = ChangeNotice.visible(change, "medium")
    expect(lines).toEqual([
      { type: "removed", text: "Reads a file.", marks: [] },
      { type: "added", text: "Reads a file or a directory.", marks: [{ start: 13, end: 27 }] },
      // The description's line left out before its input's fields.
      { type: "gap", skipped: 1 },
      { type: "removed", text: "limit", marks: [], input: true },
      { type: "added", text: "offset", marks: [], input: true },
    ])
    // High adds the description's unchanged line, as the model got it.
    expect(ChangeNotice.visible(change, "high").at(2)).toEqual({
      type: "context",
      text: "Paths are absolute.",
      marks: [],
    })
  })

  test("a tool whose definition went along: compared by its metadata, or read from what the text names", () => {
    const text = [
      HEADER,
      [
        "The tool read changed; its calls follow its new definition from now on. Its input fields: new `offset`, `whole`; gone `limit`; changed `path`. In its description:",
        "```diff",
        "-Reads a file.",
        "+Reads a file or a directory.",
        "```",
      ].join("\n"),
      "The tool question is gone: its calls answer that it is unavailable.",
    ].join("\n\n")
    const fields = ["path", "offset", "whole"]
    const inputs = [
      { type: "removed", text: "limit", marks: [], input: true },
      { type: "added", text: "offset", marks: [], input: true },
      { type: "added", text: "whole", marks: [], input: true },
    ]
    const words = [
      { type: "removed", text: "Reads a file.", marks: [] },
      { type: "added", text: "Reads a file or a directory.", marks: [{ start: 13, end: 27 }] },
    ]
    const kept = ChangeNotice.parse(text, {
      metadata: {
        promptStart: true,
        tools: {
          read: {
            description: "Reads a file.\nPaths are absolute.",
            fields: ["path", "limit"],
            now: { description: "Reads a file or a directory.\nPaths are absolute.", fields },
          },
        },
      },
    })!
    expect(ChangeNotice.summary(kept)).toBe("Prompt changed: tool read +3 −2, tool question (gone)")
    expect(ChangeNotice.visible(kept.changes[0]!, "high") as unknown[]).toEqual([
      ...words,
      { type: "context", text: "Paths are absolute.", marks: [] },
      ...inputs,
    ])
    const bare = ChangeNotice.parse(text)!
    expect(ChangeNotice.summary(bare)).toBe("Prompt changed: tool read +3 −2, tool question (gone)")
    expect(ChangeNotice.visible(bare.changes[0]!, "high") as unknown[]).toEqual([...words, ...inputs])
    expect(bare.other).toEqual([])
  })

  test("a gap says how many unchanged lines it leaves out, in a tool's long description too", () => {
    const rules = Array.from({ length: 12 }, (_, index) => `Rule ${index + 1}.`)
    const before = rules.join("\n")
    const after = rules.map((rule, index) => (index === 1 || index === 10 ? `${rule} Now stricter.` : rule)).join("\n")
    const notice = ChangeNotice.parse(
      [HEADER, toolChange("shell", after, { properties: { command: {} } })].join("\n\n"),
      {
        metadata: { tools: { shell: { description: before, fields: ["command"] } } },
      },
    )!
    const change = notice.changes[0]!
    // Rules 3 to 10 lie between the two changes; high shows the three lines around each, and leaves out rules 6 and 7.
    expect(ChangeNotice.visible(change, "medium").map(line)).toEqual([
      "r Rule 2.",
      "a Rule 2. Now stricter.",
      "… 8",
      "r Rule 11.",
      "a Rule 11. Now stricter.",
    ])
    expect(ChangeNotice.visible(change, "high").map(line).slice(5, 8)).toEqual(["c Rule 5.", "… 2", "c Rule 8."])
    expect(ChangeNotice.gap({ type: "gap", skipped: 8 })).toBe("8 unchanged lines skipped")
    expect(ChangeNotice.gap({ type: "gap", skipped: 1 })).toBe("1 unchanged line skipped")
    // A hunk header without its numbers leaves the count unknown.
    expect(ChangeNotice.gap({ type: "gap" })).toBe("Unchanged lines skipped")
  })

  test("a hunk header without its numbers makes a gap without a count", () => {
    const notice = ChangeNotice.parse(
      "The instructions from /a/AGENTS.md changed. Here's the diff:\n```diff\n@@ -1,2 +1,2 @@\n-one\n+One\n two\n@@\n three\n-four\n+Four\n```",
    )!
    expect(ChangeNotice.visible(notice.changes[0]!, "medium").map(line)).toEqual([
      "r one",
      "a One",
      "… ?",
      "r four",
      "a Four",
    ])
  })

  test("a tool change whose description and fields stayed says its input changed within them", () => {
    const notice = ChangeNotice.parse(
      [HEADER, toolChange("glob", "Finds files.", { properties: { p: {} } })].join("\n\n"),
      {
        metadata: { tools: { glob: { description: "Finds files.", fields: ["p"] } } },
      },
    )!
    expect(ChangeNotice.visible(notice.changes[0]!, "medium")).toEqual([{ type: "note", note: "input" }])
  })

  test("a tool that went and one that comes, by name", () => {
    const notice = ChangeNotice.parse(
      [
        HEADER,
        "The tool question is gone: its calls answer that it is unavailable.",
        "A new tool, subagent, comes with this chat's next cold point (such as a compaction); until then it is in no list you have.",
      ].join("\n\n"),
    )!
    expect(
      notice.changes.map((change) => [ChangeNotice.heading(change), change.state, ChangeNotice.stateLabel(change)]),
    ).toEqual([
      ["Tool question", "removed", "gone"],
      ["Tool subagent", "coming", "comes with the next compaction"],
    ])
    expect(ChangeNotice.summary(notice)).toBe("Prompt changed: tool question (gone), tool subagent (new)")
  })

  test("a chat that keeps its start until a compaction: a tool that can be called at once, and one that waits", () => {
    const notice = ChangeNotice.parse(
      [
        "This chat's system prompt and tool list stay as they were sent until it is compacted; these changes apply from now on:",
        "A new tool, track, can be called from now on.",
        "A new tool, subagent, comes with this chat's next compaction; until then it is in no list you have.",
      ].join("\n\n"),
    )!
    expect(notice.kind).toBe("prompt")
    expect(notice.other).toEqual([])
    expect(
      notice.changes.map((change) => [ChangeNotice.heading(change), change.state, ChangeNotice.stateLabel(change)]),
    ).toEqual([
      ["Tool track", "added", "new"],
      ["Tool subagent", "coming", "comes with the next compaction"],
    ])
    expect(ChangeNotice.summary(notice)).toBe("Prompt changed: tool track (new), tool subagent (new)")
  })

  test("an added part as added lines, a removed part as removed lines, a part given whole as its new lines", () => {
    const notice = ChangeNotice.parse(
      [
        HEADER,
        "Part 4 of the system prompt is new, and applies from now on:\n# CLIProxyPacer\n\nThis chat runs through CLIProxyPacer.",
        "Part 3 of the system prompt no longer applies. It was:\nOld rule one.\nOld rule two.",
        "Part 2 of the system prompt changed; from now on it is:\nAll of it, anew.",
      ].join("\n\n"),
    )!
    expect(
      notice.changes.map((change) => ({
        heading: ChangeNotice.heading(change),
        state: change.state,
        lines: change.lines.map(line),
      })),
    ).toEqual([
      {
        heading: "Part 4 of the system prompt",
        state: "added",
        lines: ["a # CLIProxyPacer", "a ", "a This chat runs through CLIProxyPacer."],
      },
      { heading: "Part 3 of the system prompt", state: "removed", lines: ["r Old rule one.", "r Old rule two."] },
      { heading: "Part 2 of the system prompt", state: "rewritten", lines: ["a All of it, anew."] },
    ])
    expect(ChangeNotice.summary(notice)).toBe(
      "Prompt changed: part 4 of the system prompt (new) +3, part 3 of the system prompt (gone) −2, part 2 of the system prompt +1",
    )
  })

  test("an instruction file's update, its path from the chat's directory, beside another source's update", () => {
    const text = [
      "The instructions from /repo/tools/AGENTS.md changed. Here's the diff:",
      "```diff",
      "@@ -1,4 +1,6 @@",
      " # Tools",
      "-Use tabs.",
      "+Use spaces.",
      "+Two of them.",
      " ",
      " Keep it short.",
      "```",
      "",
      "Today's date is now: Thu Dec 03 2026",
    ].join("\n")
    const notice = ChangeNotice.parse(text)!
    expect(notice.kind).toBe("instructions")
    expect(notice.changes[0]).toMatchObject({ kind: "file", subject: "/repo/tools/AGENTS.md", added: 2, removed: 1 })
    expect(ChangeNotice.heading(notice.changes[0]!, "/repo")).toBe("tools/AGENTS.md")
    expect(notice.other).toEqual(["Today's date is now: Thu Dec 03 2026"])
    expect(ChangeNotice.summary(notice, "/repo")).toBe("tools/AGENTS.md changed +2 −1, other instructions")
    expect(ChangeNotice.summary(notice, "/elsewhere")).toBe("/repo/tools/AGENTS.md changed +2 −1, other instructions")
    expect(ChangeNotice.visible(notice.changes[0]!, "medium").map((line) => line.type)).toEqual([
      "removed",
      "added",
      "added",
    ])
    // The empty line's context line lost no meaning to its trimmed space; high shows it.
    expect(ChangeNotice.visible(notice.changes[0]!, "high").map((line) => line.type)).toEqual([
      "context",
      "removed",
      "added",
      "added",
      "context",
      "context",
    ])
  })

  test("a new and a gone instruction file, and a file given whole", () => {
    const notice = ChangeNotice.parse(
      [
        "The instructions from /repo/old/AGENTS.md no longer apply.",
        "New instructions apply from:\nInstructions from: /repo/new/AGENTS.md\nFirst rule.\nSecond rule.",
        "The instructions changed:\nInstructions from: /elsewhere/AGENTS.md\nnew",
      ].join("\n\n"),
    )!
    expect(
      notice.changes.map((change) => [
        ChangeNotice.heading(change, "/repo/"),
        change.state,
        change.added,
        change.removed,
      ]),
    ).toEqual([
      ["old/AGENTS.md", "removed", 0, 0],
      ["new/AGENTS.md", "added", 2, 0],
      ["/elsewhere/AGENTS.md", "rewritten", 1, 0],
    ])
    expect(ChangeNotice.summary(notice, "/repo/")).toBe(
      "Instructions changed: old/AGENTS.md (gone), new/AGENTS.md (new) +2, /elsewhere/AGENTS.md +1",
    )
  })

  test("a reminder of 0.0.5x reads the same: the agent's prompt and tools, without the earlier tools kept", () => {
    // As 0.0.52 stored it on 2026-11-15, before reminders kept a changed tool's earlier description.
    const text = [
      HEADER,
      "",
      "The agent's prompt changed; the new passages apply from now on. Here's the diff:",
      "```diff",
      "@@ -38,6 +38,6 @@",
      " - The user has not seen your tool calls.",
      " - A compaction summary is your own earlier writing.",
      " ",
      "-# Memories",
      "+# Memory",
      " - Your own notes are in memory.",
      "```",
      "",
      toolChange(
        "recall",
        "Finds the entries in memory nearest to a query.\nWithout scope it looks in the project's global entries.",
        { type: "object", properties: { query: { type: "string" }, scope: { type: "string" } } },
      ),
    ].join("\n")
    const notice = ChangeNotice.parse(text, { metadata: { promptStart: true } })!
    expect(ChangeNotice.summary(notice)).toBe("Prompt changed: the agent's prompt +1 −1, tool recall")
    const tool = notice.changes[1]!
    expect(ChangeNotice.visible(tool, "medium")).toEqual([{ type: "note", note: "whole" }])
    expect(ChangeNotice.visible(tool, "high").map(line)).toEqual([
      "note Its new description and input, given whole: this reminder keeps no earlier ones.",
      "c Finds the entries in memory nearest to a query.",
      "c Without scope it looks in the project's global entries.",
      "c input query, scope",
    ])
  })

  test("a reminder inside its system-reminder tags reads as one without", () => {
    expect(ChangeNotice.parse(`<system-reminder>\n${promptDiff}\n</system-reminder>`)).toEqual(
      ChangeNotice.parse(promptDiff),
    )
  })

  test("a text that holds no change it reads is none", () => {
    expect(ChangeNotice.parse("Today's date is now: Thu Dec 03 2026")).toBeUndefined()
    expect(
      ChangeNotice.parse("<system-reminder>\nThe tool read's description changed.\n</system-reminder>"),
    ).toBeUndefined()
    // A diff heading without its fence is not a diff.
    expect(
      ChangeNotice.parse("The instructions from /a/AGENTS.md changed. Here's the diff:\n-old\n+new"),
    ).toBeUndefined()
  })

  test("lines too unlike are left without word marks", () => {
    const notice = ChangeNotice.parse(
      [
        HEADER,
        "The agent's prompt changed; the new passages apply from now on. Here's the diff:\n```diff\n@@ -1,1 +1,1 @@\n-Speak plainly to the person.\n+Run every test before merging.\n```",
      ].join("\n\n"),
    )!
    expect(
      notice.changes[0]!.lines.every((line) => line.type !== "gap" && "marks" in line && line.marks.length === 0),
    ).toBe(true)
  })

  test("a message parses once while its text stays the same", () => {
    const first = ChangeNotice.parse(promptDiff, { id: "msg_1" })
    expect(ChangeNotice.parse(promptDiff, { id: "msg_1" })).toBe(first!)
    expect(ChangeNotice.parse(`${promptDiff}\n`, { id: "msg_1" })).not.toBe(first!)
  })
})

describe("ChangeNotice.segments", () => {
  const shown = (segments: ReadonlyArray<ChangeNotice.Segment>) =>
    segments.map((segment) =>
      [
        segment.text,
        ...(segment.syntax ? ["syntax"] : []),
        ...(segment.bold ? ["bold"] : []),
        ...(segment.italic ? ["italic"] : []),
        ...(segment.code ? ["code"] : []),
        ...(segment.link ? ["link"] : []),
        ...(segment.mark ? ["mark"] : []),
        ...(segment.bullet ? ["bullet"] : []),
      ].join(" "),
    )

  test("a list item's marker is its bullet, nested too; a number, emphasis or a dash in a word is none", () => {
    expect(shown(ChangeNotice.segments("- Wrap lines at **120** columns."))).toEqual([
      "- bullet",
      " Wrap lines at ",
      "** syntax",
      "120 bold",
      "** syntax",
      " columns.",
    ])
    expect(shown(ChangeNotice.segments("  * Nested item"))).toEqual(["  ", "* bullet", " Nested item"])
    expect(shown(ChangeNotice.segments("+ Plus item"))).toEqual(["+ bullet", " Plus item"])
    expect(shown(ChangeNotice.segments("1. First step"))).toEqual(["1. First step"])
    expect(shown(ChangeNotice.segments("*Always* test"))).toEqual(["* syntax", "Always italic", "* syntax", " test"])
    expect(shown(ChangeNotice.segments("-x and a - dash"))).toEqual(["-x and a - dash"])
    // A marker that changed is marked as the words around it are.
    expect(shown(ChangeNotice.segments("- Step", [{ start: 0, end: 1 }]))).toEqual(["- mark bullet", " Step"])
  })

  test("bold, italics, inline code and links, their syntax apart", () => {
    expect(shown(ChangeNotice.segments("Run **all** of `bun test` per [the guide](docs/a.md), *always*."))).toEqual([
      "Run ",
      "** syntax",
      "all bold",
      "** syntax",
      " of ",
      "` syntax",
      "bun test code",
      "` syntax",
      " per ",
      "[ syntax",
      "the guide link",
      "](docs/a.md) syntax",
      ", ",
      "* syntax",
      "always italic",
      "* syntax",
      ".",
    ])
  })

  test("nothing within inline code reads as markdown, nor a snake_case name", () => {
    expect(shown(ChangeNotice.segments("`**x**` and some_snake_case"))).toEqual([
      "` syntax",
      "**x** code",
      "` syntax",
      " and some_snake_case",
    ])
  })

  test("a heading line is bold, and the changed words mark across markdown", () => {
    expect(shown(ChangeNotice.segments("## A **new** rule", [{ start: 5, end: 12 }]))).toEqual([
      "##  syntax",
      "A  bold",
      "** syntax bold mark",
      "new bold mark",
      "** syntax bold mark",
      " rule bold",
    ])
  })
})
