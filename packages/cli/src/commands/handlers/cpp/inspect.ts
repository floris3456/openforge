import { EOL } from "node:os"
import { Effect, Option, Schema } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Product } from "@opencode/schema/product"
import { ServerConnection } from "../../../services/server-connection"
import { Server, Standalone } from "../../commands"
import { errorMessage } from "../../../util/error"
import { machine, on, variable } from "../../../util/here"

// `openforge cpp` (workspace spec docs/specs/cpp-inspect-cli.md): one read of another project on CLIProxyPacer, through
// the service, which adds the install's client key; `openforge cpp rule`'s posts (workspace spec standing-rules.md,
// section 6) and `task`'s and `goal`'s (the spec's change of 2026-12-12) are the writes. Inside a chat the shell tool
// gives the service's address and a
// token of this start of the service (core's `PacerInspect`, whose names these are); elsewhere the CLI signs in with
// the service's password as every command does, and starts the service when it is not running. A server named with
// --server is the one it uses, in a chat too, and one that doesn't answer fails before the call. Every call names where
// it comes from (the spec's change of 2026-12-12, "the rights to other projects belong to the project"): the chat it
// runs in, else its folder, whose project the service names to CLIProxyPacer, which judges the call by that project's
// rights to other projects.
export const URL_VARIABLE = "OPENFORGE_CPP_URL"
export const TOKEN_VARIABLE = "OPENFORGE_CPP_TOKEN"

export const NO_NETWORK =
  "This command's sandbox has no network, so openforge's service can't be reached: run it with the network on."
export const NO_WAY =
  "openforge's service can't be reached from here: run this in an openforge chat or in your own terminal."
export const NO_STANDALONE =
  "--standalone starts a server for this command alone, which a chat's command may not: leave it out, or name a running one with --server."
export const RESTARTED = "openforge's service restarted since this command began: run it again."

export const PREFIX = "/api/experimental/pacer/inspect/"

const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })),
)

/** What a route's plain answer (without `json`) asks and adds. */
export interface Plain {
  /** Whether the route has a text form to ask for (`format=text`); true when omitted. */
  readonly text?: boolean
  /** Lines printed after the answer, from its headers and body. */
  readonly after?: (headers: Headers, body: string) => readonly string[]
}

/**
 * Reads `path` under the service's inspection routes with `fields` (those undefined left out) and where it comes from
 * ({@link from}), and prints the answer:
 * the text on stdout with a last line naming the next page's command, or with `json` CLIProxyPacer's JSON as it came.
 * A refusal or a failure is one line on stderr (with `json`, the error's JSON on stdout) and exit status 1.
 */
export const read = Effect.fn("cli.cpp.read")(function* (
  path: string,
  fields: Readonly<Record<string, string | number | boolean | undefined>>,
  json: boolean,
  plain: Plain = {},
) {
  yield* ask(path, fields, json, plain)
})

/**
 * Sends `body` (those fields undefined left out) as `method` to `path` under the service's inspection routes, with where
 * it comes from ({@link from}), whose project CLIProxyPacer also names as the author's; prints the answer as {@link read}
 * does.
 */
export const write = Effect.fn("cli.cpp.write")(function* (
  method: "POST" | "PATCH",
  path: string,
  body: Readonly<Record<string, unknown>>,
  json: boolean,
) {
  yield* ask(path, {}, json, {}, { method, body })
})

/**
 * Where a command comes from: the chat it runs in (`OPENCODE_SESSION_ID`), else the folder it runs in, as for another
 * server than the chat's, which doesn't know the chat. A folder on a machine whose name isn't known goes as it is, and
 * the service refuses one it can't open in a line that names it.
 */
export const from = Effect.fnUntraced(function* (way: Way) {
  const session = process.env.OPENCODE_SESSION_ID
  if (session && way.token) return { session }
  // The token opens the inspection routes alone, and only a shell of its own service has it.
  if (!way.server) return { directory: on(variable()) }
  return { directory: on(yield* machine(way.server).pipe(Effect.orElseSucceed(() => undefined))) }
})

const ask = Effect.fnUntraced(function* (
  path: string,
  fields: Readonly<Record<string, string | number | boolean | undefined>>,
  json: boolean,
  plain: Plain,
  send?: { readonly method: "POST" | "PATCH"; readonly body: Readonly<Record<string, unknown>> },
) {
  const format = json || plain.text === false ? undefined : "text"
  const way = yield* connect()
  if (typeof way === "string") return fail(way, json)
  const origin = yield* from(way)
  // A write names where it comes from in its body.
  const query = new URLSearchParams(
    Object.entries<string | number | boolean | undefined>({ ...fields, format, ...(send ? {} : origin) }).flatMap(
      ([name, value]) => (value === undefined || value === false ? [] : [[name, value === true ? "1" : String(value)]]),
    ),
  ).toString()
  const answer = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(new URL(`${PREFIX}${path}${query ? `?${query}` : ""}`, way.url), {
        headers: send ? { ...way.headers, "content-type": "application/json" } : way.headers,
        redirect: "manual",
        ...(send ? { method: send.method, body: JSON.stringify({ ...send.body, ...origin }) } : {}),
      })
      return { response, body: await response.text() }
    },
    catch: (cause) => cause,
  }).pipe(Effect.result)
  if (answer._tag === "Failure")
    return fail(
      way.token ? NO_NETWORK : `openforge's service can't be reached at ${way.url}: ${errorMessage(answer.failure)}`,
      json,
    )
  const response = answer.success.response
  const body = answer.success.body
  if (response.ok) {
    process.stdout.write(body.endsWith("\n") || body === "" ? body : body + EOL)
    if (json) return
    const next = response.headers.get("x-pacer-next")
    if (next) process.stdout.write(nextPage("--cursor", next) + EOL)
    const after = plain.after?.(response.headers, body) ?? []
    if (after.length) process.stdout.write(after.join(EOL) + EOL)
    return
  }
  if (response.status === 401 && way.token) return fail(RESTARTED, json)
  const said = decodeError(body)
  if (said._tag === "None")
    return fail(`openforge's service answered HTTP ${response.status}: ${body.trim().slice(0, 200)}`, json)
  if (json) process.stdout.write(body.endsWith("\n") ? body : body + EOL)
  else process.stderr.write(said.value.error.message + EOL)
  process.exitCode = 1
})

/** How a command reaches the service: `server` for one found or named by hand, none for the shell tool's token. */
export interface Way {
  readonly url: string
  readonly headers: Readonly<Record<string, string>> | undefined
  readonly token: boolean
  readonly server?: ServerConnection.Resolved
}

/**
 * The address of the service, or of the server `--server` names, and the headers that open its inspection routes; or
 * why there is none. The chat's token goes to its own service alone.
 */
export const connect = Effect.fn("cli.cpp.connect")(function* () {
  const named = Option.getOrUndefined(Option.flatten(yield* Effect.serviceOption(Server)))
  const standalone = Option.getOrElse(yield* Effect.serviceOption(Standalone), () => false)
  const url = process.env[URL_VARIABLE]
  const token = process.env[TOKEN_VARIABLE]
  const own: Way | undefined =
    url && token ? { url, headers: { authorization: `Bearer ${token}` }, token: true } : undefined
  if (named === undefined && (own || process.env.OPENCODE_SESSION_ID)) {
    // A chat's command must not start a service of its own, and one without the token (the shell tool sets
    // OPENCODE_SESSION_ID on every one) may not read the service's password.
    if (standalone) return NO_STANDALONE
    return own ?? NO_WAY
  }
  if (own && named !== undefined && !standalone && sameServer(named, own.url)) return own
  return yield* ServerConnection.resolve({ mismatch: "ignore" }).pipe(
    Effect.map(
      (server): Way => ({
        url: server.endpoint.url,
        headers: Service.headers(server.endpoint),
        token: false,
        server,
      }),
    ),
    Effect.catch((error) => Effect.succeed(`openforge's service can't be reached: ${errorMessage(error)}`)),
  )
})

const sameServer = (a: string, b: string) =>
  URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin

/** A refusal of the CLI's own: one line on stderr (with `json`, the error's JSON on stdout) and exit status 1. */
export function fail(message: string, json: boolean) {
  if (json) process.stdout.write(JSON.stringify({ error: { type: "openforge", message } }) + EOL)
  else process.stderr.write(message + EOL)
  process.exitCode = 1
}

/** The line naming the next page's command: the command as it was given, with `flag` set to `value`. */
export function nextPage(flag: string, value: string) {
  return `Next page: ${asGiven(flag)} ${flag} ${value}`
}

/** The command as it was given, without `flag`, quoted for a POSIX shell where it needs to be. */
function asGiven(flag: string) {
  const args = process.argv.slice(2)
  const kept = args.flatMap((arg, index) =>
    arg === flag || arg.startsWith(`${flag}=`) || args[index - 1] === flag ? [] : [arg],
  )
  return [Product.binary, ...kept]
    .map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`))
    .join(" ")
}
