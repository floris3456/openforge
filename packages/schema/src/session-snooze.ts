export * as SessionSnooze from "./session-snooze.js"

import { Option, Schema } from "effect"

// openforge (workspace spec `docs/specs/check-snooze.md`): a check openforge adds at the end of a turn, a synthetic
// message whose metadata says `snooze: true`, can be held off in one chat until a time. The chat's metadata keeps
// `snoozed: { <the check's metadata.source>: <until, epoch ms> }`; only the `session.snoozed` event changes it, so a
// metadata write from a stale read, a child or a fork never carries it. The helpers take any record of the metadata's
// shape, as the server and the clients each type it.

type Metadata = Readonly<Record<string, unknown>>

/** The session metadata key that holds the snoozes. */
export const KEY = "snoozed"
/** The key a check's message metadata sets to `true` to get the snooze button. */
export const MARK = "snooze"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** The shortest and longest snooze a typed time may ask for. */
export const MIN = MINUTE
export const MAX = 30 * DAY

/** The fixed choices, in the order they are offered. */
export const presets = [
  { label: "1 hour", duration: HOUR },
  { label: "8 hours", duration: 8 * HOUR },
  { label: "1 day", duration: DAY },
] as const

/** What the typed field says when it can't use what was typed. */
export const hint = "Type a time such as 90m, 3h or 2d"

const Stored = Schema.Record(Schema.String, Schema.Number)
const decodeStored = Schema.decodeUnknownOption(Stored)

/** Every snooze the metadata keeps, by check, past ones included. */
export function all(metadata: Metadata | null | undefined): Readonly<Record<string, number>> {
  return Option.getOrElse(decodeStored(metadata?.[KEY]), () => ({}))
}

/** Until when the check is snoozed in the chat, or undefined when it is not (any more) at `now`. */
export function until(metadata: Metadata | null | undefined, source: string, now: number) {
  const time = all(metadata)[source]
  return time !== undefined && time > now ? time : undefined
}

/** Whether a message's metadata asks for the snooze button, with the check it names. */
export function snoozable(metadata: Metadata | undefined) {
  if (metadata?.[MARK] !== true) return undefined
  return typeof metadata.source === "string" ? metadata.source : undefined
}

/** The metadata with one check's snooze set to `time`, or ended when it is null; past snoozes are dropped. */
export function set<M extends Metadata>(
  metadata: M | null | undefined,
  input: { readonly source: string; readonly until: number | null; readonly now: number },
): M | null {
  const kept = Object.entries(all(metadata)).filter(([source, time]) => source !== input.source && time > input.now)
  const snoozes = Object.fromEntries(input.until === null ? kept : [...kept, [input.source, input.until]])
  const rest = Object.entries(metadata ?? {}).filter(([key]) => key !== KEY)
  const next = Object.fromEntries(Object.keys(snoozes).length > 0 ? [...rest, [KEY, snoozes]] : rest)
  return Object.keys(next).length > 0 ? (next as M) : null
}

/** `incoming` with the snoozes `stored` holds instead of its own: only `session.snoozed` changes them. */
export function keep<M extends Metadata>(
  incoming: M | null | undefined,
  stored: Metadata | null | undefined,
): M | null {
  const rest = Object.entries(incoming ?? {}).filter(([key]) => key !== KEY)
  const held = stored?.[KEY]
  const next = Object.fromEntries(held === undefined ? rest : [...rest, [KEY, held]])
  return Object.keys(next).length > 0 ? (next as M) : null
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** When a snooze ends, in local time: `15:30` today, `Tue 09:00` within the week, else `Dec 20 09:00`. */
export function when(until: number, now: number) {
  const end = new Date(until)
  const start = new Date(now)
  const clock = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`
  if (end.toDateString() === start.toDateString()) return clock
  if (until - now < 6 * DAY) return `${DAYS[end.getDay()]} ${clock}`
  return `${MONTHS[end.getMonth()]} ${end.getDate()} ${clock}`
}

/** A typed time, one whole number and a unit (`90m`, `3h`, `2d`), in milliseconds; undefined when it can't be used. */
export function parse(text: string) {
  const match = /^(\d+)\s*([mhd])$/.exec(text.trim().toLowerCase())
  if (!match) return undefined
  const duration = Number(match[1]) * { m: MINUTE, h: HOUR, d: DAY }[match[2] as "m" | "h" | "d"]
  return duration >= MIN && duration <= MAX ? duration : undefined
}
