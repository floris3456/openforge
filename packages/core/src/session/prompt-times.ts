export * as PromptTimes from "./prompt-times.js"

import { StatementWaits } from "../database/statement-waits.js"

// openforge (task rtnfxfdc42c5): how long each message a person sends waits, from Enter until it is in the chat and until
// the answer's first words, and what that time went into. Whoever does a part of the way says so as it ends, and the time
// since the part before is that part's: nothing is waited for and nothing is read. The service writes it in its record
// (packages/cli/src/service-recorder.ts); where nobody listens, nothing is kept.
//
// A chat at rest starts its turn with the message. A chat at work takes it after the step under way, by design: that time
// is one part of its own (`UNDER_WAY`), with nothing of what the step did in it.

export interface Part {
  readonly what: string
  readonly ms: number
  /** How much of it the database held it up. */
  readonly database: number
}

export interface Times {
  readonly chat: string
  readonly message: string
  /**
   * What the chat did as the message came: a queued one waits for all its work, not for the step alone. `restart`:
   * another run of the service took the message in, this one delivered it.
   */
  readonly chatWas: "at rest" | "at work" | "at work, queued" | "restart"
  /** In milliseconds since Enter: until the message was in the chat, and until the answer's first words, if any came. */
  readonly recorded: number
  readonly words?: number
  readonly parts: ReadonlyArray<Part>
  /** The statement that held it up longest, and in which part. */
  readonly statement?: StatementWaits.Statement & { readonly during: string }
}

/**
 * What a step of a chat waited for until its request could leave, whoever or whatever it is for: a wait of `LONG_MS` or
 * more, which no person's message tells of already.
 */
export interface StepTimes {
  readonly chat: string
  /** In milliseconds, without what the model takes: its answers, a summary, and the way to it. */
  readonly waited: number
  readonly parts: ReadonlyArray<Part>
  readonly statement?: Times["statement"]
}

/** How long a step or a folder waits before the service's record tells of it. */
export const LONG_MS = 1_000

const UNDER_WAY = "the work under way"
const COMPACTING = "compacting"
const SENDING = "sending"
const MODEL = "the model"
const BUILDING = "building the request"
/** The model's part of a step. */
const MODELS = new Set([COMPACTING, SENDING, MODEL])

interface Waiting {
  readonly chat: string
  readonly message: string
  readonly chatWas: Times["chatWas"]
  readonly entered: number
  readonly parts: Map<string, { ms: number; database: number }>
  readonly watch: StatementWaits.Watch
  /** When its latest part ended. */
  at: number
  /** What the chat's turn does now is done for it. */
  followed: boolean
  recorded?: number
  statement?: Times["statement"]
}

const waiting = new Map<string, Waiting>()
/** Each chat's step whose request hasn't been answered yet. */
const steps = new Map<string, Waiting>()
const listener: { hear?: (times: Times) => void; hearStep?: (times: StepTimes) => void } = {}

/** Has `hear` told each message's times once they are known; what it gives back ends that. */
export const listen = (hear: (times: Times) => void) => {
  listener.hear = hear
  return () => {
    if (listener.hear === hear) listener.hear = undefined
  }
}

/** Has `hear` told of each step that waited long; what it gives back ends that. */
export const listenSteps = (hear: (times: StepTimes) => void) => {
  listener.hearStep = hear
  return () => {
    if (listener.hearStep === hear) listener.hearStep = undefined
  }
}

/** The milliseconds an id's time counts up to before it starts again. */
const PERIOD = 2 ** 36

/** When a message's id was made, as Enter was pressed: undefined for an id that isn't openforge's (`Identifier`). */
export const entered = (id: string, now: number) => {
  const time = /^msg_([0-9a-f]{12})/.exec(id)?.[1]
  if (time === undefined) return undefined
  const ms = Math.floor(Number.parseInt(time, 16) / 0x1000)
  return ms + Math.round((now - ms) / PERIOD) * PERIOD
}

const make = (chat: string, message: string, chatWas: Times["chatWas"], came: number, way: string) => {
  const sent = entered(message, came) ?? came
  const made: Waiting = {
    chat,
    message,
    chatWas,
    entered: sent,
    parts: new Map(),
    watch: StatementWaits.watch(chat, message, sent, came),
    at: sent,
    followed: false,
  }
  waiting.set(message, made)
  end(made, way, came)
  return made
}

const end = (item: Waiting, what: string, now = Date.now()) => {
  const part = item.parts.get(what) ?? { ms: 0, database: 0 }
  item.parts.set(what, part)
  part.ms += now - item.at
  item.at = now
  const waited = StatementWaits.take(item.watch)
  if (what === UNDER_WAY) return
  part.database += waited.ms
  if (waited.longest && waited.longest.took > (item.statement?.took ?? 0))
    item.statement = { ...waited.longest, during: what }
}

const tell = (item: Waiting, words?: number) => {
  forget(item.message)
  listener.hear?.({
    chat: item.chat,
    message: item.message,
    chatWas: item.chatWas,
    recorded: item.recorded! - item.entered,
    ...(words === undefined ? {} : { words: words - item.entered }),
    parts: [...item.parts].map(([what, part]) => ({ what, ...part })),
    ...(item.statement ? { statement: item.statement } : {}),
  })
}

const of = (chat: string) => [...waiting.values()].filter((item) => item.chat === chat)

/** A person's message came in: gives whether it is measured from here on. */
export const came = (chat: string, message: string, chatWas: Times["chatWas"]) => {
  if (!listener.hear || waiting.has(message)) return false
  make(chat, message, chatWas, Date.now(), "the way here")
  return true
}

/** A part of taking the message in ended. */
export const part = (message: string, what: string) => {
  const item = waiting.get(message)
  if (item) end(item, what)
}

/** From now on the chat's turn has the message. */
export const handed = (message: string) => {
  const item = waiting.get(message)
  if (item) item.watch.handed = true
}

/** The message doesn't come into the chat: it was there already, was refused or was taken back. */
export const forget = (message: string) => {
  const item = waiting.get(message)
  if (!item) return
  waiting.delete(message)
  StatementWaits.unwatch(item.watch)
}

/** The chat's turn is where it takes in what waits. */
export const boundary = (chat: string) => {
  if (waiting.size === 0) return
  for (const item of of(chat)) {
    if (!item.watch.handed || item.recorded !== undefined) continue
    end(item, item.chatWas === "at rest" ? "starting the turn" : UNDER_WAY)
    item.followed = true
  }
}

/** The chat's turn took in what it takes in now: what is still waiting waits for the step that follows. */
export const delivered = (chat: string) => {
  if (waiting.size === 0) return
  for (const item of of(chat)) if (item.recorded === undefined) item.followed = false
}

/** The chat's turn comes to where a pause of the service holds it, which is no wait of its own. */
export const rests = (chat: string) => {
  const item = steps.get(chat)
  if (item) end(item, "starting the turn")
}

/** The chat's turn goes on from there, to its next step. */
export const goesOn = (chat: string) => {
  if (!listener.hearStep) return
  const now = Date.now()
  const known = steps.get(chat)
  if (known) {
    known.at = now
    return
  }
  const watch = StatementWaits.watch(chat, `the step of ${chat}`, now, now)
  watch.handed = true
  steps.set(chat, {
    chat,
    message: "",
    chatWas: "at work",
    entered: now,
    parts: new Map(),
    watch,
    at: now,
    followed: true,
  })
}

/** The step's request was answered, or it had none: `told`, a person's message told of the wait. */
const stepOver = (chat: string, what: string, told: boolean) => {
  const item = steps.get(chat)
  if (!item) return
  end(item, what)
  steps.delete(chat)
  StatementWaits.unwatch(item.watch)
  const parts = [...item.parts].flatMap(([what, part]) => (MODELS.has(what) ? [] : [{ what, ...part }]))
  const waited = parts.reduce((sum, part) => sum + part.ms, 0)
  if (told || waited < LONG_MS) return
  listener.hearStep?.({ chat, waited, parts, ...(item.statement ? { statement: item.statement } : {}) })
}

/** The step's request ended: a next one of the same step waits from here on. */
export const answered = (chat: string) => {
  const item = steps.get(chat)
  if (item) end(item, MODEL)
}

/** A part of the chat's turn ended. */
export const step = (chat: string, what: string) => {
  const own = steps.get(chat)
  if (own) end(own, what)
  if (waiting.size === 0) return
  for (const item of of(chat)) if (item.followed) end(item, what)
}

/** A person's message is in the chat. `came`: when a service took it in, for one that waited in the store. */
export const recorded = (chat: string, message: string, came = Date.now()) => {
  if (!listener.hear) return
  const known = waiting.get(message)
  const item = known ?? make(chat, message, "restart", came, "the way here")
  end(item, known ? (item.followed ? "storing" : UNDER_WAY) : "until this run of the service")
  item.recorded = item.at
  item.followed = true
  item.watch.handed = true
}

/** The answer's first words came. `reached`: when its request reached the model, where that is known. */
export const words = (chat: string, reached?: number) => {
  const told = { any: false }
  for (const item of waiting.size === 0 ? [] : of(chat)) {
    if (item.recorded === undefined) continue
    if (reached !== undefined && reached > item.at) end(item, SENDING, reached)
    end(item, MODEL)
    tell(item, item.at)
    told.any = true
  }
  stepOver(chat, MODEL, told.any)
}

/** The chat's turn ended: a message in the chat without an answer gets none. */
export const ended = (chat: string) => {
  // One whose request had left waited for the model.
  stepOver(chat, steps.get(chat)?.parts.has(BUILDING) ? MODEL : "until the turn ended", false)
  if (waiting.size === 0) return
  for (const item of of(chat)) {
    if (item.recorded === undefined) continue
    end(item, "until the turn ended")
    tell(item)
  }
}
