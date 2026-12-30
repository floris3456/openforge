export * as ReadAhead from "./read-ahead.js"

import { StoreUnit } from "./store-unit.js"

// openforge (task hwhy5dzpn3xr): what a turn reads after each of its events is nearly always the same: the chat's row,
// its inbox, the credentials. The store thread is told with the event which reads followed it before, runs them right
// after it and answers both at once, so those reads take no round trip of their own (StoreThread). Learned from the
// turns themselves, by the event and the one before it, so nothing names the reads and a new one joins by itself.
// A guess costs a wrong one a few microseconds on the thread; what a step gets is only ever used while nothing wrote
// what it read (StepReads).

// A request that asks the same of each chat, such as a prompt's admission, does so as well: with its first read go the
// others that such requests made before (StepReads.request).

/** A read as the thread runs it: its SQL, its parameters and its flags. */
export type Read = readonly [sql: string, params: ReadonlyArray<unknown>, flags: number]

/** Stands for one of the names a turn or request is about, such as its chat, in a learned read's parameters, also inside
 *  a longer text such as a key. */
const slot = (index: number) => `\u0000${index}\u0000`

/** A learned read goes once it wasn't asked for this many times in a row. */
const UNASKED = 3
/** The most reads that go with one event. */
const MOST = 32
/** The most reads seen once that are kept to see whether they come again. */
const SEEN = 64

/** A unit, such as a step's whole history, costs far more than a row, and so does a read of all of a chat's messages
 *  (`ofWhole`) or of those from a place in its history on (`ofStretch`) in any other chat: these go only for the chat
 *  that asked for the very same one twice, and stop with the first time it wasn't asked for. */
const UNIT_UNASKED = 1
/** The most places kept of chats' units, the oldest going first. */
const UNIT_PLACES = 1_000

interface Learned {
  readonly read: Read
  unasked: number
}

interface Place {
  readonly reads: Map<string, Learned>
  /** Reads that came once: those naming a message or a call never come again. */
  readonly seen: Set<string>
}

export interface Plan {
  readonly places: Map<string, Place>
  /** The units and stretches that came after a place, by the place and its chat. */
  readonly units: Map<string, Place>
}

export const make = (): Plan => ({ places: new Map(), units: new Map() })

const keyOf = (read: Read) => `${read[2]}\u0000${read[0]}\u0000${JSON.stringify(read[1])}`

const replaced = (read: Read, change: (param: string) => string): Read => [
  read[0],
  read[1].map((param) => (typeof param === "string" ? change(param) : param)),
  read[2],
]

const generalOf = (read: Read, names: ReadonlyArray<string>) =>
  replaced(read, (param) => names.reduce((text, name, index) => text.replaceAll(name, slot(index)), param))

/**
 * Whether a number in it may mark a place in a chat's history (`seq >= ?`): any but a `limit` and one matched exactly.
 * Of another chat it can mean nearly all of it: one such read held the thread for 11 s, before each answer in that chat.
 */
const ofStretch = ([sql, params]: Read) => {
  let end = -1
  return params.some((param) => {
    end = sql.indexOf("?", end + 1)
    return typeof param === "number" && !/(?:\blimit|[^<>!]=)\s*$/i.test(sql.slice(Math.max(0, end - 16), end))
  })
}

/**
 * Whether it goes over all of a chat's messages: from the tables that hold them, with neither a limit nor anything that
 * holds it to some of them. Only a chat never compacted, whose history is all in view, asks for one: run ahead in a chat
 * of 40,000 messages it held each step up for 4 to 7 s.
 */
const ofWhole = ([sql]: Read) =>
  /\bfrom\s+"?session_(?:message|part)\b/i.test(sql) &&
  !/\blimit\b|\b(?:seq|id|message_id)"?\s*(?:[<>=]|in\b)/i.test(sql)

const chatsOwn = (read: Read) => StoreUnit.isRead(read[0]) || ofStretch(read) || ofWhole(read)

const unitsAt = (place: string, names: ReadonlyArray<string>) => `${names[0]} ${place}`

/** The reads that go with what opens `place`, for these names. */
export const at = (plan: Plan, place: string, names: ReadonlyArray<string>): ReadonlyArray<Read> => {
  const named = (param: string) => names.reduce((text, name, index) => text.replaceAll(slot(index), name), param)
  return [plan.places.get(place), plan.units.get(unitsAt(place, names))].flatMap((learned) =>
    learned ? [...learned.reads.values()].map(({ read }) => replaced(read, named)) : [],
  )
}

const opened = (places: Map<string, Place>, key: string, most = Number.POSITIVE_INFINITY) => {
  const place = places.get(key) ?? { reads: new Map(), seen: new Set() }
  places.delete(key)
  places.set(key, place)
  if (places.size > most) places.delete(places.keys().next().value!)
  return place
}

/** Takes in a read that was asked for: on its second sighting it goes along. */
const join = (place: Place, key: string, read: Read) => {
  const known = place.reads.get(key)
  if (known) return void (known.unasked = 0)
  if (place.seen.delete(key)) {
    if (place.reads.size < MOST) place.reads.set(key, { read, unasked: 0 })
    return
  }
  place.seen.add(key)
  if (place.seen.size > SEEN) place.seen.delete(place.seen.values().next().value!)
}

/** Learns what was asked for after `place`: `asked` are the reads there, whether they were read ahead or not. */
export const learn = (plan: Plan, place: string, names: ReadonlyArray<string>, asked: Iterable<Read>) => {
  const rows = { place: opened(plan.places, place), keys: new Set<string>(), unasked: UNASKED }
  const units = {
    place: plan.units.get(unitsAt(place, names)),
    keys: new Set<string>(),
    unasked: UNIT_UNASKED,
  }
  for (const item of asked) {
    // A number too large for JSON names one row, which no other turn reads.
    if (item[1].some((param) => typeof param === "bigint")) continue
    const unit = chatsOwn(item)
    if (unit) units.place ??= opened(plan.units, unitsAt(place, names), UNIT_PLACES)
    const { place: learned, keys } = unit ? units : rows
    const read = generalOf(item, names)
    const key = keyOf(read)
    keys.add(key)
    join(learned!, key, read)
  }
  for (const { place: learned, keys, unasked } of [rows, units])
    for (const [key, item] of learned?.reads ?? []) {
      if (keys.has(key)) continue
      if (++item.unasked >= unasked) learned!.reads.delete(key)
    }
}

/** Takes in a read that came once its place was learned already, as from what reacts to a turn's last event. */
export const late = (plan: Plan, place: string, names: ReadonlyArray<string>, item: Read) => {
  if (chatsOwn(item) || item[1].some((param) => typeof param === "bigint")) return
  const read = generalOf(item, names)
  join(opened(plan.places, place), keyOf(read), read)
}
