export * as SkillInstructions from "./instructions.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import type { PermissionPolicy } from "../permission/policy.js"
import { Skill } from "../skill.js"
import { Instructions } from "../instructions/index.js"
import { Token } from "../util/token.js"

const Summary = Schema.Struct({
  id: Skill.ID,
  name: Skill.Name,
  description: Schema.String,
  // openforge: the MCP server that lists it, absent for a skill of this machine.
  server: Schema.optionalKey(Schema.String),
})
type Summary = typeof Summary.Type

// openforge (workspace spec `docs/specs/standing-text.md`, rule 5): one line on how skills load, then one line per
// skill, the id the skill tool takes and its description. Its name, which the model never passes, isn't shown; it stays
// in the stored summary, so a chat recorded before keeps its values.
//
// Whoever runs an MCP server decides how many skills it lists, so each server's lines get a budget here, in tokens, at
// the chat's start and in every later update, and so do the IDs it takes away. Past it, one line says how many more
// there are and the ID that lists them.
const SERVER_BUDGET = 1_000
// The longest description the agent skills standard allows; a server's longer one is cut.
const SERVER_DESCRIPTION = 1_024

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const line = (skill: Summary) => `- ${skill.id}: ${oneLine(skill.description)}`
const cost = (text: string) => (text.length + 1) / Token.CHARS_PER_TOKEN

/** A skill as its server lists it, with no longer a description than the standard allows. */
const served = (skill: Summary, server: string): Summary => {
  const description = oneLine(skill.description)
  return {
    ...skill,
    server,
    description:
      description.length <= SERVER_DESCRIPTION ? description : `${description.slice(0, SERVER_DESCRIPTION).trimEnd()}…`,
  }
}

const entries = (skills: ReadonlyArray<Summary>) => {
  const servers = new Map<string, { spent: number; more: number }>()
  const lines = skills.flatMap((skill) => {
    const text = line(skill)
    if (skill.server === undefined) return [text]
    const server = servers.get(skill.server) ?? { spent: 0, more: 0 }
    servers.set(skill.server, server)
    server.spent += cost(text)
    if (server.spent <= SERVER_BUDGET) return [text]
    server.more++
    return []
  })
  return [
    ...lines,
    ...Array.from(servers).flatMap(([name, server]) =>
      server.more === 0
        ? []
        : [
            `MCP server ${name} has ${server.more} more; load "${Skill.serverList(name)}" with the skill tool to list all of its skills.`,
          ],
    ),
  ]
}

const render = (skills: ReadonlyArray<Summary>) =>
  [
    "Skills: load one with the skill tool by its id when the work matches its description; one shown in a <skill_content> block is already loaded.",
    ...(skills.length === 0 ? ["No skills are currently available."] : entries(skills)),
  ].join("\n")

const changes = Instructions.listUpdate<Summary>({
  key: (skill) => skill.id,
  changed: (before, after) => before.name !== after.name || before.description !== after.description,
  entries,
  render,
  text: {
    replaced: "The available skills have changed. This list supersedes the previous available skills list.",
    added: "New skills are available in addition to those previously listed:",
    changed: "The following skills have changed. Each entry replaces the previously listed skill with the same ID:",
    removed: (ids) => `The following skill IDs are no longer available and must not be used: ${ids}.`,
  },
})

// The IDs a server took away have its budget too, the rest counted; one that lists none any more is named once.
const update = (previous: ReadonlyArray<Summary>, current: ReadonlyArray<Summary>) => {
  const listed = new Set(current.map((skill) => skill.id))
  const left = new Set(current.map((skill) => skill.server))
  const removed = Map.groupBy(
    previous.filter((skill) => skill.server !== undefined && !listed.has(skill.id)),
    (skill) => skill.server,
  )
  const unnamed = new Set<Skill.ID>()
  const counted = Array.from(removed).flatMap(([server, skills]) => {
    if (server === undefined) return []
    const whole = !left.has(server) && skills.length > 1
    let spent = 0
    const more = skills.filter((skill) => whole || (spent += cost(`${skill.id},`)) > SERVER_BUDGET)
    if (more.length === 0) return []
    more.forEach((skill) => unnamed.add(skill.id))
    const words = whole
      ? `every skill of MCP server ${server}`
      : `${more.length} more of MCP server ${server} (load "${Skill.serverList(server)}" for those there are)`
    return [{ ...more[0], id: Skill.ID.make(words) }]
  })
  return changes([...previous.filter((skill) => !unnamed.has(skill.id)), ...counted], current)
}

/** The skills of the MCP server a `Skill.serverList` ID names. */
export const listedBy = Effect.fn("SkillInstructions.listedBy")(function* (
  skills: Pick<Skill.Interface, "list" | "origin">,
  id: string,
) {
  if (!id.endsWith(":")) return []
  return yield* Effect.filter(yield* skills.list(), (skill) =>
    skills
      .origin(skill.id)
      .pipe(Effect.map((origin) => origin !== undefined && Skill.serverList(origin.server) === id)),
  )
})

/** What the skill tool gives for `Skill.serverList`: every skill of one MCP server, a line each. */
export const ofServer = (server: string, skills: ReadonlyArray<Skill.Info>) =>
  [
    `The skills of MCP server ${server}; load one with the skill tool by its id:`,
    ...summaries(skills).map((skill) => line(served(skill, server))),
  ].join("\n")

const summaries = (skills: ReadonlyArray<Skill.Info>) =>
  skills
    .flatMap((skill) =>
      skill.description === undefined || skill.autoinvoke === false
        ? []
        : [{ id: skill.id, name: skill.name, description: skill.description, path: skill.path }],
    )
    .toSorted((a, b) => a.id.localeCompare(b.id))

export interface Interface {
  /** Lists skills the given policy does not deny; callers pass the session's effective permission policy. */
  readonly load: (policy: PermissionPolicy.Policy) => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SkillInstructions") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skills = yield* Skill.Service

    return Service.of({
      load: Effect.fn("SkillInstructions.load")(function* (policy) {
        const available = yield* Effect.forEach(
          summaries(Skill.available(yield* skills.list(), policy)),
          ({ path, ...skill }) =>
            Skill.isUri(path)
              ? skills
                  .origin(skill.id)
                  .pipe(Effect.map((origin): Summary => (origin ? served(skill, origin.server) : skill)))
              : Effect.succeed<Summary>(skill),
        )
        return Instructions.make<ReadonlyArray<Summary>>({
          key: Instructions.Key.make("core/skill-guidance"),
          codec: Schema.toCodecJson(Schema.Array(Summary)),
          read: Effect.succeed(available.length === 0 ? Instructions.removed : available),
          render: {
            initial: render,
            changed: update,
            removed: () => "Skill guidance is no longer available. Do not use any previously listed skill.",
          },
        })
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Skill.node] })
