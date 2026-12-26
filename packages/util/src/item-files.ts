import { Effect } from "effect"
import { isRecord } from "./record.js"

/** An entry's parts that name a file, in an entry written as an object (`{picture, compare, comment}`, `{text}`). */
const FILE_PARTS = ["picture", "compare", "text"]

/**
 * A review item as the task tool takes it, with what `file` makes of each file it names in that file's place: the item
 * itself when it is a file's name, the first two of an array (`[picture, comparison, comment]`), and an object's named
 * parts `picture`, `compare` and `text`. Anything else (a decision, a comment) keeps its shape.
 */
export function withItemFiles<A, E, R>(
  item: unknown,
  file: (written: string) => Effect.Effect<A, E, R>,
): Effect.Effect<unknown, E, R> {
  if (typeof item === "string") return file(item)
  // `[picture, comparison, caption]`: the first two are files, and the caption is text.
  if (Array.isArray(item))
    return Effect.forEach(item, (part, index) =>
      index < 2 && typeof part === "string" ? file(part) : Effect.succeed(part),
    )
  if (!isRecord(item)) return Effect.succeed(item)
  return Effect.gen(function* () {
    const named = { ...item }
    for (const part of FILE_PARTS) {
      const written = item[part]
      if (typeof written === "string") named[part] = yield* file(written)
    }
    return named
  })
}
