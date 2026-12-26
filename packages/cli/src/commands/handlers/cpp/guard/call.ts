import { open, unlink, writeFile } from "node:fs/promises"
import { EOL } from "node:os"
import { resolve } from "node:path"
import { Effect, Option, Schema } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { errorMessage } from "../../../../util/error"
import { callAt, printJson } from "../cloud/call"
import { fail } from "../inspect"

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Number,
    body: Schema.Unknown,
    hidden: Schema.Array(Schema.String),
    secrets: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
)

/** What a call says of the secrets in its answer; `file`: where they are. */
export function secretsLine(hidden: readonly string[], file: string | undefined) {
  const count = `${hidden.length} secret value${hidden.length === 1 ? "" : "s"}`
  const names = hidden.join(", ")
  return file === undefined
    ? `${count} hidden: ${names}. With --secrets-to <new file> such a call writes them there.`
    : `${count} in ${file}: ${names}`
}

export default Runtime.handler(
  Commands.commands.cpp.commands.guard.commands.call,
  Effect.fn("cli.cpp.guard.call")(function* (input) {
    const given = Option.getOrUndefined(input.body)
    const body = given === undefined ? undefined : Option.getOrUndefined(decodeJson(given))
    if (given !== undefined && body === undefined) return fail("--body is not valid JSON.", input.json)
    const file = Option.getOrUndefined(Option.map(input["secrets-to"], (name) => resolve(name)))
    // Made before the call: a key made anew is shown once, so its place has to be sure.
    if (file !== undefined) {
      const made = yield* Effect.promise(() =>
        open(file, "wx", 0o600).then(
          (handle) => handle.close().then(() => undefined),
          (error: unknown) => errorMessage(error),
        ),
      )
      if (made !== undefined) return fail(`--secrets-to needs a new file: ${made}`, input.json)
    }
    const answer = yield* callAt("guard/call", "POST", {}, input.json, {
      key: input.key,
      method: input.method,
      path: input.path,
      body,
      secrets: file !== undefined,
    })
    const said = answer === undefined ? undefined : Option.getOrUndefined(decodeAnswer(answer))
    const secrets = said?.secrets ?? {}
    const kept = Object.keys(secrets).length > 0
    if (file !== undefined)
      yield* Effect.promise(() => (kept ? writeFile(file, JSON.stringify(secrets) + EOL) : unlink(file)))
    if (answer === undefined) return
    if (said === undefined) return fail("CLIProxyPacer answered something this openforge doesn't know.", input.json)
    if (said.status < 200 || said.status > 299) process.exitCode = 1
    const at = kept ? file : undefined
    if (input.json)
      return printJson({ status: said.status, body: said.body, hidden: said.hidden, ...(at ? { secrets_in: at } : {}) })
    const text = typeof said.body === "string" ? said.body : JSON.stringify(said.body)
    process.stdout.write(`${said.status}${EOL}${text}${EOL}`)
    if (said.hidden.length) process.stderr.write(secretsLine(said.hidden, at) + EOL)
  }),
)
