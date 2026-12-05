import { Effect, Schema } from "effect"
import { due, giveWay, SLICE_CHARS } from "./event-loop.js"

export const Json = Schema.fromJsonString(Schema.Unknown)
export const decodeJson = Schema.decodeUnknownSync(Json)
export const encodeJson = Schema.encodeSync(Json)

/** A request body, its messages, their fields, and the parts of a message's content; each deeper value is one piece. */
const SPLIT_DEPTH = 4

/**
 * `encodeJson`'s string, built a piece at a time, giving way to the event loop (`EventLoop.giveWay`) before it starts,
 * between pieces, and after they are joined. A request body holds the whole conversation: one of 20 MB, a long chat
 * with its pictures, took 40-56 ms to encode in one call, while every other request, event and timer of the process
 * waited. Plain objects and arrays down to `SPLIT_DEPTH` are encoded member by member, with `JSON.stringify`'s own
 * rules for members it leaves out or writes as `null`; any other value is one `JSON.stringify` call, as `encodeJson`
 * makes. The string is `encodeJson`'s for any value whose `toJSON` methods ignore the key they are given, as `Date`'s
 * does.
 */
export const encodeJsonInSlices = (value: unknown) =>
  Effect.gen(function* () {
    if (!splittable(value)) return encodeJson(value)
    yield* giveWay
    const slices: string[] = []
    const pieces: string[] = []
    for (const piece of members(value, SPLIT_DEPTH)) {
      pieces.push(piece)
      if (!due()) continue
      // Each slice joins its own pieces: one join of a long request's ten thousand pieces took 18 ms.
      slices.push(pieces.splice(0).join(""))
      yield* giveWay
    }
    const text = [...slices, ...pieces].join("")
    yield* giveWay
    return text
  })

/**
 * `encodeJson`'s string for a request whose messages carry about `chars` characters (`requestChars`): in slices from
 * `SLICE_CHARS` on, in one call below, as before, which costs half the CPU and never gives the event loop a turn.
 */
export const encodeJsonFor = (value: unknown, chars: number) =>
  chars >= SLICE_CHARS ? encodeJsonInSlices(value) : Effect.sync(() => encodeJson(value))

const splittable = (value: unknown): value is object => {
  if (typeof value !== "object" || value === null || "toJSON" in value) return false
  const prototype = Object.getPrototypeOf(value)
  return Array.isArray(value) ? prototype === Array.prototype : prototype === Object.prototype || prototype === null
}

/** The JSON text of a plain object or array in pieces: each member is its own, split again while `depth` lasts. */
function* members(value: object, depth: number): Generator<string> {
  const list = Array.isArray(value)
  const entries: Iterable<readonly [number | string, unknown]> = list ? value.entries() : Object.entries(value)
  yield list ? "[" : "{"
  const written = { count: 0 }
  for (const [key, member] of entries) {
    const nested = depth > 1 && splittable(member)
    // JSON.stringify's own rules, which encodeJson applies: undefined, a function or a symbol has no JSON text. An
    // object leaves such a member out; an array writes `null` in its place.
    const text: string | undefined = nested ? "" : JSON.stringify(member)
    if (text === undefined && !list) continue
    yield `${written.count++ > 0 ? "," : ""}${list ? "" : `${JSON.stringify(key)}:`}`
    if (nested) yield* members(member, depth - 1)
    else yield text ?? "null"
  }
  yield list ? "]" : "}"
}
