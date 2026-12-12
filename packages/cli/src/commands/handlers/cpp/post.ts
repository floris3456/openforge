import { Effect, Option } from "effect"
import { CliError } from "effect/cli"
import { Commands } from "../../commands"
import { errorMessage } from "../../../util/error"
import { fail } from "./inspect"

// `openforge cpp task` and `goal` (workspace spec docs/specs/cpp-inspect-cli.md, change of 2026-12-12): what their
// fields share. CLIProxyPacer checks the fields themselves, in the task tool's words.

/**
 * The description given: `--description`, or the text of the file `--description-file` names. Both given is a wrong
 * argument (exit 2, with `command`'s help); a file it can't read is said as a refusal is (exit 1), and there is none.
 */
export const describe = Effect.fn("cli.cpp.describe")(function* (
  command: readonly string[],
  input: { readonly description: Option.Option<string>; readonly descriptionFile: Option.Option<string> },
  json: boolean,
) {
  if (Option.isSome(input.description) && Option.isSome(input.descriptionFile))
    return yield* new CliError.ShowHelp({
      commandPath: [Commands.name, "cpp", ...command],
      errors: [new CliError.ValidationError({ message: "Give --description or --description-file, not both" })],
    })
  if (Option.isNone(input.descriptionFile)) return { description: Option.getOrUndefined(input.description) }
  const file = input.descriptionFile.value
  const read = yield* Effect.tryPromise({ try: () => Bun.file(file).text(), catch: (cause) => cause }).pipe(
    Effect.result,
  )
  if (read._tag === "Success") return { description: read.success }
  fail(`Can't read ${file}: ${errorMessage(read.failure)}`, json)
  return undefined
})

/** `--after`'s ids, comma-separated; `none` for none, which clears them. */
export function waitsFor(after: Option.Option<string>) {
  if (Option.isNone(after)) return undefined
  if (after.value.trim() === "none") return []
  return after.value
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
}
