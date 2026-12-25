import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Plugin } from "@opencode/core/plugin"
import { ToolInputRepairPlugin } from "@opencode/core/plugin/tool-input-repair"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Tool } from "@opencode/core/tool"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const identity = {
  sessionID: Session.ID.make("ses_repair"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_repair"),
}

it.effect("repairs tool input before validating its original schema", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([
      { ...ToolInputRepairPlugin.Plugin, revision: "1" },
      {
        id: "repairable-tool",
        revision: "1",
        effect: (ctx) =>
          ctx.tool.transform((draft) =>
            draft.add({
              name: "repairable",
              options: { codemode: false },
              description: "Repairable",
              input: Schema.Struct({ count: Schema.Int, enabled: Schema.Boolean }),
              execute: (input) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "ok" })),
            }),
          ),
      },
    ])
    const snapshot = yield* registry.snapshot()
    yield* snapshot.execute({
      ...identity,
      call: {
        type: "tool-call",
        id: "call-repair",
        name: "repairable",
        input: '{"count":"2","enabled":"true","extra":true}',
      },
    })
    expect(executed).toEqual([{ count: 2, enabled: true }])

    yield* registry.transform((draft) => {
      draft.update("repairable", (tool) => {
        tool.input = Schema.Struct({ count: Schema.Boolean, enabled: Schema.Boolean })
      })
    })
    const updated = yield* registry.snapshot()
    yield* updated.execute({
      ...identity,
      call: {
        type: "tool-call",
        id: "call-updated",
        name: "repairable",
        input: { count: "false", enabled: "true" },
      },
    })
    expect(executed).toEqual([
      { count: 2, enabled: true },
      { count: false, enabled: true },
    ])

    yield* registry.transform((draft) => draft.remove("repairable"))
    const removed = yield* registry.snapshot()
    expect(
      (yield* removed
        .execute({
          ...identity,
          call: { type: "tool-call", id: "call-removed", name: "repairable", input: {} },
        })
        .pipe(Effect.flip)).message,
    ).toBe('No tool named "repairable" is currently available. Please use a tool from the available tool list.')
  }),
)

it.effect("runs a call to another harness's tool name as the matching Code Mode tool", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([
      { ...ToolInputRepairPlugin.Plugin, revision: "1" },
      {
        id: "shell-tool",
        revision: "1",
        effect: (ctx) =>
          ctx.tool.transform((draft) =>
            draft.add({
              name: "shell",
              description: "Shell",
              input: Schema.Struct({ command: Schema.String, timeout: Schema.optionalKey(Schema.Int) }),
              execute: (input) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "done" })),
            }),
          ),
      },
    ])
    // shell is only offered inside Code Mode, so the renamed call runs as the program that calls it.
    const snapshot = yield* registry.snapshot()
    const result = yield* snapshot.execute({
      ...identity,
      call: { type: "tool-call", id: "call-bash", name: "bash", input: { command: "ls", timeout: "5000" } },
    })
    expect(executed).toEqual([{ command: "ls", timeout: 5000 }])
    expect(result.content[0]).toEqual({
      type: "text",
      text: '<tool-repair>\nThere is no "bash" tool, so this ran inside execute as tools.shell(input). Call it there next time.\n</tool-repair>',
    })
  }),
)

it.effect("runs a call to another harness's tool name as the matching tool and says so", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([
      { ...ToolInputRepairPlugin.Plugin, revision: "1" },
      {
        id: "shell-tool",
        revision: "1",
        effect: (ctx) =>
          ctx.tool.transform((draft) =>
            draft.add({
              name: "shell",
              options: { codemode: false },
              description: "Shell",
              input: Schema.Struct({ command: Schema.String, timeout: Schema.optionalKey(Schema.Int) }),
              execute: (input) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "done" })),
            }),
          ),
      },
    ])
    const snapshot = yield* registry.snapshot()
    const result = yield* snapshot.execute({
      ...identity,
      call: { type: "tool-call", id: "call-bash", name: "bash", input: { command: "ls", timeout: "5000" } },
    })
    expect(executed).toEqual([{ command: "ls", timeout: 5000 }])
    expect(result.content).toEqual([
      {
        type: "text",
        text: '<tool-repair>\nThere is no "bash" tool, so this ran as "shell". Call "shell" next time.\n</tool-repair>',
      },
      { type: "text", text: "done" },
    ])

    const direct = yield* snapshot.execute({
      ...identity,
      call: { type: "tool-call", id: "call-shell", name: "shell", input: { command: "pwd" } },
    })
    expect(direct.content).toEqual([{ type: "text", text: "done" }])

    // A call rejected before it runs leaves no note behind for a later call with the same ID.
    yield* snapshot
      .execute({
        ...identity,
        call: { type: "tool-call", id: "call-reused", name: "bash", input: { command: "ls" } },
        definitions: new Map(),
      })
      .pipe(Effect.flip)
    const reused = yield* snapshot.execute({
      ...identity,
      call: { type: "tool-call", id: "call-reused", name: "shell", input: { command: "pwd" } },
    })
    expect(reused.content).toEqual([{ type: "text", text: "done" }])
  }),
)

it.effect("runs a top-level call to a Code Mode tool and says to call it inside execute", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    yield* plugins.activate([
      { ...ToolInputRepairPlugin.Plugin, revision: "1" },
      {
        id: "acme-tools",
        revision: "1",
        effect: (ctx) =>
          ctx.tool.transform((draft) => {
            draft.add({
              name: "echo",
              options: { namespace: "acme" },
              description: "Echo",
              input: Schema.Struct({ text: Schema.String }),
              execute: ({ text }) => Effect.succeed({ content: text }),
            })
            draft.add({
              name: "fails",
              options: { namespace: "acme" },
              description: "Fails",
              input: Schema.Struct({}),
              execute: () =>
                Effect.fail(
                  new Tool.Error({ message: "Command failed", error: new Error("boom"), metadata: { exitCode: 1 } }),
                ),
            })
          }),
      },
    ])
    const snapshot = yield* registry.snapshot()
    const note = (path: string) =>
      `<tool-repair>\nacme.${path} is a Code Mode tool, so this ran inside execute as tools.acme.${path}(input). Call it there next time.\n</tool-repair>`
    const result = yield* snapshot.execute({
      ...identity,
      call: { type: "tool-call", id: "call-echo", name: "acme.echo", input: { text: "hi" } },
    })
    expect(result.content[0]).toEqual({ type: "text", text: note("echo") })
    // A failing program fails the call, with the note first.
    const failed = yield* snapshot
      .execute({ ...identity, call: { type: "tool-call", id: "call-fails", name: "acme.fails", input: {} } })
      .pipe(Effect.flip)
    expect(failed.message.startsWith(note("fails"))).toBe(true)
    expect(toSessionError(failed).message).toBe(`${note("fails")}\n\nboom`)
    expect(failed.metadata).toEqual({ exitCode: 1 })
  }),
)

it.effect("repairs namespaced inner tool input called from Code Mode", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([{ ...ToolInputRepairPlugin.Plugin, revision: "1" }])
    yield* registry.transform((draft) =>
      draft.add({
        name: "count",
        options: { namespace: "example" },
        description: "Record a count",
        input: Schema.Struct({ count: Schema.Int }),
        execute: (input) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "ok" })),
      }),
    )

    const snapshot = yield* registry.snapshot()
    yield* snapshot.execute({
      ...identity,
      call: {
        type: "tool-call",
        id: "call-codemode-repair",
        name: "execute",
        input: { code: 'return await tools.example.count({ count: "3" })' },
      },
    })
    expect(executed).toEqual([{ count: 3 }])
  }),
)

it.effect("repairs nested Code Mode calls against the Code Mode input schema", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([{ ...ToolInputRepairPlugin.Plugin, revision: "1" }])
    yield* registry.transform((draft) =>
      draft.add({
        name: "inspect",
        description: "Inspect",
        input: Schema.Struct({ count: Schema.Int }),
        options: {
          codemode: {
            input: Schema.Struct({ count: Schema.Int, detail: Schema.optionalKey(Schema.Boolean) }),
          },
        },
        execute: (input) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "ok" })),
      }),
    )

    const inCodeMode = yield* registry.snapshot()
    yield* inCodeMode.execute({
      ...identity,
      call: {
        type: "tool-call",
        id: "call-codemode-dynamic",
        name: "execute",
        input: { code: 'return await tools.inspect({ count: "3", detail: "true" })' },
      },
    })
    const direct = yield* registry.snapshot(undefined, { tools: { direct: new Set(["inspect"]) } })
    yield* direct.execute({
      ...identity,
      call: {
        type: "tool-call",
        id: "call-direct-dynamic",
        name: "inspect",
        input: { count: "4", detail: true },
      },
    })
    expect(executed).toEqual([{ count: 3, detail: true }, { count: 4 }])
  }),
)

it.effect("repairs a top-level call to a Code Mode tool against its Code Mode input schema", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([{ ...ToolInputRepairPlugin.Plugin, revision: "1" }])
    yield* registry.transform((draft) =>
      draft.add({
        name: "inspect",
        description: "Inspect",
        input: Schema.Struct({ count: Schema.Int }),
        options: {
          codemode: {
            input: Schema.Struct({ count: Schema.Int, detail: Schema.optionalKey(Schema.Boolean) }),
          },
        },
        execute: (input) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "ok" })),
      }),
    )

    const snapshot = yield* registry.snapshot()
    yield* snapshot.execute({
      ...identity,
      call: {
        type: "tool-call",
        id: "call-top-level-codemode-repair",
        name: "inspect",
        input: { count: "3", detail: "true", extra: true },
      },
    })
    expect(executed).toEqual([{ count: 3, detail: true }])
  }),
)

// openforge: a program's call says what it wants; a field left out without a word made it do something else.
it.effect("leaves a field the tool doesn't have in a program's call for the refusal, and repairs the rest", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([{ ...ToolInputRepairPlugin.Plugin, revision: "1" }])
    const record = (input: unknown) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "ok" }))
    yield* registry.transform((draft) => {
      draft.add({
        name: "crop",
        options: { namespace: "example" },
        description: "Crop",
        input: Schema.Struct({
          count: Schema.Int,
          note: Schema.optionalKey(Schema.String),
          box: Schema.optionalKey(Schema.Struct({ x: Schema.Int })),
          marks: Schema.optionalKey(Schema.Array(Schema.Struct({ y: Schema.Int }))),
        }),
        execute: record,
      })
      draft.add({
        name: "closed",
        options: { namespace: "example" },
        description: "A JSON Schema, as an MCP server's",
        input: { type: "object", properties: { count: { type: "integer" } }, additionalProperties: false },
        execute: record,
      })
      draft.add({
        name: "none",
        options: { namespace: "example" },
        description: "Takes nothing",
        input: Schema.Struct({}),
        execute: record,
      })
      draft.add({
        name: "place",
        description: "A field only its direct form has",
        input: Schema.Struct({ command: Schema.String, background: Schema.optionalKey(Schema.Boolean) }),
        options: { codemode: { input: Schema.Struct({ command: Schema.String }) } },
        execute: record,
      })
    })
    const snapshot = yield* registry.snapshot()
    const said = (call: string) =>
      snapshot
        .execute({
          ...identity,
          call: {
            type: "tool-call",
            id: "call-unknown-field",
            name: "execute",
            input: { code: `try { return await tools.${call} } catch (error) { return error.message }` },
          },
        })
        .pipe(Effect.map((result) => (result.content[0]?.type === "text" ? result.content[0].text : "")))

    const crop = "Its fields are `count`, `note`, `box` and `marks`."
    expect(yield* said("example.crop({ count: 1, scale: 2 })")).toBe(
      `example_crop did not run: it has no field \`scale\`. ${crop}`,
    )
    expect(yield* said('example.crop({ count: "1", note: null, box: \'{"x":"2"}\', scale: 2, turn: null })')).toBe(
      `example_crop did not run: it has no fields \`scale\` and \`turn\`. ${crop}`,
    )
    expect(yield* said('example.closed({ count: "1", scale: 2 })')).toBe(
      "example_closed did not run: it has no field `scale`. Its only field is `count`.",
    )
    expect(yield* said("example.none({ scale: 2 })")).toBe("example_none did not run: it takes no fields, not `scale`.")
    expect(yield* said('place({ command: "ls", background: true })')).toBe(
      "place did not run: it has no field `background`. Its only field is `command`.",
    )
    // A field of a field is refused as well, told with its path and the signature.
    for (const [call, at] of [
      ['example.crop({ count: "1", box: { x: "2", scale: 2 } })', "box.scale"],
      ["example.crop({ count: 1, marks: [{ y: 1 }, { y: 2, scale: 2 }] })", "marks[1].scale"],
    ] as const) {
      const nested = yield* said(call)
      expect(nested).toContain(`- ${at}: Unknown field`)
      // openforge: since v2.6.7 by the input the tool takes, where ours wrote out the call: a program needs just that.
      expect(nested).toContain("Expected input: { count: number;")
    }
    expect(executed).toEqual([])

    expect(
      yield* said('example.crop({ count: "1", note: null, box: \'{"x":"2"}\', marks: { y: "3" }, scale: undefined })'),
    ).toBe("ok")
    expect(executed).toEqual([{ count: 1, box: { x: 2 }, marks: [{ y: 3 }] }])

    // The model's own call of such a tool, outside a program, still runs without the field.
    yield* snapshot.execute({
      ...identity,
      call: { type: "tool-call", id: "call-direct", name: "example.crop", input: { count: "4", scale: 2 } },
    })
    expect(executed.slice(1)).toEqual([{ count: 4 }])
  }),
)

it.effect("keeps undeclared keys when a required key is missing so the error shows them", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: unknown[] = []
    yield* plugins.activate([
      { ...ToolInputRepairPlugin.Plugin, revision: "1" },
      {
        id: "edit-tool",
        revision: "1",
        effect: (ctx) =>
          ctx.tool.transform((draft) =>
            draft.add({
              name: "edit",
              options: { codemode: false },
              description: "Edit",
              input: Schema.Struct({ path: Schema.String, oldString: Schema.String, newString: Schema.String }),
              execute: (input) => Effect.sync(() => executed.push(input)).pipe(Effect.as({ content: "ok" })),
            }),
          ),
      },
    ])
    const snapshot = yield* registry.snapshot()
    const failed = yield* snapshot
      .execute({
        ...identity,
        call: {
          type: "tool-call",
          id: "call-wrong-keys",
          name: "edit",
          input: { path: "a.ts", old_string: "a", new_string: "b" },
        },
      })
      .pipe(Effect.flip)
    expect(failed.message).toContain("oldString")
    expect(failed.message).toContain("old_string")
    expect(failed.message).toContain("new_string")

    yield* snapshot.execute({
      ...identity,
      call: {
        type: "tool-call",
        id: "call-extra-key",
        name: "edit",
        input: { path: "a.ts", oldString: "a", newString: "b", extra: true },
      },
    })
    expect(executed).toEqual([{ path: "a.ts", oldString: "a", newString: "b" }])
  }),
)
