import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Skill } from "@opencode/core/skill"
import { SkillParts } from "@opencode/core/skill/parts"
import { Config } from "@opencode/core/config"
import { Bus } from "@opencode/core/bus"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { Tool } from "@opencode/core/tool"
import { Image } from "@opencode/core/image"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { imagePassthrough } from "./lib/image"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { registerIntegrationPolicy, setOrganizationPolicy } from "./fixture/policy"

const skillToolNode = makeLocationNode({
  name: "test/skill-parts-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(SkillTool.Plugin)),
  deps: [Tool.node, FSUtil.node, Skill.node, Permission.node],
})

const sessionID = Session.ID.make("ses_skill_parts_test")

const CORE = "# Cards\n\nCheck every card in this order.\n\nRead section 0 first."
const READABLE =
  "---\ndescription: How a card reads aloud; load it for a card's text.\n---\n# Readable\n\nShort sentences."
const LAYOUT = "---\ndescription: |\n  Where each element goes,\n  and its margins.\n---\n# Layout\n\nCentered."

const layerWith = (permission: Layer.Layer<Permission.Service>) =>
  AppNodeBuilder.build(LayerNode.group([Tool.node, skillToolNode, Skill.node, Config.node, Bus.node]), [
    Config.node.replace(Config.testLayer()),
    Permission.node.replace(permission),
    Image.node.replace(imagePassthrough),
  ])

const call = (id: string, callID = `call-${id}`) =>
  Tool.Service.use((tools) =>
    executeTool(tools, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id: callID, name: "skill", input: { id } },
    }),
  )

const text = (result: { readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }> }) =>
  result.content?.map((part) => part.text ?? "").join("") ?? ""

/** A skill on disk: its SKILL.md, two parts and a script, as `card-check` is split. */
const diskSkill = (root: string) =>
  Effect.gen(function* () {
    const directory = path.join(root, "cards")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(directory, "parts"), { recursive: true })
      await fs.mkdir(path.join(directory, "scripts"), { recursive: true })
      await Promise.all([
        fs.writeFile(path.join(directory, "SKILL.md"), `---\nname: cards\ndescription: Check cards\n---\n${CORE}`),
        fs.writeFile(path.join(directory, "parts", "readable.md"), READABLE),
        fs.writeFile(path.join(directory, "parts", "layout.md"), LAYOUT),
        fs.writeFile(path.join(directory, "scripts", "check.sh"), "echo check"),
      ])
    })
    const info = Skill.Info.make({
      id: Skill.ID.make("cards"),
      name: Skill.Name.make("cards"),
      description: "Check cards",
      path: AbsolutePath.make(path.join(directory, "SKILL.md")),
      content: CORE,
    })
    const skills = yield* Skill.Service
    yield* skills.transform((editor) => editor.add(info))
    return { directory, info }
  })

const INDEX = [
  "<skill_parts>",
  'Its parts, each loaded on its own with the skill tool as "cards/<part>":',
  "- layout: Where each element goes, and its margins.",
  "- readable: How a card reads aloud; load it for a card's text.",
  "</skill_parts>",
]

describe("SkillParts", () => {
  it.live("a skill with parts loads its core and ends with the index of its parts in place of the file list", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const skill = yield* diskSkill(tmp.path)
          const result = yield* call("cards")
          expect(result).toMatchObject({
            status: "completed",
            metadata: { name: "cards", id: "cards", directory: skill.directory },
          })
          expect(text(result)).toBe(
            [
              '<skill_content name="cards">',
              "# Skill: cards",
              "",
              CORE,
              "",
              `Base directory for this skill: ${skill.directory}`,
              "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
              "",
              ...INDEX,
              "</skill_content>",
            ].join("\n"),
          )
        }).pipe(Effect.provide(layerWith(permissionLayer({ assert: () => Effect.void })))),
      ),
    ),
  )

  it.live("<skill>/<part> loads that part alone, under the skill's permission", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) => {
        const asked: Permission.AssertInput[] = []
        return Effect.gen(function* () {
          const skill = yield* diskSkill(tmp.path)
          const result = yield* call("cards/readable")
          expect(result).toMatchObject({
            status: "completed",
            metadata: { name: "cards", id: "cards", part: "readable", directory: skill.directory },
          })
          expect(text(result)).toBe(
            [
              '<skill_content name="cards/readable">',
              "# Skill: cards, part readable",
              "",
              "# Readable\n\nShort sentences.",
              "",
              `Base directory for this skill: ${skill.directory}`,
              "</skill_content>",
            ].join("\n"),
          )
          expect(asked).toMatchObject([{ sessionID, action: "skill", resources: ["cards"], save: ["cards"] }])
        }).pipe(
          Effect.provide(layerWith(permissionLayer({ assert: (input) => Effect.sync(() => void asked.push(input)) }))),
        )
      }),
    ),
  )

  it.live("an unknown part answers with the index, and a skill without parts says it has none", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* diskSkill(tmp.path)
          expect(yield* call("cards/missing")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: [
                'Skill cards has no part "missing". Its parts, each loaded as "cards/<part>":',
                "- layout: Where each element goes, and its margins.",
                "- readable: How a card reads aloud; load it for a card's text.",
              ].join("\n"),
            },
          })
          const flat = path.join(tmp.path, "plain", "SKILL.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(flat), { recursive: true })
            await fs.writeFile(flat, "Plain")
          })
          const skills = yield* Skill.Service
          const plain = Skill.Info.make({
            id: Skill.ID.make("plain"),
            name: Skill.Name.make("plain"),
            path: AbsolutePath.make(flat),
            content: "Plain",
          })
          yield* skills.transform((editor) => editor.add(plain))
          expect(yield* call("plain/readable")).toEqual({
            status: "error",
            error: { type: "tool.execution", message: 'Skill plain has no parts; load it whole as "plain".' },
          })
          // A skill without parts loads as it always did.
          expect(text(yield* call("plain"))).toBe(Skill.toModelOutput(plain, []))
        }).pipe(Effect.provide(layerWith(permissionLayer({ assert: () => Effect.void })))),
      ),
    ),
  )

  it.effect("a registry skill's parts load from its files", () =>
    Effect.gen(function* () {
      const skills = yield* Skill.Service
      const info = Skill.Info.make({
        id: Skill.ID.make("review"),
        name: Skill.Name.make("review"),
        path: AbsolutePath.make(Skill.uri("review", Skill.manifest)),
        content: "Review in three passes.",
      })
      yield* skills.transform((editor) =>
        editor.add(info, {
          "parts/tables.md": "---\ndescription: The verdict tables\n---\nTables here.",
          "parts/nested/deep.md": "---\ndescription: Not a part\n---\nDeep.",
          "references/a.md": "A reference",
        }),
      )
      expect(text(yield* call("review"))).toContain(
        [
          "<skill_parts>",
          'Its parts, each loaded on its own with the skill tool as "review/<part>":',
          "- tables: The verdict tables",
          "</skill_parts>",
        ].join("\n"),
      )
      expect(text(yield* call("review"))).not.toContain("<skill_files>")
      expect(text(yield* call("review/tables"))).toBe(
        [
          '<skill_content name="review/tables">',
          "# Skill: review, part tables",
          "",
          "Tables here.",
          "",
          "Base directory for this skill: skill://review",
          "</skill_content>",
        ].join("\n"),
      )
    }).pipe(Effect.provide(layerWith(permissionLayer({ assert: () => Effect.void })))),
  )

  it.live("a denied skill's parts are denied, and a policy-blocked skill's parts are never found", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* diskSkill(tmp.path)
          expect(yield* call("cards/readable")).toEqual({
            status: "error",
            error: {
              type: "permission.rejected",
              message: "Permission denied: skill `cards`. A permission policy refuses it. Don't retry it.",
            },
          })
          // An unknown part of a denied skill tells nothing about its parts either.
          expect(yield* call("cards/missing", "call-denied-missing")).toMatchObject({
            status: "error",
            error: { type: "permission.rejected" },
          })
          const skills = yield* Skill.Service
          yield* setOrganizationPolicy([{ action: "integration.use", resource: "skill:cards", effect: "deny" }])
          yield* registerIntegrationPolicy({ skill: skills })
          expect(yield* call("cards/readable", "call-blocked")).toEqual({
            status: "error",
            error: { type: "tool.execution", message: "Unable to load skill cards/readable" },
          })
        }).pipe(
          Effect.provide(
            layerWith(
              permissionLayer({
                assert: (input) =>
                  Effect.fail(
                    new Permission.BlockedError({ rules: [], permission: input.action, resources: input.resources }),
                  ),
              }),
            ),
          ),
        ),
      ),
    ),
  )

  it.live("an MCP-style skill's lazy part files load when its core or a part is asked for", () =>
    Effect.gen(function* () {
      const skills = yield* Skill.Service
      const reads: string[] = []
      const lazy = (file: string, value: string) => Effect.sync(() => (reads.push(file), value))
      yield* skills.transform((editor) =>
        editor.add(
          {
            id: Skill.ID.make("team:deploy"),
            name: Skill.Name.make("team:deploy"),
            path: AbsolutePath.make(Skill.uri("team:deploy", Skill.manifest)),
            content: lazy("SKILL.md", "Deploy with care."),
          },
          { "parts/rollback.md": lazy("parts/rollback.md", "---\ndescription: Roll a deploy back\n---\nRoll back.") },
          { type: "mcp", server: "team", version: "sha256:1" },
        ),
      )
      expect(text(yield* call("team:deploy"))).toContain("- rollback: Roll a deploy back")
      expect(text(yield* call("team:deploy/rollback"))).toContain("Roll back.")
      expect(reads).toEqual(["SKILL.md", "parts/rollback.md", "parts/rollback.md"])
    }).pipe(Effect.provide(layerWith(permissionLayer({ assert: () => Effect.void })))),
  )

  it.effect("splits <skill>/<part> at its last slash, and only into a part's name", () =>
    Effect.sync(() => {
      expect(SkillParts.split("cards/readable")).toEqual({ skill: "cards", part: "readable" })
      expect(SkillParts.split("team:deploy/rollback")).toEqual({ skill: "team:deploy", part: "rollback" })
      expect(SkillParts.split("cards")).toBeUndefined()
      expect(SkillParts.split("/readable")).toBeUndefined()
      expect(SkillParts.split("cards/")).toBeUndefined()
      expect(SkillParts.split("cards/..")).toBeUndefined()
    }),
  )
})
