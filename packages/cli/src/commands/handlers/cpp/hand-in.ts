import { EOL } from "node:os"
import path from "node:path"
import { withItemFiles } from "@opencode/util/item-files"
import { Effect, Option, Schema } from "effect"
import { CliError } from "effect/cli"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { connect, from, NO_NETWORK, NO_STANDALONE, NO_WAY, PREFIX, RESTARTED, type Way } from "./inspect"

// `openforge cpp hand-in` (the workspace's task 0g51tn4xqndv): a program hands finished items in for review without a
// chat. It speaks to a program: one line of JSON on stdout, CLIProxyPacer's answer or the reason with `again`, and an
// exit status that says whether the same call is worth sending again. The files go to the service first, each once, which
// checks and keeps them as it does the task tool's; CLIProxyPacer checks the items themselves, in the task tool's words.

/** The exit status of a call that got no answer, or one that passes: the same call may be sent again. */
const AGAIN = 3

/** Why nothing went in, and whether the same call may go through later. */
class NotIn extends Schema.TaggedError<NotIn>()("CppHandIn.NotIn", {
  type: Schema.String,
  message: Schema.String,
  again: Schema.Boolean,
}) {}

const refused = (message: string) => new NotIn({ type: "openforge", message, again: false })
const unanswered = (message: string) => new NotIn({ type: "unreachable", message, again: true })

const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ type: Schema.String, message: Schema.String }) })),
)
const decodeHeld = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ sha256: Schema.String })))

export default Runtime.handler(
  Commands.commands.cpp.commands["hand-in"],
  Effect.fn("cli.cpp.handIn")(function* (input) {
    const one = {
      picture: Option.getOrUndefined(input.picture),
      text: Option.getOrUndefined(input.text),
      compare: Option.getOrUndefined(input.compare),
      toJudge: Option.getOrUndefined(input.toJudge),
      comment: Option.getOrUndefined(input.comment),
      compareComment: Option.getOrUndefined(input.compareComment),
      key: Option.getOrUndefined(input.key),
      tags: input.tag.length > 0 ? input.tag : undefined,
    }
    const list = Option.getOrUndefined(input.items)
    if ([one.picture, one.text, list].filter((given) => given !== undefined).length !== 1)
      return yield* wrong("Give one of --picture, --text and --items")
    if (list !== undefined && Object.values(one).some((given) => given !== undefined))
      return yield* wrong(
        "With --items each item says its own comparison, what to judge, comments, key and tags in the list",
      )
    yield* Effect.gen(function* () {
      const items = list === undefined ? [one] : yield* listed(list)
      const way = yield* connect()
      if (typeof way === "string")
        return yield* way === NO_WAY || way === NO_STANDALONE ? refused(way) : unanswered(way)
      const held = new Map<string, string>()
      const file = Effect.fnUntraced(function* (written: string) {
        const sha256 = held.get(written) ?? (yield* hold(way, written))
        held.set(written, sha256)
        return { sha256, name: path.basename(written) }
      })
      const answer = yield* post(way, `tasks/${encodeURIComponent(input.id)}/hand-in`, {
        type: "application/json",
        body: JSON.stringify({
          program: input.program,
          maker: Option.getOrUndefined(input.maker),
          items: yield* Effect.forEach(items, (item) => withItemFiles(item, file)),
          ...(yield* from(way)),
        }),
      })
      process.stdout.write(JSON.stringify(yield* parsed("openforge's service", answer)) + EOL)
    }).pipe(
      Effect.catchTag("CppHandIn.NotIn", ({ type, message, again }) =>
        Effect.sync(() => {
          process.stdout.write(JSON.stringify({ error: { type, message }, again }) + EOL)
          process.exitCode = again ? AGAIN : 1
        }),
      ),
    )
  }),
)

/** A wrong command line: exit 2, with the command's help. */
const wrong = (message: string) =>
  new CliError.ShowHelp({
    commandPath: [Commands.name, "cpp", "hand-in"],
    errors: [new CliError.ValidationError({ message })],
  })

/** The items the JSON list in `file` holds (`-`: stdin). */
const listed = Effect.fnUntraced(function* (file: string) {
  const text = yield* Effect.tryPromise({
    try: () => (file === "-" ? Bun.stdin.text() : Bun.file(file).text()),
    catch: (cause) => refused(`Can't read ${file}: ${errorMessage(cause)}`),
  })
  const name = file === "-" ? "stdin" : file
  const items = yield* parsed(name, text)
  if (Array.isArray(items)) return items as readonly unknown[]
  return yield* refused(`${name} is no JSON list of items`)
})

const parsed = (name: string, text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => refused(`${name} is not JSON: ${errorMessage(cause)}`),
  })

/** The hash of the file `written`, once the service has checked it and CLIProxyPacer keeps it. */
const hold = Effect.fnUntraced(function* (way: Way, written: string) {
  const bytes = yield* Effect.tryPromise({
    try: () => Bun.file(written).bytes(),
    catch: () => refused(`Not sent: ${written} does not exist`),
  })
  const answer = yield* post(way, `files?${new URLSearchParams({ name: written })}`, {
    type: "application/octet-stream",
    body: bytes,
  })
  return yield* decodeHeld(answer).pipe(
    Effect.map((said) => said.sha256),
    Effect.mapError(() => refused(`openforge's service gave no hash for ${written}: ${answer.slice(0, 200)}`)),
  )
})

/** The body of the service's answer to `send`, posted to the inspection route `route`; any but a 2xx says why not. */
const post = Effect.fnUntraced(function* (
  way: Way,
  route: string,
  send: { readonly type: string; readonly body: string | Uint8Array<ArrayBuffer> },
) {
  const { status, body } = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(new URL(`${PREFIX}${route}`, way.url), {
        method: "POST",
        headers: { ...way.headers, "content-type": send.type },
        redirect: "manual",
        body: send.body,
      })
      return { status: response.status, body: await response.text() }
    },
    catch: (cause) =>
      unanswered(way.token ? NO_NETWORK : `openforge's service can't be reached at ${way.url}: ${errorMessage(cause)}`),
  })
  if (status >= 200 && status < 300) return body
  if (status === 401 && way.token) return yield* refused(RESTARTED)
  const said = Option.getOrUndefined(decodeError(body))?.error
  // Without CLIProxyPacer set up the service answers 503 too, but that doesn't pass by itself.
  const again = (status >= 500 || status === 429) && said?.type !== "not_set_up"
  return yield* new NotIn({
    type: said?.type ?? "openforge",
    message: said?.message ?? `openforge's service answered HTTP ${status}: ${body.trim().slice(0, 200)}`,
    again,
  })
})
