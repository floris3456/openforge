import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { AbsolutePath } from "@opencode/core/schema"
import { Skill } from "@opencode/core/skill"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { it } from "../lib/effect"
import { readInitial, readUpdate } from "../lib/instructions"

const build = Agent.ID.make("build")
const effect = Skill.Info.make({
  id: Skill.ID.make("effect"),
  name: Skill.Name.make("Effect"),
  description: "Build applications with Effect",
  path: AbsolutePath.make(path.resolve("/skills/effect/SKILL.md")),
  content: "Effect guidance",
})
const hidden = Skill.Info.make({
  id: Skill.ID.make("hidden"),
  name: Skill.Name.make("Hidden"),
  path: AbsolutePath.make(path.resolve("/skills/hidden/SKILL.md")),
  content: "Undescribed guidance",
})
const denied = Skill.Info.make({
  id: Skill.ID.make("denied"),
  name: Skill.Name.make("Denied"),
  description: "Must not be advertised",
  path: AbsolutePath.make(path.resolve("/skills/denied/SKILL.md")),
  content: "Denied guidance",
})
const manual = Skill.Info.make({
  id: Skill.ID.make("manual"),
  name: Skill.Name.make("Manual"),
  description: "Load only when explicitly selected",
  autoinvoke: false,
  path: AbsolutePath.make(path.resolve("/skills/manual/SKILL.md")),
  content: "Manual guidance",
})

const layer = (list: () => Skill.Info[]) =>
  AppNodeBuilder.build(SkillInstructions.node, [
    Skill.node.replace(
      Layer.mock(Skill.Service, {
        list: () => Effect.succeed(list()),
        origin: (id) => Effect.succeed({ type: "mcp", server: id.split(":")[0] ?? id, version: "1" }),
      }),
    ),
  ])
/** `count` skills an MCP server lists, about 30 tokens a line. */
const served = (
  server: string,
  count: number,
  description = "Does one of the many things its server knows. ".repeat(2),
) =>
  Array.from({ length: count }, (_, index) => {
    const id = Skill.ID.make(`${server}:skill-${String(index).padStart(3, "0")}`)
    return Skill.Info.make({
      id,
      name: Skill.Name.make(id),
      description,
      path: AbsolutePath.make(Skill.uri(id, Skill.manifest)),
      content: "",
    })
  })

describe("SkillInstructions", () => {
  it.effect("renders described agent skills and updates the complete available list", () => {
    const agent = Agent.Info.make({
      ...Agent.Info.default(build),
      permissions: [{ action: "skill", resource: "denied", effect: "deny" }],
    })
    let skills = [hidden, denied, manual, effect]
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      const initialized = yield* instructions
        .load(PermissionPolicy.fromRules(agent.permissions))
        .pipe(Effect.flatMap(readInitial))

      // One line that says how skills load, then one line per skill: the id the skill tool takes and its description
      // (workspace spec `docs/specs/standing-text.md`, rule 5).
      expect(initialized.text).toBe(
        [
          "Skills: load one with the skill tool by its id when the work matches its description; one shown in a <skill_content> block is already loaded.",
          "- effect: Build applications with Effect",
        ].join("\n"),
      )
      expect(initialized.text).not.toContain("manual")

      skills = []
      expect(
        yield* instructions
          .load(PermissionPolicy.fromRules(agent.permissions))
          .pipe(Effect.flatMap((context) => readUpdate(context, initialized))),
      ).toMatchObject({ text: "Skill guidance is no longer available. Do not use any previously listed skill." })
    }).pipe(Effect.provide(layer(() => skills)))
  })

  it.effect("announces added and removed skills as deltas without restating the list", () => {
    const agent = Agent.Info.make(Agent.Info.default(build))
    const debugging = Skill.Info.make({
      id: Skill.ID.make("debugging"),
      name: Skill.Name.make("Debugging"),
      description: "Diagnose hard bugs",
      path: AbsolutePath.make(path.resolve("/skills/debugging/SKILL.md")),
      content: "Debugging guidance",
    })
    let skills = [effect]
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      const initialized = yield* instructions
        .load(PermissionPolicy.fromRules(agent.permissions))
        .pipe(Effect.flatMap(readInitial))

      skills = [effect, debugging]
      const added = yield* instructions
        .load(PermissionPolicy.fromRules(agent.permissions))
        .pipe(Effect.flatMap((context) => readUpdate(context, initialized)))
      expect(added.text).toBe(
        ["New skills are available in addition to those previously listed:", "- debugging: Diagnose hard bugs"].join(
          "\n",
        ),
      )

      skills = [debugging]
      const removed = yield* instructions
        .load(PermissionPolicy.fromRules(agent.permissions))
        .pipe(Effect.flatMap((context) => readUpdate(context, added)))
      expect(removed.text).toBe("The following skill IDs are no longer available and must not be used: effect.")
    }).pipe(Effect.provide(layer(() => skills)))
  })

  it.effect("renders only the changed skill when a description changes", () => {
    const agent = Agent.Info.make(Agent.Info.default(build))
    let skills = [effect]
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      const initialized = yield* instructions
        .load(PermissionPolicy.fromRules(agent.permissions))
        .pipe(Effect.flatMap(readInitial))

      skills = [Skill.Info.make({ ...effect, description: "Build applications with Effect v4" })]
      const changed = yield* instructions
        .load(PermissionPolicy.fromRules(agent.permissions))
        .pipe(Effect.flatMap((context) => readUpdate(context, initialized)))
      expect(changed.text).toBe(
        [
          "The following skills have changed. Each entry replaces the previously listed skill with the same ID:",
          "- effect: Build applications with Effect v4",
        ].join("\n"),
      )
    }).pipe(Effect.provide(layer(() => skills)))
  })

  it.effect("lists a skill whose description runs over several lines on one line", () => {
    const agent = Agent.Info.make(Agent.Info.default(build))
    const wrapped = Skill.Info.make({
      ...effect,
      description: "Build applications with Effect.\n  Load it before\twriting a service.",
    })
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      expect(
        (yield* instructions.load(PermissionPolicy.fromRules(agent.permissions)).pipe(Effect.flatMap(readInitial))).text
          .split("\n")
          .slice(1),
      ).toEqual(["- effect: Build applications with Effect. Load it before writing a service."])
    }).pipe(Effect.provide(layer(() => [wrapped])))
  })

  it.effect("lists as many skills of one MCP server as its budget holds, and counts the rest", () => {
    const own = Array.from({ length: 100 }, (_, index) =>
      Skill.Info.make({
        ...effect,
        id: Skill.ID.make(`own-${index}`),
        description: "A skill of this machine, which stands here whole. ".repeat(2),
      }),
    )
    let skills = [...own, ...served("few", 3), ...served("many", 500)]
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      const load = instructions.load(PermissionPolicy.fromRules([]))
      const start = yield* load.pipe(Effect.flatMap(readInitial))
      const lines = start.text.split("\n")
      const of = (prefix: string) => lines.filter((line) => line.startsWith(`- ${prefix}`))
      expect(of("own-")).toHaveLength(100)
      expect(of("few:")).toHaveLength(3)
      const many = of("many:")
      expect(many.length).toBeGreaterThan(20)
      expect(many.join("\n").length / 4).toBeLessThanOrEqual(1_000)
      expect(lines.at(-1)).toBe(
        `MCP server many has ${500 - many.length} more; load "many:" with the skill tool to list all of its skills.`,
      )

      // A later update is held to the same budget, and one that takes the server away names it once.
      skills = [...own, ...served("few", 3), ...served("late", 500), ...served("many", 501)]
      const added = yield* load.pipe(Effect.flatMap((context) => readUpdate(context, start)))
      expect(added.text.length / 4).toBeLessThan(1_200)
      expect(added.text).toContain("- many:skill-500: ")
      expect(added.text).toContain('more; load "late:" with the skill tool')
      skills = [...own, ...served("few", 2), ...served("many", 501)]
      const removed = yield* load.pipe(Effect.flatMap((context) => readUpdate(context, added)))
      expect(removed.text).toBe(
        "The following skill IDs are no longer available and must not be used: few:skill-002, every skill of MCP server late.",
      )
    }).pipe(Effect.provide(layer(() => skills)))
  })

  it.effect("names as many of the skills an MCP server took away as its budget holds, and counts the rest", () => {
    let skills = served("many", 1_000)
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      const load = instructions.load(PermissionPolicy.fromRules([]))
      const start = yield* load.pipe(Effect.flatMap(readInitial))
      for (const left of [500, 1]) {
        skills = served("many", left)
        const { text } = yield* load.pipe(Effect.flatMap((context) => readUpdate(context, start)))
        expect(text).toStartWith(
          `The following skill IDs are no longer available and must not be used: many:skill-${String(left).padStart(3, "0")}, `,
        )
        const named = text.match(/many:skill-\d+/g)?.length ?? 0
        expect(named).toBeGreaterThan(100)
        expect(text).toEndWith(`, ${1_000 - left - named} more of MCP server many (load "many:" for those there are).`)
        expect(text.length / 4).toBeLessThan(1_050)
      }
      // A few are all named.
      skills = served("many", 997)
      const few = yield* load.pipe(Effect.flatMap((context) => readUpdate(context, start)))
      expect(few.text).toEndWith("must not be used: many:skill-997, many:skill-998, many:skill-999.")
    }).pipe(Effect.provide(layer(() => skills)))
  })

  it.effect("cuts an MCP server's description that is longer than the standard allows", () =>
    Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      const start = yield* instructions.load(PermissionPolicy.fromRules([])).pipe(Effect.flatMap(readInitial))
      expect(start.text.split("\n").slice(1)).toEqual([`- team:skill-000: ${"x".repeat(1_024)}…`])
    }).pipe(Effect.provide(layer(() => served("team", 1, "x".repeat(100_000))))),
  )

  it.effect("omits instructions when the selected agent denies all skills", () => {
    const agent = Agent.Info.make({
      ...Agent.Info.default(build),
      permissions: [{ action: "skill", resource: "*", effect: "deny" }],
    })
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      expect(
        (yield* instructions.load(PermissionPolicy.fromRules(agent.permissions)).pipe(Effect.flatMap(readInitial)))
          .text,
      ).toBe("")
    }).pipe(Effect.provide(layer(() => [effect])))
  })

  it.effect("omits instructions when a resource-specific denial follows the global denial", () => {
    const agent = Agent.Info.make({
      ...Agent.Info.default(build),
      permissions: [
        { action: "skill", resource: "*", effect: "deny" },
        { action: "skill", resource: "hidden", effect: "deny" },
      ],
    })
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      expect(
        (yield* instructions.load(PermissionPolicy.fromRules(agent.permissions)).pipe(Effect.flatMap(readInitial)))
          .text,
      ).toBe("")
    }).pipe(Effect.provide(layer(() => [effect])))
  })

  it.effect("retains specifically allowed skills after a global denial", () => {
    const agent = Agent.Info.make({
      ...Agent.Info.default(build),
      permissions: [
        { action: "skill", resource: "*", effect: "deny" },
        { action: "skill", resource: "effect", effect: "allow" },
      ],
    })
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      expect(
        (yield* instructions.load(PermissionPolicy.fromRules(agent.permissions)).pipe(Effect.flatMap(readInitial)))
          .text,
      ).toContain("- effect: Build applications with Effect")
    }).pipe(Effect.provide(layer(() => [effect])))
  })

  it.effect("omits instructions when a specifically allowed skill is denied again", () => {
    const agent = Agent.Info.make({
      ...Agent.Info.default(build),
      permissions: [
        { action: "skill", resource: "*", effect: "deny" },
        { action: "skill", resource: "effect", effect: "allow" },
        { action: "skill", resource: "effect", effect: "deny" },
      ],
    })
    return Effect.gen(function* () {
      const instructions = yield* SkillInstructions.Service
      expect(
        (yield* instructions.load(PermissionPolicy.fromRules(agent.permissions)).pipe(Effect.flatMap(readInitial)))
          .text,
      ).toBe("")
    }).pipe(Effect.provide(layer(() => [effect])))
  })
})
