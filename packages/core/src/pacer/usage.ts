export * as PacerUsage from "./usage.js"

import { Clock, Effect, Option, Schema } from "effect"
import type { PacerHttp } from "./http.js"

// What is left of each model on CLIProxyPacer (`GET /pacer/v1/models/usage`), as the models tool shows it to an agent:
// the server works out every number, this writes them as short lines in this computer's time zone. A model whose logins
// are all refused or switched off left the server's list, and is still named here with the reason.

/** The list waits this long for the server at most; without its answer it comes without usage. */
const TIMEOUT = "2 seconds"
const DAY = 86_400
const HOUR = 3_600

/** The server may leave out what is empty. */
const Known = Schema.optional(Schema.NullOr(Schema.Finite))

/** One window that counts for a model; the times are Unix milliseconds. */
export const Window = Schema.Struct({
  seconds: Schema.Finite,
  /** Only where the length alone doesn't tell the window apart. */
  label: Schema.optional(Schema.NullOr(Schema.String)),
  /** Percent of the total over all accounts that serve the model. */
  left: Schema.Finite,
  /** Percent of that total used per hour now, by everything on the server. */
  pace: Known,
  reset: Known,
  out_until: Known,
  /** When nothing is left at exactly this pace; none when nothing is used or it is out already. */
  runs_out: Known,
})
export type Window = typeof Window.Type

export const Usage = Schema.Struct({
  /** Its readable name, where the server's list no longer has it. */
  name: Schema.optional(Schema.NullOr(Schema.String)),
  /** When a request is taken again: none while one is now, 0 when nobody knows. */
  out_until: Known,
  /** Why it is out and since when, where the server knows; a reason this version doesn't know is left out. */
  why: Schema.optional(Schema.NullOr(Schema.String)),
  since: Known,
  windows: Schema.optional(Schema.NullOr(Schema.Array(Window))),
})
export type Usage = typeof Usage.Type

// Each model is read on its own, so that one of another shape loses only itself.
const Answer = Schema.Struct({ models: Schema.Record(Schema.String, Schema.Unknown) })
const decodeUsage = Schema.decodeUnknownOption(Usage)

export interface Texts {
  readonly name?: string
  readonly out?: string
  readonly usage?: ReadonlyArray<string>
}

const REASONS: Readonly<Record<string, string>> = {
  used_up: "its accounts are used up",
  blocked: "the provider has blocked its account for its terms of service",
  refused: "the provider refuses its login",
  switched_off: "its login is switched off on CLIProxyPacer",
}

/** Each model's texts by its id; none from a server without the route, or one that fails or doesn't answer in time. */
export const read = Effect.fn("PacerUsage.read")(function* (
  http: PacerHttp.Interface,
  headers?: Readonly<Record<string, string>>,
) {
  const answer = yield* http.get("/pacer/v1/models/usage", Answer, { timeout: TIMEOUT, headers }).pipe(
    Effect.map((answer) => answer.body.models),
    Effect.catch((error) =>
      Effect.logDebug("could not read the models' usage", { reason: error.message }).pipe(Effect.as({})),
    ),
  )
  const now = yield* Clock.currentTimeMillis
  return new Map(
    Object.entries<unknown>(answer).flatMap(([id, entry]) =>
      Option.match(decodeUsage(entry), { onNone: () => [], onSome: (usage) => [[id, texts(usage, now)] as const] }),
    ),
  )
})

export function texts(usage: Usage, now: number): Texts {
  return {
    ...(usage.name ? { name: usage.name } : {}),
    ...(usage.out_until == null ? {} : { out: out(usage, usage.out_until, now) }),
    ...(usage.windows?.length ? { usage: usage.windows.map((window) => line(window, now)) } : {}),
  }
}

function out(usage: Usage, until: number, now: number) {
  const reason = usage.why ? REASONS[usage.why] : undefined
  if (reason === undefined) return until === 0 ? "OUT" : `OUT until ${time(until, now)}`
  const since = usage.since == null ? "OUT" : `OUT since ${time(usage.since, now)}`
  if (until === 0) return `${since}, no end known: ${reason}`
  // A login the provider doesn't take is only tried again then: nobody knows whether it is taken.
  if (usage.why === "blocked" || usage.why === "refused") return `${since}, tried again at ${time(until, now)}: ${reason}`
  return `${since}${usage.since == null ? "" : ","} until ${time(until, now)}: ${reason}`
}

function line(window: Window, now: number) {
  const name = `${length(window.seconds)}${window.label ? ` ${window.label}` : ""}: ${percent(window.left)} left`
  if (window.runs_out == null) return window.reset == null ? name : `${name}, resets ${time(window.reset, now)}`
  const out = `${name}${window.pace == null ? "" : `, ${pace(window.pace)}`}, runs out ${time(window.runs_out, now)}`
  if (window.reset == null) return out
  return `${out}, ${window.runs_out < window.reset ? "before" : "after"} the reset at ${time(window.reset, now)}`
}

function length(seconds: number) {
  if (seconds % DAY === 0) return `${seconds / DAY}d`
  if (seconds % HOUR === 0) return `${seconds / HOUR}h`
  return `${Math.round(seconds / 60)}m`
}

function percent(left: number) {
  return left > 0 && left < 1 ? "<1%" : `${Math.floor(left)}%`
}

function pace(perHour: number) {
  return perHour > 0 && perHour < 0.1 ? "<0.1%/h" : `${Number(perHour.toFixed(1))}%/h`
}

const month = new Intl.DateTimeFormat("en-US", { month: "short" })

/** The time on this computer's clock, with the date when that isn't today's. */
function time(at: number, now: number) {
  const date = new Date(at)
  const clock = [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":")
  return date.toDateString() === new Date(now).toDateString() ? clock : `${date.getDate()} ${month.format(date)} ${clock}`
}
