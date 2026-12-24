export * as SkillTool from "./skill.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Skill } from "../../skill.js"
import { SkillInstructions } from "../../skill/instructions.js"
import { SkillParts } from "../../skill/parts.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionPlaceInstructions } from "../../session/place-instructions.js"

export const name = "skill"

export const Input = Schema.Struct({
  id: Skill.ID.annotate({
    description:
      "The ID of an available skill or a skill explicitly referenced by the user, or <skill>/<part> for one of its parts",
  }),
})

export const Output = Schema.Struct({
  directory: Schema.String,
  content: Schema.String,
})
export const description = [
  "Load a specialized skill's instructions and resources into the current conversation when the task at hand matches its description.",
  "",
  "The skill ID must match an available skill or a skill explicitly referenced by the user.",
].join("\n")

export const toModelOutput = Skill.toModelOutput

const unableToLoad = (name: string, error?: unknown) =>
  new ToolFailure({ message: `Unable to load skill ${name}`, error })

export const Plugin = {
  id: "opencode.tool.skill",
  effect: Effect.fn("SkillTool.Plugin")(function* (ctx: Context) {
    const homeFs = yield* FSUtil.Service
    const homeSkills = yield* Skill.Service
    const permission = yield* Permission.Service
    // openforge: optional, so a host without sessions keeps loading its own skills.
    const sessions = Option.getOrUndefined(yield* Effect.serviceOption(Session.Service))
    const folder = Option.getOrUndefined(yield* Effect.serviceOption(SessionPlaceInstructions.Service))
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              // openforge: inside a folder, a skill of the folder's is loaded by its name, from the folder (workspace
              // spec `docs/specs/enter-remote-folder.md`, section 4); one the folder hasn't is the home's.
              const inside =
                sessions && (yield* sessions.place(context.sessionID).pipe(Effect.orElseSucceed(() => undefined)))
              const there = folder && inside ? yield* folder.skills(inside) : undefined
              const fromFolder =
                there && (yield* SkillParts.find(there.skills, input.id).pipe(Effect.orElseSucceed(() => undefined)))
              const skills = fromFolder && there ? there.skills : homeSkills
              const fs = (fromFolder && there?.fs) || homeFs
              // openforge: `<skill>/<part>` loads one part of a skill (SkillParts), under the skill's permission.
              const target =
                fromFolder ??
                (yield* SkillParts.find(skills, input.id).pipe(
                  Effect.mapError((error) => unableToLoad(input.id, error)),
                ))
              if (!target) {
                // openforge: a server's whole list, whose first lines alone stand in the chat (SkillInstructions).
                const listed = yield* SkillInstructions.listedBy(homeSkills, input.id)
                const allowed = yield* Effect.filter(listed, (skill) =>
                  permission
                    .assertNotDenied({ action: name, resources: [skill.id], ...Permission.invocation(context) })
                    .pipe(
                      Effect.as(true),
                      Effect.orElseSucceed(() => false),
                    ),
                )
                if (allowed.length === 0) return yield* unableToLoad(input.id)
                const content = SkillInstructions.ofServer(input.id.slice(0, -1), allowed)
                return {
                  output: { directory: Skill.uri(input.id), content },
                  content,
                  metadata: { name: input.id, id: input.id, directory: Skill.uri(input.id) },
                }
              }
              const skill = target.skill
              const loaded = yield* Effect.gen(function* () {
                yield* permission.assert({
                  action: name,
                  ...(yield* skills.approval(skill.id)),
                  ...Permission.invocation(context),
                })
                if (target.part === undefined)
                  return yield* SkillParts.prepare(fs, skills, {
                    ...skill,
                    content: yield* skills.instructions(skill.id),
                  })
                return (
                  (yield* SkillParts.load(fs, skills, skill, target.part)) ?? {
                    missing: yield* SkillParts.list(fs, skills, skill),
                  }
                )
              }).pipe(Effect.mapError((error) => unableToLoad(input.id, error)))
              if ("missing" in loaded)
                return yield* new ToolFailure({ message: SkillParts.missing(skill, target.part ?? "", loaded.missing) })
              const directory = loaded.directory
              const content = loaded.output
              return {
                output: { directory, content },
                content,
                metadata: {
                  name: skill.name,
                  id: skill.id,
                  directory,
                  ...(target.part === undefined ? {} : { part: target.part }),
                },
              }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
