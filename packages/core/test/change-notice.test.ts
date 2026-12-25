import { describe, expect } from "bun:test"
import { SystemPart, ToolDefinition } from "@opencode/ai/effect"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionPromptStart } from "@opencode/core/session/prompt-start"
import { ChangeNotice } from "@opencode/util/change-notice"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { readInitial, readUpdate } from "./lib/instructions"
import { testEffect } from "./lib/effect"

// Workspace spec change-notices: the model's text stays byte for byte, and the person's view reads every form of it.
// Each producer's text for a fixed change is pinned whole; the shared parser reads it back into its changes, so a
// change of either form fails here until the parser follows it.

const it = testEffect(Layer.empty)

const rules = Array.from(
  { length: 30 },
  (_, index) => `Rule ${index + 1}: keep every answer short and say what you checked.`,
)
const before = rules.with(
  14,
  "- When **tests** fail, read the whole output before you change any code, and fix the cause rather than the symptom you see.",
)
const after = before.with(
  14,
  "- When **tests** fail, read the first failing test before you change any code, and fix the cause rather than the symptom you see.",
)
after.splice(22, 0, "- Never push without the owner's go.")

const told = [
  ToolDefinition.make({
    name: "read",
    description: "Reads a file.\nPaths are absolute.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } } },
  }),
  ToolDefinition.make({
    name: "question",
    description: "Asks the person.",
    inputSchema: { type: "object", properties: {} },
  }),
]
const now = [
  ToolDefinition.make({
    name: "read",
    description: "Reads a file or a directory.\nPaths are absolute.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } } },
  }),
  ToolDefinition.make({
    name: "subagent",
    description: "Starts a helper.",
    inputSchema: { type: "object", properties: {} },
  }),
]

const REMINDER = `While this chat's prompt cache is warm, its system prompt and tool list stay as they were sent; these changes apply from now on, and come into them at its next cold point:

The agent's prompt changed; the new passages apply from now on. Here's the diff:
\`\`\`diff
@@ -12,7 +12,7 @@
 Rule 12: keep every answer short and say what you checked.
 Rule 13: keep every answer short and say what you checked.
 Rule 14: keep every answer short and say what you checked.
-- When **tests** fail, read the whole output before you change any code, and fix the cause rather than the symptom you see.
+- When **tests** fail, read the first failing test before you change any code, and fix the cause rather than the symptom you see.
 Rule 16: keep every answer short and say what you checked.
 Rule 17: keep every answer short and say what you checked.
 Rule 18: keep every answer short and say what you checked.
@@ -20,6 +20,7 @@
 Rule 20: keep every answer short and say what you checked.
 Rule 21: keep every answer short and say what you checked.
 Rule 22: keep every answer short and say what you checked.
+- Never push without the owner's go.
 Rule 23: keep every answer short and say what you checked.
 Rule 24: keep every answer short and say what you checked.
 Rule 25: keep every answer short and say what you checked.
\`\`\`

Part 3 of the system prompt changed; from now on it is:
A new third part, rewritten whole.

Part 4 of the system prompt is new, and applies from now on:
# CLIProxyPacer

A fourth part, **new**.

The tool read changed; its calls follow this from now on:
Description: Reads a file or a directory.
Paths are absolute.
Input: {"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"number"}}}

The tool question is gone: its calls answer that it is unavailable.

A new tool, subagent, comes with this chat's next cold point (such as a compaction); until then it is in no list you have.`

const INSTRUCTIONS = `The instructions from /repo/tools/AGENTS.md changed. Here's the diff:
\`\`\`diff
@@ -8,7 +8,8 @@
 Line 8 of the tools rules.
 Line 9 of the tools rules.
 Line 10 of the tools rules.
-Indent with tabs in this folder.
+Indent with two spaces in this folder.
+Wrap lines at 120.
 Line 12 of the tools rules.
 Line 13 of the tools rules.
 Line 14 of the tools rules.
\`\`\``

const tools = (lines: ReadonlyArray<string>) =>
  new InstructionDiscovery.File({ path: AbsolutePath.make("/repo/tools/AGENTS.md"), content: lines.join("\n") })
const fileBefore = Array.from({ length: 20 }, (_, index) => `Line ${index + 1} of the tools rules.`).with(
  10,
  "Indent with tabs in this folder.",
)
const fileAfter = fileBefore.toSpliced(10, 1, "Indent with two spaces in this folder.", "Wrap lines at 120.")

describe("change notices", () => {
  it.effect("the prompt's reminder is the same text, which the shared parser reads back", () =>
    Effect.sync(() => {
      const text = SessionPromptStart.reminder({
        before: [
          SystemPart.make(before.join("\n")),
          SystemPart.make("# Environment"),
          SystemPart.make("Old third part."),
        ],
        after: [
          SystemPart.make(after.join("\n")),
          SystemPart.make("# Environment"),
          SystemPart.make("A new third part, rewritten whole."),
          SystemPart.make("# CLIProxyPacer\n\nA fourth part, **new**."),
        ],
        prompt: true,
        told,
        now,
      })
      expect(text).toBe(REMINDER)

      const metadata = { promptStart: true, tools: SessionPromptStart.earlier(told, now) }
      expect(metadata.tools).toEqual({
        read: { description: "Reads a file.\nPaths are absolute.", fields: ["path", "limit"] },
      })
      const notice = ChangeNotice.parse(text!, { metadata })!
      expect(ChangeNotice.summary(notice)).toBe(
        "Prompt changed: the agent's prompt +2 −1, part 3 of the system prompt +1, part 4 of the system prompt (new) +3, tool read +2 −2, tool question (gone), tool subagent (new)",
      )
      expect(notice.other).toEqual([])
      const prompt = ChangeNotice.visible(notice.changes[0]!, "medium")
      expect(prompt.map((line) => ("text" in line ? `${line.type} ${line.text}` : line.type))).toEqual([
        `removed ${before[14]}`,
        `added ${after[14]}`,
        "gap",
        "added - Never push without the owner's go.",
      ])
      const words = prompt.flatMap((line) =>
        line.type === "removed" || line.type === "added"
          ? line.marks.map((mark) => line.text.slice(mark.start, mark.end))
          : [],
      )
      expect(words).toEqual(["whole output", "first failing test"])
    }),
  )

  it.effect("a tool that goes along as a message is named with what changed, its definition not said again", () =>
    Effect.sync(() => {
      const tool = (name: string, description: string, inputSchema: Record<string, unknown>) =>
        ToolDefinition.make({ name, description, inputSchema })
      const query = { type: "string", description: "What to look for, in words." }
      const long = "Search the web and get the results as text with their links. Say what you need with the parameters."
      const before = [
        tool("search", long, { type: "object", properties: { query }, required: ["query"] }),
        tool("read", "Reads a file.\nPaths are absolute.", {
          type: "object",
          properties: { path: { type: "string" }, limit: { type: "number" }, offset: { type: "number" } },
        }),
        tool("write", "Writes a file.", { type: "object", properties: { path: { type: "string" } } }),
        tool("list", "Lists a folder.", { type: "object", properties: { path: { type: "string" } } }),
      ]
      const after = [
        tool("search", `${long} Begin every query with the year.`, {
          type: "object",
          properties: { query },
          required: ["query"],
        }),
        tool("read", "Reads a file.\nPaths are absolute.", {
          type: "object",
          properties: { path: { type: "string" }, offset: { type: "integer" }, whole: { type: "boolean" } },
        }),
        tool("write", "Puts text into a file.", { type: "object", properties: { path: { type: "string" } } }),
        tool("list", "Lists a folder.", {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        }),
      ]
      const text = SessionPromptStart.reminder({
        before: [],
        after: [],
        prompt: false,
        told: before,
        now: after,
        tied: { tools: true },
      })!
      expect(text)
        .toBe(`This chat's system prompt and tool list stay as they were sent until it is compacted; these changes apply from now on:

The tool search changed; its calls follow its new definition from now on. In its description:
\`\`\`diff
+Begin every query with the year.
\`\`\`

The tool read changed; its calls follow its new definition from now on. Its input fields: new \`whole\`; gone \`limit\`; changed \`offset\`.

The tool write changed; its calls follow its new definition from now on. Its description is new.

The tool list changed; its calls follow its new definition from now on. Its input changed; its fields are the same.`)

      // The person's view shows it as it did: the whole description's diff, and the fields that came or went.
      const metadata = { promptStart: true, tools: SessionPromptStart.earlier(before, after, true) }
      const words = SessionPromptStart.reminder({
        before: [],
        after: [],
        prompt: false,
        told: before,
        now: after,
        tied: { tools: false },
      })!
      const whole = { promptStart: true, tools: SessionPromptStart.earlier(before, after) }
      expect(words).toContain(`Description: ${long} Begin every query with the year.\nInput: {`)
      expect(ChangeNotice.parse(text, { metadata })).toEqual(ChangeNotice.parse(words, { metadata: whole }))

      // Without that metadata it shows what the text says.
      const notice = ChangeNotice.parse(text)!
      expect(ChangeNotice.summary(notice)).toBe(
        "Prompt changed: tool search +1, tool read +1 −1, tool write, tool list",
      )
      expect(notice.other).toEqual([])
    }),
  )

  it.effect("an instruction file's update is the same text, which the shared parser reads back", () =>
    Effect.gen(function* () {
      const discovery = yield* InstructionDiscovery.Service
      yield* discovery.transform((editor) => editor.add(tools(fileBefore)))
      const initial = yield* readInitial(yield* discovery.load())
      yield* discovery.transform((editor) =>
        editor.update("/repo/tools/AGENTS.md", (current) => {
          current.content = fileAfter.join("\n")
        }),
      )
      const text = (yield* readUpdate(yield* discovery.load(), initial)).text
      expect(text).toBe(INSTRUCTIONS)

      const notice = ChangeNotice.parse(text)!
      expect(ChangeNotice.summary(notice, "/repo")).toBe("tools/AGENTS.md changed +2 −1")
      expect(
        ChangeNotice.visible(notice.changes[0]!, "medium").map((line) =>
          "text" in line ? `${line.type} ${line.text}` : line.type,
        ),
      ).toEqual([
        "removed Indent with tabs in this folder.",
        "added Indent with two spaces in this folder.",
        "added Wrap lines at 120.",
      ])
    }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([InstructionDiscovery.node, Bus.node])))),
  )
})
