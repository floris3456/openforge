import path from "node:path"
import { Worker } from "node:worker_threads"
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect } from "bun:test"
import { Effect, type Scope } from "effect"
import { it } from "../../core/test/lib/effect"
import { PromptTimes } from "../src/prompt-times"
import { useOwnThread } from "../../core/test/fixture/own-thread"
import { chat } from "./fixture/turns"

// The store thread is off by default: this test counts its round trips, so it turns it on. A step's reads are reused
// for half a second (StepReads): on a busy machine a slower turn read again what a quick one reused (88.3 round trips a
// tool turn against 88, 20 Dec 2026 on the 5090), so the count takes them as reusable for a minute.
// The tests' comparison of a kept history with a full read (`core/test/isolation.ts`) is off: a service doesn't make it,
// and its reads would count.
// How long each message waits is measured, as a service does it: that asks the store for nothing.
useOwnThread(true)
const measured = { messages: 0, stop: () => {} }
const switched = {
  age: process.env.OPENFORGE_STEP_READS_MAX_AGE_MS,
  check: process.env.OPENFORGE_KEPT_HISTORY_CHECK,
}
beforeAll(() => {
  measured.stop = PromptTimes.listen(() => void measured.messages++)
  process.env.OPENFORGE_STEP_READS_MAX_AGE_MS = "60000"
  process.env.OPENFORGE_KEPT_HISTORY_CHECK = "0"
})
afterAll(() => {
  measured.stop()
  if (switched.age === undefined) delete process.env.OPENFORGE_STEP_READS_MAX_AGE_MS
  else process.env.OPENFORGE_STEP_READS_MAX_AGE_MS = switched.age
  if (switched.check === undefined) delete process.env.OPENFORGE_KEPT_HISTORY_CHECK
  else process.env.OPENFORGE_KEPT_HISTORY_CHECK = switched.check
})

// openforge (task 30sr9bzsn6xm): how many SQLite statements a chat's turn makes. Each one is a round trip to the
// store, so this fails when a change adds to a turn's statements; lower TURN_STATEMENTS when one takes some away.
// On the store thread a step answers its repeated reads once, while nothing they read from was written since
// (`StepReads`, the lead's ruling of 20 Dec 2026 that replaced the "exact reads only" of 18 Dec): a write clears it at
// once, and nothing carries from one step to the next.
// 103 until a prompt to a chat at rest was stored in one transaction with its turn's start and its delivery (task
// e6satmz6yr7f).
const TURN_STATEMENTS = 99
// On CLIProxyPacer's route, whose steps read more: a statement added there alone passed unnoticed in 0.0.161 (task
// 7vj4w2mryg37). When this fails, a change added a statement to every turn on that route: take what it reads from what
// the step has loaded already, or join it to a read the step makes. Raise the number only when neither works, with the
// reason here, once the load check's cpp mode passes against the release before.
// 114 until upstream's v2.6.7: a prompt now also rings its chat's doorbell (`SessionDoorbell`), one update in the
// prompt's own transaction, so that a crash before the turn starts still wakes the chat. The nine other statements that
// came with it are gone. 115 until a turn's end stopped reading the whole history to see that no summary is due (task
// hwhy5dzpn3xr). 106 until the prompt, the start and the delivery were one transaction, as above.
const PACER_TURN_STATEMENTS = 102
// On the store thread (a store file), the statements sent to it, each one hop and back: a transaction's BEGIN goes with
// its first statement, and a step's repeated reads go once, so it takes fewer than TURN_STATEMENTS.
// Once a chat's turns are alike: what they read goes along with their events, from the third one on (`ReadAhead`), and
// events that come together go together. The owner's bound for it is 10 (his ruling of 20 Dec 2026). It takes 9:
// the prompt's two reads, the turn's first one, the prompt with the start and the delivery, the step's start, its first
// token with the text's start, the text's end with the reply's, the step's end, the turn's end. Never raise it.
const TURN_ROUND_TRIPS = 9
// A turn that calls a tool and then answers: two steps. 16 while the call it counted was refused: a file that is read
// takes one more. 17 until the prompt, the start and the delivery went together.
const TOOL_TURN_ROUND_TRIPS = 16

/** Counts the statements the store runs: every one is prepared, or found prepared, through `Database#query`. */
const counting = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Database.prototype.query
    const count = { statements: 0 }
    Database.prototype.query = function (this: Database, text: string) {
      count.statements++
      return original.call(this, text)
    } as typeof original
    return { count, original }
  }),
  ({ original }) => Effect.sync(() => void (Database.prototype.query = original)),
)

/** Counts what is sent to a store thread: a statement, an array that starts with its SQL, or an event sent whole. */
const roundTrips = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Worker.prototype.postMessage
    const count = { statements: 0, sent: new Array<string>() }
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: never[]) {
      if (Array.isArray(message) ? typeof message[0] === "string" : typeof message === "object" && message !== null) {
        count.statements++
        count.sent.push(JSON.stringify(message).slice(0, 300))
      }
      return original.call(this, message, ...rest)
    } as typeof original
    return { count, original }
  }),
  ({ original }) => Effect.sync(() => void (Worker.prototype.postMessage = original)),
)

/** The statements a turn makes, after the first, counted as `counter` counts them, with the store at `store`. */
const perTurn = (
  store: (tmp: string) => string,
  counter: Effect.Effect<
    { readonly count: { readonly statements: number; readonly sent?: ReadonlyArray<string> } },
    never,
    Scope.Scope
  >,
  prompt = (n: number) => `turn ${n}`,
  provider = "fake",
  /** Turns of the counted kind before the count. */
  alike = 0,
  /** Over it, the last turn's round trips are told: what a change added shows at once. */
  most = Infinity,
) =>
  Effect.gen(function* () {
    const { turn, settled } = yield* chat(store, provider)
    // The first turn starts what a chat starts once; the next ones are counted.
    yield* turn("first")
    for (let n = 0; n < alike; n++) yield* turn(prompt(-1 - n))
    yield* settled
    const { count } = yield* counter
    const turns = 3
    const before = count.statements
    for (let n = 0; n < turns; n++) yield* turn(prompt(n))
    yield* settled
    const after = count.statements
    // What asking whether it has settled takes itself.
    yield* settled
    const each = (after - (count.statements - after) - before) / turns
    expect(measured.messages).toBeGreaterThanOrEqual(turns)
    if (each > most) console.log(count.sent?.slice(after - Math.ceil(each) - 1, after).join("\n"))
    return each
  }).pipe(Effect.scoped)

it.live(
  "a chat's turn runs no more SQLite statements than it did",
  () =>
    Effect.gen(function* () {
      const statements = yield* perTurn(() => ":memory:", counting)
      console.log(`statements per turn: ${statements}`)
      expect(statements).toBeLessThanOrEqual(TURN_STATEMENTS)
    }),
  60_000,
)

it.live(
  "a chat's turn through CLIProxyPacer runs no more SQLite statements than it did",
  () =>
    Effect.gen(function* () {
      const statements = yield* perTurn(() => ":memory:", counting, undefined, "cliproxypacer")
      console.log(`statements per turn through CLIProxyPacer: ${statements}`)
      expect(statements).toBeLessThanOrEqual(PACER_TURN_STATEMENTS)
    }),
  60_000,
)

it.live(
  "a chat's turn sends no more statements to the store thread than it did",
  () =>
    Effect.gen(function* () {
      const sent = yield* perTurn(
        (tmp) => path.join(tmp, "store.db"),
        roundTrips,
        undefined,
        undefined,
        4,
        TURN_ROUND_TRIPS,
      )
      console.log(`round trips per turn: ${sent}`)
      expect(sent).toBeGreaterThan(0)
      expect(sent).toBeLessThanOrEqual(TURN_ROUND_TRIPS)
    }),
  60_000,
)

it.live(
  "a chat's tool turn sends no more statements to the store thread than it did",
  () =>
    Effect.gen(function* () {
      const sent = yield* perTurn(
        (tmp) => path.join(tmp, "store.db"),
        roundTrips,
        (n) => `use the tool, ${n}`,
        undefined,
        4,
        TOOL_TURN_ROUND_TRIPS,
      )
      console.log(`round trips per tool turn: ${sent}`)
      expect(sent).toBeGreaterThan(0)
      expect(sent).toBeLessThanOrEqual(TOOL_TURN_ROUND_TRIPS)
    }),
  60_000,
)
