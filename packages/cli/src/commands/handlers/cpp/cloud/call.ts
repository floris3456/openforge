import { EOL } from "node:os"
import { Effect, Schema } from "effect"
import { errorMessage } from "../../../../util/error"
import { connect, fail, from, NO_NETWORK, PREFIX, RESTARTED } from "../inspect"

// `openforge cpp cloud` (workspace spec docs/specs/claude-cloud-sessions.md): Claude Code's cloud sessions on
// CLIProxyPacer's Claude accounts, through the service's relay of CLIProxyPacer's `/pacer/v1/cloud/`, which adds the
// install's client key and the project and chat the command comes from. Each command prints lines of its own, or with
// `--json` CLIProxyPacer's answer as it came.

const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })),
)

export type Fields = Readonly<Record<string, string | number | boolean | undefined>>

/**
 * One call of `path` under the service's cloud routes: CLIProxyPacer's JSON answer, or `undefined` once the refusal is
 * printed (one line on stderr, with `json` the error's JSON on stdout) and the exit status set to 1.
 */
export const call = (
  method: "GET" | "POST",
  path: string,
  fields: Fields,
  json: boolean,
  body?: Readonly<Record<string, unknown>>,
) => callAt(`cloud/${path}`, method, fields, json, body)

/** {@link call} of `route` under the service's inspection routes, as `openforge cpp admin` calls its own. */
export const callAt = Effect.fn("cli.cpp.call")(function* (
  route: string,
  method: "GET" | "POST" | "PATCH",
  fields: Fields,
  json: boolean,
  body?: Readonly<Record<string, unknown>>,
) {
  const way = yield* connect()
  if (typeof way === "string") return fail(way, json)
  const origin = yield* from(way)
  const query = new URLSearchParams(
    Object.entries<string | number | boolean | undefined>({ ...fields, ...(body ? {} : origin) }).flatMap(
      ([name, value]) => (value === undefined || value === false ? [] : [[name, value === true ? "1" : String(value)]]),
    ),
  ).toString()
  const answer = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(new URL(`${PREFIX}${route}${query ? `?${query}` : ""}`, way.url), {
        method,
        headers: body ? { ...way.headers, "content-type": "application/json" } : way.headers,
        redirect: "manual",
        ...(body ? { body: JSON.stringify({ ...body, ...origin }) } : {}),
      })
      return { response, text: await response.text() }
    },
    catch: (cause) => cause,
  }).pipe(Effect.result)
  if (answer._tag === "Failure")
    return fail(
      way.token ? NO_NETWORK : `openforge's service can't be reached at ${way.url}: ${errorMessage(answer.failure)}`,
      json,
    )
  const { response, text } = answer.success
  if (response.ok) {
    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text)
    if (parsed._tag === "Some") return parsed.value
    return fail(`CLIProxyPacer answered something that is not JSON: ${text.trim().slice(0, 200)}`, json)
  }
  if (response.status === 401 && way.token) return fail(RESTARTED, json)
  const said = decodeError(text)
  if (said._tag === "None")
    return fail(`openforge's service answered HTTP ${response.status}: ${text.trim().slice(0, 200)}`, json)
  if (json) process.stdout.write(text.endsWith("\n") ? text : text + EOL)
  else process.stderr.write(said.value.error.message + EOL)
  process.exitCode = 1
  return undefined
})

/** Prints `lines`, one a line. */
export function print(lines: readonly string[]) {
  if (lines.length) process.stdout.write(lines.join(EOL) + EOL)
}

/** Prints an answer as `--json` gives it. */
export function printJson(value: unknown) {
  process.stdout.write(JSON.stringify(value) + EOL)
}

type Fields_ = Readonly<Record<string, unknown>>

const isFields = (value: unknown): value is Fields_ =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown) =>
  typeof value === "string" ? value : value === null || value === undefined ? "" : String(value)
const record = (value: unknown): Fields_ => (isFields(value) ? value : {})
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

/** The list `name` of an answer. */
export function items(answer: unknown, name: string) {
  return list(record(answer)[name])
}

/** A field of an answer, as text. */
export function textOf(answer: unknown, name: string) {
  return text(record(answer)[name])
}

/** An account as one line: name, id, state, whether paused. */
export function accountLine(value: unknown) {
  const a = record(value)
  const until = typeof a.until === "number" ? ` until ${new Date(a.until).toISOString()}` : ""
  return [text(a.name), text(a.id), `${text(a.state)}${until}`, a.paused === true ? "paused for routing" : ""]
    .filter(Boolean)
    .join("  ")
}

/** An environment as one line. */
export function environmentLine(value: unknown) {
  const e = record(value)
  return [text(e.id), text(e.name), text(e.kind), text(e.state)].filter(Boolean).join("  ")
}

/** One line, at most `most` characters. */
function oneLine(value: string, most = 240) {
  const line = value.replace(/\s+/g, " ").trim()
  return line.length > most ? `${line.slice(0, most - 1)}…` : line
}

/** A session as one line: id, status, what it does, model, repository and branch, title. */
export function sessionLine(value: unknown) {
  const s = record(value)
  const state = [text(s.status), text(s.activity)].filter(Boolean).join("/")
  const where = text(s.repo) ? `${text(s.repo)}${text(s.branch) ? `@${text(s.branch)}` : ""}` : ""
  const by = record(s.started_by).own === true ? "  (started here)" : ""
  return [text(s.id), state, text(s.model), text(s.account), where, oneLine(text(s.title), 80)]
    .filter(Boolean)
    .join("  ")
    .concat(by)
}

/** A session's details, a line each. */
export function sessionLines(value: unknown) {
  const s = record(value)
  const usage = record(s.usage)
  const spend = Object.keys(usage).length
    ? `${text(usage.input_tokens)} in, ${text(usage.output_tokens)} out, ${text(usage.cache_read_tokens)} cache read, ${text(usage.cache_write_tokens)} cache write, $${text(usage.cost_usd)} at API prices`
    : ""
  return [
    ["Session", text(s.id)],
    ["Title", text(s.title)],
    ["Status", [text(s.status), text(s.activity)].filter(Boolean).join(", ")],
    ["Account", text(s.account)],
    [
      "Model",
      [
        text(s.model),
        text(s.served_model) && text(s.served_model) !== text(s.model) ? `answered by ${text(s.served_model)}` : "",
      ]
        .filter(Boolean)
        .join(", "),
    ],
    ["Repository", text(s.repo)],
    ["Branch", text(s.branch)],
    ["Environment", text(s.environment)],
    ["Context", s.context_tokens === null || s.context_tokens === undefined ? "" : `${text(s.context_tokens)} tokens`],
    ["Spend", spend],
    ["Started", text(s.created_at)],
    ["Link", text(s.url)],
  ].flatMap(([name, value]) => (value ? [`${`${name}:`.padEnd(13)}${value}`] : []))
}

/** An event's sequence number. */
export function sequence(value: unknown) {
  return Number(text(record(value).sequence_num)) || 0
}

/** One of a session's events as one line: its number, its kind and what it says. */
export function eventLine(value: unknown) {
  const e = record(value)
  const p = record(e.payload)
  const kind = [text(p.type) || text(e.event_type), text(p.subtype)].filter(Boolean).join("/")
  const message = record(p.message)
  const said = (() => {
    if (typeof message.content === "string") return message.content
    const blocks = list(message.content).map(record)
    if (blocks.length)
      return blocks
        .map((b) =>
          b.type === "text"
            ? text(b.text)
            : b.type === "tool_use"
              ? `[${text(b.name)}]`
              : b.type === "thinking"
                ? "[thinking]"
                : `[${text(b.type)}]`,
        )
        .join(" ")
    if (p.type === "result") return text(p.result)
    if (p.type === "control_response") return text(record(p.response).subtype)
    return ""
  })()
  return `#${text(e.sequence_num)}  ${kind}${said ? `  ${oneLine(said)}` : ""}`
}
