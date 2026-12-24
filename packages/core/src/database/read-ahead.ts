export * as ReadAhead from "./read-ahead.js"

// openforge (task hwhy5dzpn3xr): what a turn reads after each of its events is nearly always the same: the chat's row,
// its inbox, the credentials. The store thread is told with the event which reads followed it before, runs them right
// after it and answers both at once, so those reads take no round trip of their own (StoreThread). Learned from the
// turns themselves, by the event and the one before it, so nothing names the reads and a new one joins by itself.
// A guess costs a wrong one a few microseconds on the thread; what a step gets is only ever used while nothing wrote
// what it read (StepReads).

/** A read as the thread runs it: its SQL, its parameters and its flags. */
export type Read = readonly [sql: string, params: ReadonlyArray<unknown>, flags: number]

/** Stands for the turn's chat in a learned read's parameters, also inside a longer text such as a key. */
const CHAT = "\u0000chat\u0000"

/** A learned read goes once it wasn't asked for this many times in a row. */
const UNASKED = 3
/** The most reads that go with one event. */
const MOST = 32
/** The most reads seen once that are kept to see whether they come again. */
const SEEN = 64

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
}

export const make = (): Plan => ({ places: new Map() })

const keyOf = (read: Read) => `${read[2]}\u0000${read[0]}\u0000${JSON.stringify(read[1])}`

const generalOf = (read: Read, sessionID: string): Read => [
  read[0],
  read[1].map((param) => (typeof param === "string" ? param.replaceAll(sessionID, CHAT) : param)),
  read[2],
]

/** The reads that go with the event that opens `place`, for a chat. */
export const at = (plan: Plan, place: string, sessionID: string): ReadonlyArray<Read> => {
  const learned = plan.places.get(place)
  if (!learned) return []
  return [...learned.reads.values()].map(({ read }) => [
    read[0],
    read[1].map((param) => (typeof param === "string" ? param.replaceAll(CHAT, sessionID) : param)),
    read[2],
  ])
}

/** Learns what a turn asked for after `place`: `asked` are its reads there, whether they came with the event or not. */
export const learn = (plan: Plan, place: string, sessionID: string, asked: Iterable<Read>) => {
  const learned = plan.places.get(place) ?? { reads: new Map(), seen: new Set() }
  plan.places.set(place, learned)
  const keys = new Set<string>()
  for (const item of asked) {
    // A number too large for JSON names one row, which no other turn reads.
    if (item[1].some((param) => typeof param === "bigint")) continue
    const read = generalOf(item, sessionID)
    const key = keyOf(read)
    keys.add(key)
    if (learned.reads.has(key)) continue
    if (learned.seen.delete(key)) {
      if (learned.reads.size < MOST) learned.reads.set(key, { read, unasked: 0 })
      continue
    }
    learned.seen.add(key)
    if (learned.seen.size > SEEN) learned.seen.delete(learned.seen.values().next().value!)
  }
  for (const [key, item] of learned.reads) {
    item.unasked = keys.has(key) ? 0 : item.unasked + 1
    if (item.unasked >= UNASKED) learned.reads.delete(key)
  }
}
