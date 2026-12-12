export * as SkillParts from "./parts.js"

import path from "path"
import type { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import { ConfigMarkdown } from "../config/markdown.js"
import { Skill } from "../skill.js"
import { SkillDiscovery } from "./discovery.js"

/**
 * openforge (workspace spec `docs/specs/skills-after-summary.md`): a skill in parts. Its SKILL.md is its core; each
 * `parts/<name>.md` beside it is a part, with a `description` in its frontmatter. Loading the skill gives its core,
 * ending with the index of its parts in place of the sampled file list; `<skill>/<part>` loads one part. A skill
 * without parts loads as `Skill.prepare` gives it. Skills on disk, in the registry and over MCP take parts alike.
 */

/** One line of a skill's index: the part's name, which `<skill>/<part>` takes, and what it holds. */
export interface Part {
  readonly name: string
  readonly description: string
}

/** What a skill's parts are read through, besides the disk. */
export type Files = Pick<Skill.Interface, "files" | "read">

const FOLDER = "parts"

/** `<skill>/<part>` split at its last slash, or undefined when the ID names no part. */
export const split = (id: string) => {
  const slash = id.lastIndexOf("/")
  if (slash <= 0) return undefined
  const part = id.slice(slash + 1)
  if (!SkillDiscovery.isSafeSegment(part)) return undefined
  return { skill: id.slice(0, slash), part }
}

/**
 * The skill an ID names and, for `<skill>/<part>`, the part. The whole ID is tried first, as the skill tool always
 * took it, so an address such as `<server>:<SKILL.md uri>` still names its skill.
 */
export const find = Effect.fn("SkillParts.find")(function* (skills: Pick<Skill.Interface, "resolve">, id: string) {
  const whole = yield* skills.resolve(id)
  if (whole) return { skill: whole }
  const target = split(id)
  if (!target) return undefined
  const skill = yield* skills.resolve(target.skill)
  return skill && { skill, part: target.part }
})

/** The skill's parts, by name. Empty for a skill without parts. A part whose file can't be read is listed bare. */
export const list = Effect.fn("SkillParts.list")(function* (fs: FSUtil.Interface, skills: Files, skill: Skill.Info) {
  const names = yield* partNames(fs, skills, skill)
  return yield* Effect.forEach(
    names,
    (name) =>
      readPart(fs, skills, skill, name).pipe(
        Effect.map((text) => ({ name, description: oneLine(frontmatter(text ?? "").description) })),
        Effect.orElseSucceed(() => ({ name, description: "" })),
      ),
    { concurrency: 8 },
  )
})

/**
 * What loading the skill gives the model: its core ending with the index of its parts, or, for a skill without parts,
 * what `Skill.prepare` gives. `skill.content` is the body as the model gets it (`Skill.Interface.instructions`).
 */
export const prepare = Effect.fn("SkillParts.prepare")(function* (
  fs: FSUtil.Interface,
  skills: Files,
  skill: Skill.Info,
) {
  const parts = yield* list(fs, skills, skill)
  if (parts.length === 0) return yield* Skill.prepare(fs, skill, yield* skills.files(skill.id))
  const directory = directoryOf(skill)
  return {
    directory,
    output: [
      `<skill_content name="${skill.name}">`,
      `# Skill: ${skill.name}`,
      "",
      skill.content.trim(),
      "",
      `Base directory for this skill: ${directory}`,
      "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
      "",
      "<skill_parts>",
      `Its parts, each loaded on its own with the skill tool as "${skill.id}/<part>":`,
      ...index(parts),
      "</skill_parts>",
      "</skill_content>",
    ].join("\n"),
  }
})

/** One part as the model gets it, without its frontmatter; undefined when the skill has no part of that name. */
export const load = Effect.fn("SkillParts.load")(function* (
  fs: FSUtil.Interface,
  skills: Files,
  skill: Skill.Info,
  name: string,
) {
  const text = yield* readPart(fs, skills, skill, name)
  if (text === undefined) return undefined
  const directory = directoryOf(skill)
  return {
    directory,
    output: [
      `<skill_content name="${skill.id}/${name}">`,
      `# Skill: ${skill.name}, part ${name}`,
      "",
      frontmatter(text).body.trim(),
      "",
      `Base directory for this skill: ${directory}`,
      "</skill_content>",
    ].join("\n"),
  }
})

/** What the skill tool answers for a part the skill doesn't have: its index, or that it has none. */
export const missing = (skill: Skill.Info, name: string, parts: ReadonlyArray<Part>) =>
  parts.length === 0
    ? `Skill ${skill.id} has no parts; load it whole as "${skill.id}".`
    : [
        `Skill ${skill.id} has no part "${name}". Its parts, each loaded as "${skill.id}/<part>":`,
        ...index(parts),
      ].join("\n")

const index = (parts: ReadonlyArray<Part>) =>
  parts.map((part) => (part.description ? `- ${part.name}: ${part.description}` : `- ${part.name}`))

const directoryOf = (skill: Skill.Info) => {
  const location = Skill.locate(skill)
  return location._tag === "virtual" ? Skill.uri(skill.id) : location.directory
}

/** Only a skill whose folder is its own, one with a SKILL.md, has parts. */
const partNames = Effect.fnUntraced(function* (fs: FSUtil.Interface, skills: Files, skill: Skill.Info) {
  const location = Skill.locate(skill)
  if (location._tag === "virtual") {
    const files = (yield* skills.files(skill.id)) ?? []
    return files.flatMap((file) => {
      const name = partName(file.startsWith(`${FOLDER}/`) ? file.slice(FOLDER.length + 1) : undefined)
      return name ? [name] : []
    })
  }
  if (path.basename(skill.path) !== "SKILL.md") return []
  const entries = yield* fs
    .readDirectory(path.join(location.directory, FOLDER))
    .pipe(Effect.orElseSucceed((): string[] => []))
  return entries
    .flatMap((entry) => {
      const name = partName(entry)
      return name ? [name] : []
    })
    .toSorted()
})

const partName = (file: string | undefined) => {
  if (!file?.endsWith(".md")) return undefined
  const name = file.slice(0, -".md".length)
  return SkillDiscovery.isSafeSegment(name) ? name : undefined
}

/**
 * The part's file as text; undefined when there is none. `name` is a safe segment, so the file is inside the skill's
 * folder. An MCP skill's file that fails its check fails here.
 */
const readPart = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  skills: Files,
  skill: Skill.Info,
  name: string,
): Effect.fn.Return<string | undefined, Skill.LoadError> {
  const location = Skill.locate(skill)
  if (location._tag === "disk" && path.basename(skill.path) !== "SKILL.md") return undefined
  if (location._tag === "disk")
    return yield* fs
      .readFileString(path.join(location.directory, FOLDER, `${name}.md`))
      .pipe(Effect.orElseSucceed(() => undefined))
  const file = Skill.parseFilePath(`${FOLDER}/${name}.md`)
  if (!file) return undefined
  const bytes = yield* skills.read(skill.id, file).pipe(
    Effect.catchTags({
      "Skill.NotFoundError": () => Effect.succeed(undefined),
      "Skill.FileNotFoundError": () => Effect.succeed(undefined),
    }),
  )
  return bytes && new TextDecoder().decode(bytes)
})

const frontmatter = (text: string) => {
  const parsed = ConfigMarkdown.parseOption(text)
  const description = parsed?.data.description
  return {
    description: typeof description === "string" ? description : "",
    body: parsed ? parsed.content : text,
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
