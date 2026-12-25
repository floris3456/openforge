export * as FileAreas from "./file-areas.js"

import path from "path"
import { ToolFailure } from "@opencode/ai/effect"
import { Glob } from "@opencode/util/glob"
import { Effect, Schema } from "effect"
import type { FileAccess } from "./file-access.js"

// openforge (the workspace's task 2xh3p1qj4rd6, its format approved 21 Dec 2026): a repository names the areas only
// its owner changes in `.opencode/areas.json` at its root, each with its paths (gitignore-style globs from the root),
// its reason and the ruling behind it. The edit, write and patch tools refuse a file in one, a rename into one
// included, naming the reason and the ruling, and any change of the file itself. Reading stays allowed.
// What its `open` part names in an area is left open to others (the workspace's task ehj6r8w0103p). An entry may leave open only
// parts of a file (`only`): what else changes there, one edit doesn't tell, so that is the repository's own to judge when it lands.

/** Where a repository names its areas, from its root. */
export const FILE = ".opencode/areas.json"

const Areas = Schema.Struct({
  areas: Schema.Array(
    Schema.Struct({ paths: Schema.Array(Schema.String), reason: Schema.String, ruling: Schema.String }),
  ),
  open: Schema.optional(Schema.Array(Schema.Struct({ paths: Schema.Array(Schema.String) }))),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Areas))

/**
 * Whether `file` (a path from the repository's root, `/` between its parts) is one of `pattern`'s, as gitignore reads
 * a pattern: from the root when it has a `/` before its end, else at any depth; one ending in `/` names a folder and
 * all it holds; a folder it names holds all below it.
 */
export function matches(pattern: string, file: string) {
  const trimmed = pattern.trim().replace(/^\//, "")
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("!")) return false
  const folder = trimmed.endsWith("/")
  const body = trimmed.replace(/\/+$/, "")
  const glob = body.includes("/") ? body : `**/${body}`
  const parts = file.split("/")
  // The file and each folder it is in, a folder pattern only the folders.
  const candidates = parts.map((_, index) => parts.slice(0, index + 1).join("/"))
  return (folder ? candidates.slice(0, -1) : candidates).some((candidate) => Glob.match(glob, candidate))
}

/** The repository's root above `absolute`, the nearest folder with `.git`; none outside a repository. */
const rootOf = Effect.fnUntraced(function* (target: FileAccess.Target) {
  const files = target.environment.files
  for (let folder = path.dirname(target.absolute); ; folder = path.dirname(folder)) {
    const found = yield* files.stat(path.join(folder, ".git")).pipe(Effect.option)
    if (found._tag === "Some") return folder
    if (path.dirname(folder) === folder) return undefined
  }
})

/**
 * Fails with the refusal when `target` is in an area of its repository, or is the areas file itself; a file outside
 * any repository, or in one without the file, passes.
 */
export const assertWritable = Effect.fn("FileAreas.assertWritable")(function* (target: FileAccess.Target) {
  const root = yield* rootOf(target)
  if (root === undefined) return
  const file = path.relative(root, target.absolute).split(path.sep).join("/")
  if (file === FILE)
    return yield* new ToolFailure({
      message: `${FILE} names this repository's areas: only the owner changes his areas.`,
    })
  // A stat first: a repository without the file costs no read.
  const named = yield* target.environment.files.stat(path.join(root, FILE)).pipe(Effect.option)
  if (named._tag === "None") return
  const read = yield* target.environment.files.read(path.join(root, FILE)).pipe(Effect.option)
  if (read._tag === "None") return
  const areas = decode(new TextDecoder().decode(read.value.bytes))
  // A file that doesn't read as areas keeps the repository's files as they are until the owner fixes it.
  if (areas._tag === "None")
    return yield* new ToolFailure({
      message: `${FILE} doesn't read as areas ({"areas": [{"paths", "reason", "ruling"}]}): nothing in this repository is changed until the owner fixes it.`,
    })
  const area = areas.value.areas.find((area) => area.paths.some((pattern) => matches(pattern, file)))
  if (!area) return
  if (areas.value.open?.some((open) => open.paths.some((pattern) => matches(pattern, file)))) return
  return yield* new ToolFailure({
    message: `${target.resource} is in an area of this repository (${FILE}) that only the owner changes: ${area.reason} (ruling ${area.ruling})`,
  })
})
