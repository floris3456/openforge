import { Permission } from "@opencode/core/permission"
import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { CodeModePins } from "@opencode/core/codemode/pins"
import { Tool } from "@opencode/core/tool"
import { Flag } from "@opencode/core/flag"
import { Agent } from "@opencode/core/agent"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Document, Info } from "@opencode/schema/config"
import { Context, Effect, Layer, Schema } from "effect"
import type { Info as ToolInfo } from "@opencode/schema/tool"
import { it } from "./lib/effect"
import { readInitial, readUpdate } from "./lib/instructions"
import { codeModeListed, toolIdentity } from "./lib/tool"

// A registry, beside a config the test holds: its pins reach a snapshot as the session's context passes them
// (`configPins`), so no config on this machine decides what a catalog pins.
const toolNode = (entries: Parameters<typeof Config.testLayer>[0] = []) =>
  Layer.merge(
    Config.testLayer(entries),
    AppNodeBuilder.build(Tool.node, [
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ]),
  )
const configPins = Effect.gen(function* () {
  const config = yield* Config.Service
  return CodeModePins.merged(yield* config.entries())
})
const fullToolNode = toolNode().pipe(Layer.provide(Layer.succeed(Flag.Overrides, "full_codemode")))

describe("CodeMode", () => {
  it.effect("owns registrations, execute, and catalog materialization", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* tools.transform((editor) => {
        editor.namespace({ name: "empty", description: "No tools registered yet" })
        editor.add({
          name: "echo",
          description: "Echo text",
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.String,
          options: { codemode: { pinned: true } },
          execute: ({ text }) => Effect.succeed({ output: text }),
        })
      })

      const snapshot = yield* tools.snapshot()
      expect(snapshot.definitions.some((tool) => tool.name === "execute")).toBe(true)
      expect(snapshot.codeModeCatalog).toStrictEqual({
        tools: [
          {
            type: "tool",
            name: "echo",
            description: "Echo text",
            signature: "tools.echo({\n  text: string,\n}): Promise<string>",
            pinned: true,
            order: 0,
          },
          {
            type: "namespace",
            name: "empty",
            description: "No tools registered yet",
            tools: [],
          },
        ],
      })
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  it.effect("never hands a stop to a nested call, so its error cannot replace the execute call's result", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* tools.transform((editor) => {
        editor.add({
          name: "stoppable",
          description: "Stops on cancel",
          input: Schema.Struct({}),
          output: Schema.String,
          execute: (_input, context) =>
            context.cancel
              ? context.cancel.pipe(Effect.andThen(Effect.fail(new Tool.Error({ message: "nested stopped" }))))
              : Effect.succeed({ output: "ran" }),
        })
      })
      const snapshot = yield* tools.snapshot()
      const result = yield* snapshot.execute({
        sessionID: Session.ID.make("ses_codemode_cancel"),
        agent: Agent.ID.make("build"),
        messageID: SessionMessage.ID.create(),
        call: {
          type: "tool-call",
          id: "call-execute",
          name: "execute",
          input: { code: "return await tools.stoppable({})" },
        },
        // Already stopped: the execute call itself does not wait for it.
        cancel: Effect.void,
      })
      expect(JSON.stringify(result.content)).toContain("ran")
      expect(JSON.stringify(result.content)).not.toContain("nested stopped")
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  it.effect("renders Effect numbers in built-in tool signatures as number", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      const ref = Schema.String.annotate({ identifier: "Ref", description: "Element ref" })
      const sentinel = Schema.Literals(["NaN", "Infinity", "-Infinity"])
      const Measure = {
        name: "measure",
        description: "Measure",
        input: Schema.Struct({ ref, amount: Schema.Number, sentinel }),
        output: Schema.Struct({ exit: Schema.optionalKey(Schema.Number), sentinel }),
        execute: () => Effect.succeed({ output: { exit: 0, sentinel: "NaN" as const } }),
      } satisfies ToolInfo<any, any>
      yield* tools.transform((editor) => {
        editor.add(Measure)
        editor.add({ ...Measure, name: "direct", options: { codemode: false } })
      })

      const snapshot = yield* tools.snapshot()
      expect(snapshot.codeModeCatalog?.tools).toEqual([
        {
          type: "tool",
          name: "measure",
          description: "Measure",
          signature: [
            "tools.measure({",
            "  /** Element ref */",
            "  ref: string,",
            "  amount: number,",
            '  sentinel: "NaN" | "Infinity" | "-Infinity",',
            "}): Promise<{",
            "  exit?: number,",
            '  sentinel: "NaN" | "Infinity" | "-Infinity",',
            "}>",
          ].join("\n"),
          pinned: false,
          order: 0,
        },
      ])
      // Provider definitions keep Effect's plain JSON Schema encoding.
      const direct = JSON.stringify(snapshot.definitions.find((tool) => tool.name === "direct"))
      expect(direct).toContain('{"anyOf":[{"type":"number"},{"type":"string","enum":["Infinity","-Infinity","NaN"]}]}')
      expect(direct).not.toContain("$ref")
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  it.effect("runs a direct call of a top-level Code Mode tool; a namespaced one stays unknown", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      const tool = (name: string, options?: Tool.Options): ToolInfo<any, any> => ({
        name,
        description: name,
        input: Schema.Struct({}),
        output: Schema.String,
        execute: () => Effect.succeed({ output: `${name} answered` }),
        ...(options === undefined ? {} : { options }),
      })
      yield* tools.transform((editor) => {
        editor.add(tool("task"))
        editor.add(tool("query-docs", { namespace: "context7" }))
      })
      const snapshot = yield* tools.snapshot()
      expect(snapshot.definitions.map((item) => item.name)).toEqual(["execute"])
      const call = (name: string) =>
        snapshot.execute({
          sessionID: Session.ID.make("ses_codemode_direct"),
          ...toolIdentity,
          call: { type: "tool-call", id: `call-${name}`, name, input: {} },
          definitions: new Map(),
        })
      expect((yield* call("task")).content).toEqual([{ type: "text", text: "task answered" }])
      for (const name of ["query-docs", "context7_query-docs"]) {
        const refused = yield* call(name).pipe(Effect.flip)
        expect(refused.message).toContain(`No tool named "${name}"`)
      }
      // Wholly denied by the rules in force: denied.
      const denied = yield* tools.snapshot(
        Permission.Policy.fromRules([{ action: "task", resource: "*", effect: "deny" }]),
      )
      const refused = yield* denied
        .execute({
          sessionID: Session.ID.make("ses_codemode_direct"),
          ...toolIdentity,
          call: { type: "tool-call", id: "call-denied", name: "task", input: {} },
          definitions: new Map(),
        })
        .pipe(Effect.flip)
      // openforge: the refusal says the rule and that the agent may not use the tool (the workspace's task apwm0ahjafbz).
      expect(refused.message).toBe(
        "Permission denied: task. The rule `task *: deny` refuses it. This agent may not use task at all: don't retry it.",
      )
      const told = yield* tools.snapshot(
        Permission.Policy.fromRules([{ action: "task", resource: "*", effect: "deny", message: "Ask the lead." }]),
      )
      expect(
        yield* told
          .execute({
            sessionID: Session.ID.make("ses_codemode_direct"),
            ...toolIdentity,
            call: { type: "tool-call", id: "call-denied-told", name: "task", input: {} },
            definitions: new Map(),
          })
          .pipe(Effect.flip),
      ).toMatchObject({ message: `${refused.message} Ask the lead.` })
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )
})

// `codemode.pinned` (workspace spec `docs/specs/codemode-pinning.md`): the person's config says whether a tool is
// always listed, by its catalog path or its namespace's `*`, and it wins over the tool's own registration.
describe("CodeMode pins", () => {
  /** One config document per map, from lowest to highest priority. */
  const pinned = (...maps: Array<Record<string, boolean>>) =>
    maps.map((pins) => new Document({ type: "document", info: new Info({ codemode: { pinned: pins } }) }))
  /** The listed entries when no budget is left: only the pinned ones are shown. */
  const listed = (catalog: CodeModeCatalog.Inventory | undefined) => codeModeListed(catalog!, { whole: 0 }).toSorted()
  const tool = (name: string, options?: Tool.Options): ToolInfo<any, any> => ({
    name,
    description: `${name} does something`,
    input: Schema.Struct({}),
    execute: () => Effect.succeed({ output: name }),
    ...(options === undefined ? {} : { options }),
  })
  const register = (tools: Tool.Interface) =>
    tools.transform((editor) => {
      editor.add(tool("web_search"))
      editor.add(tool("resolve-library-id", { namespace: "context7", codemode: true }))
      editor.add(tool("query-docs", { namespace: "context7", codemode: true }))
      // A tool pinned by its registration, as `console_watch`'s is.
      editor.add(tool("worktree_list", { namespace: "openforge", codemode: true, pinned: true }))
    })

  it.effect("lists a tool its config names, and every tool of a namespace it names with `*`", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      expect(listed((yield* tools.snapshot(undefined, { pins: yield* configPins })).codeModeCatalog)).toEqual([
        "context7.query-docs",
        "context7.resolve-library-id",
        "openforge.worktree_list",
        "web_search",
      ])
    }).pipe(Effect.scoped, Effect.provide(toolNode(pinned({ web_search: true, "context7.*": true })))),
  )

  it.effect("unpins openforge's own pinned tool when the config says false", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      const catalog = (yield* tools.snapshot(undefined, { pins: yield* configPins })).codeModeCatalog!
      // Nothing is pinned, though `openforge.worktree_list` is by its registration; a budget that fits it shows it.
      expect(listed(catalog)).toEqual([])
      expect(codeModeListed(catalog)).toContain("openforge.worktree_list")
    }).pipe(Effect.scoped, Effect.provide(toolNode(pinned({ "openforge.worktree_list": false })))),
  )

  it.effect("merges every document's pins, a later document's value winning per tool", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      // The person's pins stay, the project's add theirs and unpin openforge's exact path over the person's `openforge.*`.
      expect(listed((yield* tools.snapshot(undefined, { pins: yield* configPins })).codeModeCatalog)).toEqual([
        "context7.query-docs",
        "context7.resolve-library-id",
        "web_search",
      ])
    }).pipe(
      Effect.scoped,
      Effect.provide(
        toolNode(
          pinned({ web_search: true, "openforge.*": true }, { "context7.*": true, "openforge.worktree_list": false }),
        ),
      ),
    ),
  )

  it.effect("reaches the catalog the registry keeps by identity when the config changes", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      expect(listed((yield* tools.snapshot(undefined, { pins: yield* configPins })).codeModeCatalog)).toEqual([
        "openforge.worktree_list",
      ])
      const config = yield* Config.Test
      yield* config.setEntries(pinned({ web_search: true }))
      expect(listed((yield* tools.snapshot(undefined, { pins: yield* configPins })).codeModeCatalog)).toEqual([
        "openforge.worktree_list",
        "web_search",
      ])
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )
})

// openforge (the workspace's task apwm0ahjafbz): a rarely used tool is listed by its namespace's line only, its
// signature through search; a guessed call is told the signature, and finding or calling the tool leaves the catalog's
// bytes as they were (prompts are byte-stable for the provider's prompt cache).
describe("CodeMode: a tool the catalog does not list", () => {
  const register = (tools: Tool.Interface) =>
    tools.transform((editor) => {
      editor.namespace({ name: "openforge", description: "Tools for managing openforge itself" })
      editor.add({
        name: "worktree_create",
        description: "Create a named worktree. Returns its directory.",
        input: Schema.Struct({ name: Schema.String }),
        output: Schema.Struct({ directory: Schema.String }),
        options: { namespace: "openforge" },
        execute: ({ name }) => Effect.succeed({ output: { directory: `/worktrees/${name}` } }),
      })
      // More tools than the catalog lists whole.
      for (const index of Array.from({ length: 80 }, (_, item) => item))
        editor.add({
          name: `tool${index}`,
          description: `Another tool ${index}`,
          input: Schema.Struct({ q: Schema.String }),
          output: Schema.String,
          options: { namespace: "bulk" },
          execute: () => Effect.succeed({ output: "" }),
        })
    })
  const signature = "tools.openforge.worktree_create({\n  name: string,\n}): Promise<{\n  directory: string,\n}>"
  const run = (snapshot: Tool.Snapshot, code: string) =>
    snapshot
      .execute({
        sessionID: Session.ID.make("ses_codemode_rare"),
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${code.length}`, name: "execute", input: { code } },
      })
      .pipe(
        Effect.map((result) => result.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")),
      )

  it.effect("finds its signature through search, and calls it", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      const snapshot = yield* tools.snapshot()
      const instructions = CodeModeInstructions.render(CodeModeCatalog.build(snapshot.codeModeCatalog!))
      // openforge: since v2.6.7 a group's line has no count of its tools: a tool more or less leaves a chat's start as
      // it was.
      expect(instructions).toContain("- openforge // Tools for managing openforge itself")
      expect(instructions).not.toContain("tools.openforge.worktree_create(")
      expect(JSON.parse(yield* run(snapshot, 'return (await search("create a worktree")).items[0]'))).toEqual({
        path: "tools.openforge.worktree_create",
        description: "Create a named worktree. Returns its directory.",
        signature,
      })
      expect(yield* run(snapshot, 'return await tools.openforge.worktree_create({ name: "trim" })')).toContain(
        "/worktrees/trim",
      )
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  it.effect("tells a guessed call the signature it needs", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      const answer = yield* run(
        yield* tools.snapshot(),
        'return await tools.openforge.worktree_create({ title: "trim" })',
      )
      // openforge: since v2.6.7 a refused call names the input the tool takes, no longer the call to write: a program
      // needs just that.
      expect(answer).toContain("Expected input: { name: string }")
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  // 7 to 10 Dec 2026: `image.show({ path })` dropped the path and listed the chat's images, whose first line was read as
  // the picture asked for.
  it.effect("refuses a field the tool doesn't have in one line, and runs nothing", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      const ran: unknown[] = []
      const raw = { type: "object" as const, properties: { q: { type: "string" as const } }, required: ["q"] }
      yield* tools.transform((editor) => {
        editor.add({
          name: "effect",
          description: "An Effect schema",
          input: Schema.Struct({
            q: Schema.optionalKey(Schema.String),
            box: Schema.optionalKey(Schema.Struct({ x: Schema.Int })),
          }),
          options: { namespace: "fields" },
          execute: (input) => Effect.sync(() => ({ content: `ran ${ran.push(input)}` })),
        })
        for (const [name, input] of Object.entries({ closed: { ...raw, additionalProperties: false }, open: raw }))
          editor.add({
            name,
            description: "A JSON Schema, as an MCP server's",
            input,
            options: { namespace: "fields" },
            execute: (input) => Effect.sync(() => ({ content: `ran ${ran.push(input)}` })),
          })
        editor.add({
          name: "none",
          description: "Takes nothing",
          input: Schema.Struct({}),
          options: { namespace: "fields" },
          execute: (input) => Effect.sync(() => ({ content: `ran ${ran.push(input)}` })),
        })
      })
      const snapshot = yield* tools.snapshot()
      const said = (call: string) =>
        run(snapshot, `try { return await tools.fields.${call} } catch (error) { return error.message }`)
      expect(yield* said('effect({ q: "a", path: "/x.png" })')).toBe(
        "fields_effect did not run: it has no field `path`. Its fields are `q` and `box`.",
      )
      expect(yield* said('closed({ q: "a", path: "/x.png", zoom: 1 })')).toBe(
        "fields_closed did not run: it has no fields `path` and `zoom`. Its only field is `q`.",
      )
      expect(yield* said('none({ path: "/x.png" })')).toBe("fields_none did not run: it takes no fields, not `path`.")
      // A field of a field, and one beside another fault, are told with the signature.
      const nested = yield* said("effect({ box: { x: 1, scale: 2 } })")
      expect(nested).toContain("- box.scale: Unknown field")
      // openforge: since v2.6.7 by the input the tool takes, where ours wrote out the call: a program needs just that.
      expect(nested).toContain("Expected input: { q?: string; box?: { x: number } }")
      expect(ran).toEqual([])
      // A schema that takes any field gets them all, and a field left undefined is no field.
      expect(yield* said('open({ q: "a", path: "/x.png" })')).toBe("ran 1")
      expect(yield* said('effect({ q: "a", path: undefined })')).toBe("ran 2")
      expect(ran).toEqual([{ q: "a", path: "/x.png" }, { q: "a" }])
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  it.effect("refuses a field search doesn't have", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      const answer = yield* run(
        yield* tools.snapshot(),
        'try { return (await search({ q: "worktree" })).items.length } catch (error) { return error.message }',
      )
      expect(answer).toContain("q")
      expect(answer).toMatch(/excess|unknown/i)
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  it.effect("keeps the catalog's bytes once the tool is found and called", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* register(tools)
      const before = yield* tools.snapshot()
      const initial = yield* readInitial(CodeModeInstructions.make(before.codeModeCatalog))
      yield* run(before, 'await search("worktree"); return await tools.openforge.worktree_create({ name: "trim" })')
      const after = yield* tools.snapshot()
      const update = yield* readUpdate(CodeModeInstructions.make(after.codeModeCatalog), initial)
      expect(update.changed).toBe(false)
      expect(update.text).toBe("")
      expect((yield* readInitial(CodeModeInstructions.make(after.codeModeCatalog))).text).toBe(initial.text)
    }).pipe(Effect.scoped, Effect.provide(toolNode())),
  )

  it.effect("binds input blocks as raw strings and keeps the program's line numbers", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* tools.transform((editor) => {
        editor.add({
          name: "echo",
          description: "Echo text",
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.String,
          execute: ({ text }) => Effect.succeed({ output: text }),
        })
      })
      // Input blocks are a full Code Mode feature, which needs the session's services; the program here uses none.
      const full = yield* tools.snapshot(undefined, {
        mode: { full: true, agents: false },
        services: Context.empty() as never,
      })
      const run = (code: string, snapshot = full) =>
        snapshot
          .execute({
            sessionID: Session.ID.make("ses_codemode_inputs"),
            agent: Agent.ID.make("build"),
            messageID: SessionMessage.ID.create(),
            call: { type: "tool-call", id: "call-execute", name: "execute", input: { code } },
          })
          .pipe(
            Effect.map((result) =>
              typeof result.content === "string"
                ? result.content
                : result.content?.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
            ),
          )
      const body = ['`${name}` said "it\'s done" in C:\\temp \\${HOME}', "  cat <<EOF", "  x", "  EOF"].join("\n")
      // Blocks before the program, with blank lines between them, as the description asks.
      const program = [
        "",
        "// @input: note <<'END'",
        body,
        "END",
        "",
        "// @input: crlf <<'CR'\r",
        "a\r",
        "b\r",
        "CR\r",
        "// @input: empty <<'X'",
        "X",
        "return { note: await tools.echo({ text: inputs.note }), crlf: inputs.crlf, empty: inputs.empty }",
      ].join("\n")
      expect(yield* run(program)).toBe(JSON.stringify({ note: body, crlf: "a\r\nb", empty: "" }))
      // Blocks work without full Code Mode too; only the description is gated.
      expect(yield* run(program, yield* tools.snapshot())).toBe(
        JSON.stringify({ note: body, crlf: "a\r\nb", empty: "" }),
      )
      expect(yield* run(["// @input: note <<'EOF'", "a", "b", "EOF", "const x = ;"].join("\n"))).toContain(
        "\n    at <program>:5:",
      )
      // Spacing and the tag's quotes are lenient, as in shell heredocs.
      expect(
        yield* run(
          [
            '// @input: double <<"EOF"',
            "d",
            "EOF",
            "// @input: bare <<EOF",
            "b",
            "EOF",
            "  // @input: indented <<'EOF'",
            "i",
            "EOF",
            "//@input:tight<<'EOF'",
            "t",
            "EOF",
            "return [inputs.double, inputs.bare, inputs.indented, inputs.tight].join()",
          ].join("\n"),
        ),
      ).toBe("d,b,i,t")
      // A block after program code is still a block.
      expect(
        yield* run(
          ["const before = 1", "// @input: late <<'EOF'", "late `x` ${y}", "EOF", "return inputs.late"].join("\n"),
        ),
      ).toBe("late `x` ${y}")
      // A program that fails to parse keeps its error, with a hint when a line equals a block's tag.
      expect(
        yield* run(["// @input: script <<'EOF'", "cat <<EOF", "hi", "EOF", "echo done", "EOF", "return 1"].join("\n")),
      ).toBe(
        "SyntaxError: Unexpected identifier 'done'. Code must be plain JavaScript written as a program body. Line 6 equals the tag of the input block opened at line 1; if the block ended early before line 6, pick a tag the text doesn't contain.\n    at <program>:5:6\n\n  4 | \n> 5 | echo done\n    |      ^",
      )
      expect(
        yield* run(["// @input: x <<'EOF'", "1", "EOF", "const t = `", "EOF", "`", "const y = ;"].join("\n")),
      ).toContain("\n    at <program>:7:11\n\n  6 | `\n> 7 | const y = ;\n")
      // A program that parses never has a collision.
      expect(
        yield* run(["// @input: x <<'result'", "1", "result", "const result = inputs.x", "result"].join("\n")),
      ).toBe("1")
      expect(
        yield* run(
          ["// @input: x <<'EOF'", "1", "EOF", "const after = `", "EOF", "`", "return inputs.x + after"].join("\n"),
        ),
      ).toBe("1\nEOF\n")
      // After program code, an opener without a closing line is a plain comment.
      expect(yield* run(["const x = 1", "// @input: note <<'EOF'", "return x"].join("\n"))).toBe("1")
      expect(yield* run(["// @input: note <<'EOF'", "a"].join("\n"))).toBe(
        'SyntaxError: input block "note" has no closing EOF line\n    at <program>:1:1',
      )
      expect(
        yield* run(["// @input: a <<'X'", "1", "X", "// @input: a <<'Y'", "2", "Y", "return inputs.a"].join("\n")),
      ).toBe('SyntaxError: duplicate input block name "a"\n    at <program>:4:1')
      expect(yield* run("const inputs = 2\nreturn inputs")).toBe("2")
      expect(yield* run(["// @input: __proto__ <<'X'", "p", "X", "return inputs.__proto__"].join("\n"))).toBe("p")
      expect(
        yield* run(
          ["// @input: __proto__ <<'X'", "1", "X", "// @input: __proto__ <<'Y'", "2", "Y", "return 1"].join("\n"),
        ),
      ).toBe('SyntaxError: duplicate input block name "__proto__"\n    at <program>:4:1')
    }).pipe(Effect.scoped, Effect.provide(fullToolNode)),
  )
})
