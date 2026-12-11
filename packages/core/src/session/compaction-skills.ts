export * as SessionCompactionSkills from "./compaction-skills.js"

import type { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Schema } from "effect"
import { Skill } from "../skill.js"
import { SkillParts } from "../skill/parts.js"
import type { SessionMessage } from "./message.js"

/**
 * openforge (workspace spec `docs/specs/skills-after-summary.md`, point 3): after a summary, the core of each skill
 * the chat opened since the summary before comes back, once, as loading the skill gives it: a skill tool call that
 * loaded its core or one of its parts, or the skill the person attached to a prompt. Its parts stay out, and a core a
 * summary put back is no opening, so a skill not opened again before the next summary is not put back after it.
 *
 * The cores are read when the compaction lands and stored in its metadata, so every request after it sends the same
 * bytes where the summary goes, whatever the skill's files do since.
 */

/** The compaction metadata key that holds the cores put back. */
export const KEY = "skills"

const Entry = Schema.Struct({ id: Schema.String, content: Schema.String })
const decode = Schema.decodeUnknownOption(Schema.Array(Entry))

/** The skills the chat opened in `messages`, its history since the summary before, by ID, the first opened first. */
export const opened = (messages: ReadonlyArray<SessionMessage.Info>) =>
  Array.from(
    new Set(
      messages.flatMap((message): string[] => {
        if (message.type === "skill") return [message.skill]
        if (message.type === "user")
          return message.skills?.flatMap((skill) => (skill.text === undefined ? [] : [skill.id])) ?? []
        if (message.type !== "assistant") return []
        return message.content.flatMap((part) => {
          if (part.type !== "tool" || part.name !== "skill" || part.state.status !== "completed") return []
          const id = part.state.metadata?.id ?? part.state.input.id
          return typeof id === "string" ? [id] : []
        })
      }),
    ),
  )

/**
 * The core of each skill `messages` opened, as the skill tool gives it now, for the compaction's metadata. A skill
 * gone since, or whose core no longer loads, is left out.
 */
export const collect = Effect.fn("SessionCompactionSkills.collect")(function* (
  fs: FSUtil.Interface,
  skills: Skill.Interface,
  messages: ReadonlyArray<SessionMessage.Info>,
) {
  const cores = yield* Effect.forEach(
    opened(messages),
    (id) =>
      Effect.gen(function* () {
        const skill = yield* skills.get(Skill.ID.make(id))
        if (!skill) return []
        const core = yield* SkillParts.prepare(fs, skills, { ...skill, content: yield* skills.instructions(skill.id) })
        return [{ id: skill.id, content: core.output }]
      }).pipe(Effect.orElseSucceed(() => [])),
    { concurrency: 4 },
  )
  return cores.flat()
})

/** The cores a compaction put back, after its checkpoint, or an empty string when it put back none. */
export const format = (message: SessionMessage.CompactionCompleted) => {
  const cores = Option.getOrElse(decode(message.metadata?.[KEY]), () => [])
  if (cores.length === 0) return ""
  return [
    "The skills you used before this checkpoint, as loading them again gives them:",
    ...cores.map((core) => core.content),
  ].join("\n\n")
}
