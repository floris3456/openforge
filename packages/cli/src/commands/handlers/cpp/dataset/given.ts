import { Effect } from "effect"
import { errorMessage } from "../../../../util/error"
import { fail } from "../inspect"

// `openforge cpp dataset add` and `import`: the items a file (or stdin, `-`) holds, read here so that a line that is no
// JSON is named by its line before anything is sent. CLIProxyPacer checks the items themselves.

/** The text of `file`, or of stdin for `-`; a file it can't read is said as a refusal is (exit 1), and there is none. */
const text = Effect.fn("cli.cpp.dataset.text")(function* (file: string, json: boolean) {
  const read = yield* Effect.tryPromise({
    try: () => (file === "-" ? Bun.stdin.text() : Bun.file(file).text()),
    catch: (cause) => cause,
  }).pipe(Effect.result)
  if (read._tag === "Success") return read.success
  fail(`Can't read ${file}: ${errorMessage(read.failure)}`, json)
  return undefined
})

/** The one item `file` holds as JSON. */
export const item = Effect.fn("cli.cpp.dataset.item")(function* (file: string, json: boolean) {
  const given = yield* text(file, json)
  if (given === undefined) return undefined
  try {
    return { item: JSON.parse(given) as unknown }
  } catch (cause) {
    fail(`${file === "-" ? "stdin" : file} is not JSON: ${errorMessage(cause)}`, json)
    return undefined
  }
})

/** The items `file` holds, one JSON object a line; empty lines left out. */
export const items = Effect.fn("cli.cpp.dataset.items")(function* (file: string, json: boolean) {
  const given = yield* text(file, json)
  if (given === undefined) return undefined
  const out: unknown[] = []
  const lines = given.split("\n")
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch (cause) {
      fail(`Line ${index + 1} of ${file === "-" ? "stdin" : file} is not JSON: ${errorMessage(cause)}`, json)
      return undefined
    }
  }
  if (out.length > 0) return out
  fail(`${file === "-" ? "stdin" : file} holds no item.`, json)
  return undefined
})
