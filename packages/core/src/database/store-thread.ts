export * as StoreThread from "./store-thread.js"

import { receiveMessageOnPort, type Worker } from "node:worker_threads"
import type { SqliteClient } from "@effect/sql-sqlite-bun"
import { Context, Deferred, Duration, Effect, type Fiber, type Scope, type Semaphore, Stream } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlConnection } from "effect/sql"
import { classifySqliteError, ConnectionError, SqlError } from "effect/sql/SqlError"
import type { EventCall } from "../event/store-call.js"
import { StoreUnit } from "./store-unit.js"
import { ReadAhead } from "./read-ahead.js"
import type { Written } from "./statement-tables.js"
import { StatementWaits } from "./statement-waits.js"
import { StepReads } from "./step-reads.js"
import {
  type Answer,
  type Failure,
  type Reply,
  type Request,
  SAFE_INTEGERS,
  type Start,
  VALUES,
} from "./store-protocol.js"

// openforge (spec database-off-main-thread): the service's side of a store file whose statements all run on the store
// thread (store-worker.ts), for the client that StoreSwitch makes. Each statement is a round trip: it is sent to the
// thread, and the main thread goes on with other work until its rows come back. Statements are sent and answered in
// order, one at a time on the one connection, as before; a transaction holds that connection until it ends. A round
// trip, once sent, is waited for whatever interrupts its fiber, as a synchronous statement was.

export interface Options {
  /** What a transaction or a reservation holds, and a statement of its own while it is sent. */
  readonly permit: Semaphore.Semaphore
  /** Told once when the thread dies. */
  readonly onStop: (error: SqlError) => void
  /** Runs a statement that found this thread retired where the store's statements run now. */
  readonly elsewhere: (
    sql: string,
    params: ReadonlyArray<unknown>,
    values: boolean,
  ) => Effect.Effect<ReadonlyArray<any>, SqlError>
  /** Whether a unit is to run on another connection now, so that it isn't read ahead here. */
  readonly apart?: (call: StoreUnit.Call) => boolean
  /** Which of the store's threads it is: the one of its own unless said. */
  readonly place?: Exclude<StatementWaits.Place, "main">
}

export interface Link {
  readonly thread: Worker
  /** The thread's connection, for who holds the permit. */
  readonly connection: SqlConnection.Connection & { readonly isTransaction: () => boolean }
  /** The same for a statement of its own, which takes the permit only to be sent. */
  readonly pipelined: SqlConnection.Connection
  readonly events: Pick<EventCall.Runner, "run" | "opened">
  readonly units: Pick<StoreUnit.Runner, "run"> & {
    /** Runs a unit that is never read ahead nor reused: this thread doesn't see what is written since. */
    readonly alone: StoreUnit.Runner["run"]
  }
  readonly usable: () => boolean
  /** Waits for what was sent before, and for a transaction under way: at once when there is none. */
  readonly settled: Effect.Effect<void>
  /** Has the thread load what runs events and units, which else the first of them waits for. */
  readonly warm: Effect.Effect<void>
  /**
   * Waits for the answers still to come and sends the thread nothing any more. Its caller holds the permit, and says
   * where the statements run from then on before it gives the permit back.
   */
  readonly retire: Effect.Effect<void>
}

/** A storage error rebuilt from the thread's, with the same name, message and SQLite result code. */
export class SqliteFailure extends Error {
  readonly code?: string
  readonly errno?: number
  readonly byteOffset?: number
  constructor(failure: Failure) {
    super(failure.message)
    this.name = failure.name
    this.code = failure.code
    this.errno = failure.errno
    this.byteOffset = failure.byteOffset
  }
}

/** How long a closed store gets to finish its statement and close its connection. */
const CLOSE_MILLIS = 5_000

/** How long the main thread waits for a statement's answer before it waits without holding its event loop. */
const SYNC_WAIT_MS = 0.25

/** How long the watch of the answers waits at most between two looks. */
const WATCH_MILLIS = 50

const MAX_BUSY_TIMEOUT = 2_147_483_647

export const open = (
  config: SqliteClient.SqliteClientConfig,
  options: Options,
): Effect.Effect<Link, SqlError, Scope.Scope> =>
  Effect.gen(function* () {
    const readonly = config.readonly === true
    const start: Omit<Start, "answers" | "answered"> = {
      filename: config.filename,
      readonly,
      readwrite: readonly ? false : (config.readwrite ?? true),
      create: readonly ? false : (config.create ?? true),
      disableWAL: config.disableWAL === true,
      busyTimeout: Math.min(
        MAX_BUSY_TIMEOUT,
        Math.max(0, Math.round(Duration.toMillis(config.busyTimeout ?? Duration.seconds(5)))),
      ),
    }
    const opened = yield* Effect.acquireRelease(spawn(start), close)
    const thread = opened.thread
    const answers = opened.answers

    // Answers come in the order of the statements, so each answers the oldest one sent.
    const sent: Array<Slot> = []
    // A transaction's BEGIN waits to go with its first statement, a round trip less: `begin` holds it until then.
    const beginTransaction = beginOf(config)
    const state = {
      retired: false,
      drained: undefined as (() => void) | undefined,
      inTransaction: false,
      begin: undefined as string | undefined,
      stopped: undefined as SqlError | undefined,
    }
    const stop = (cause: unknown) => {
      if (state.stopped || closing.has(thread)) return
      const error = new SqlError({
        reason: new ConnectionError({ message: "The store thread stopped", operation: "execute", cause }),
      })
      state.stopped = error
      answers.unref()
      for (const slot of sent.splice(0)) answer(slot, [null, false, stoppedFailure])
      state.drained?.()
      options.onStop(error)
    }
    // An answer resumes its statement's fiber at once, in the message event. Bun dispatches no other message of the
    // port until that event and the microtasks after it are done, so code resumed there that runs the event loop nested
    // (bun:test's `expect(…).rejects` does) would never get the answer to its next statement by an event. So while
    // statements wait, a watch reads the answers off their port itself, after 1 ms and then less and less often.
    const receive = (reply: Answer) => {
      const slot = sent.shift()
      if (!slot) return
      state.inTransaction = reply[1] || state.begin !== undefined
      if (sent.length === 0) answers.unref()
      // Before its fiber goes on, which waits no more then.
      if (reply[5]) StatementWaits.ran(reply[5][1], reply[5][0], slot.asker, options.place ?? "store")
      answer(slot, reply)
      if (sent.length === 0) state.drained?.()
    }
    const watching = { on: false }
    const watch = (millis: number): void => {
      for (let read = receiveMessageOnPort(answers); read && sent.length > 0; read = receiveMessageOnPort(answers))
        receive(read.message as Answer)
      watching.on = sent.length > 0
      if (watching.on) setTimeout(watch, millis, Math.min(millis * 2, WATCH_MILLIS)).unref()
    }
    const watchSoon = () => {
      if (watching.on) return
      watching.on = true
      setTimeout(watch, 1, 2).unref()
    }
    answers.on("message", receive)
    answers.unref()
    thread.on("error", (error) => stop(error))
    thread.on("messageerror", (error) => stop(error))
    thread.on("exit", (code) => stop(new Error(`the store thread exited with code ${code}`)))

    const answer = (slot: Slot, reply: Answer) => {
      if (slot.event !== undefined) eventAnswered(slot.event, reply)
      slot.reply = reply
      slot.resume?.(reply)
    }
    // What was written, and when, in writes sent: a step's reads are reused only while nothing they read from was
    // written since (`StepReads`).
    // An event sent whole names what it wrote in its answer. Until then nobody was told that it happened, its own
    // fiber waits for it, and a read that doesn't show it yet is one that came just before it.
    const written = { count: 0, all: 0, tables: new Map<string, WrittenTable>() }
    const wrote = ([table, sessionID]: Written, at: number) => {
      if (table === "*") written.all = Math.max(written.all, at)
      const found = written.tables.get(table) ?? { any: 0, latest: 0, chats: new Map() }
      written.tables.set(table, found)
      found.latest = Math.max(found.latest, at)
      if (sessionID === undefined || found.chats.size >= MOST_CHATS) {
        found.any = found.latest
        return void found.chats.clear()
      }
      found.chats.set(sessionID, Math.max(found.chats.get(sessionID) ?? 0, at))
    }
    const write = (request: NonNullable<Request>) => {
      if ("events" in request) return ++written.count
      if ("unit" in request) return
      const tables = StepReads.writtenBy(request[0], request[1])
      if (tables === undefined) return
      written.count++
      for (const each of tables) wrote(each, written.count)
    }
    const eventAnswered = (at: number, reply: Answer) => {
      const tables = reply[0] === null ? undefined : reply[3]
      if (tables) for (const table of tables) wrote(table, at)
      else written.all = Math.max(written.all, at)
    }
    const fresh = (entry: StepReads.Entry) =>
      performance.now() - entry.at <= StepReads.maxAgeMs() &&
      written.all <= entry.sent &&
      entry.epoch === StepReads.epoch() &&
      entry.tables.every((name) => {
        const table = written.tables.get(name)
        if (table === undefined || table.latest <= entry.sent) return true
        if (entry.owners === undefined || table.any > entry.sent) return false
        return entry.owners.every((sessionID) => (table.chats.get(sessionID) ?? 0) <= entry.sent)
      })
    // What each statement reads, worked out once for each.
    const known = new Map<string, ReturnType<typeof StepReads.readsOf>>()
    const readsOf = (sql: string, params: ReadonlyArray<unknown> = []): ReturnType<typeof StepReads.readsOf> => {
      const unit = StoreUnit.fromRead(sql, params)
      const rows = unit && StoreUnit.rowsOf(unit)
      if (rows) return { tables: rows.tables, owners: rows.sessionID }
      if (known.has(sql)) return known.get(sql)
      if (known.size >= MOST_STATEMENTS) known.clear()
      const reads = StepReads.readsOf(sql)
      known.set(sql, reads)
      return reads
    }
    const entryOf = (
      read: ReadAhead.Read,
      reads: NonNullable<ReturnType<typeof readsOf>>,
      rows: ReadonlyArray<unknown>,
      when: Pick<StepReads.Entry, "at" | "sent" | "epoch" | "ahead">,
    ): StepReads.Entry => {
      const owners = typeof reads.owners === "string" ? [reads.owners] : reads.owners?.map((index) => read[1][index])
      return {
        ...when,
        rows,
        tables: reads.tables,
        owners: owners?.every((owner) => typeof owner === "string") ? owners : undefined,
      }
    }
    // The reads that followed each of a turn's events before, which go with it (ReadAhead).
    const plan = ReadAhead.make()
    const aheadAt = (place: string, names: ReadonlyArray<string>) =>
      ReadAhead.at(plan, place, names).filter((read) => {
        const unit = StoreUnit.fromRead(read[0], read[1])
        return !unit || !options.apart?.(unit)
      })
    const learning = (names: ReadonlyArray<string>) => (asked: StepReads.Asked) => {
      ReadAhead.learn(plan, asked.place, names, asked.reads.values())
      asked.late = (read) => ReadAhead.late(plan, asked.place, names, read)
    }
    /** The reads that go along with a request's first, or with the first after an event that is stored later. */
    const alongOf = ({ request, turn }: StepReads.Interface): ReadonlyArray<ReadAhead.Read> => {
      if (turn?.along) {
        const along = turn.along
        turn.along = undefined
        return along
      }
      if (!request || request.begun) return []
      request.begun = true
      request.learn = learning(request.names)
      return aheadAt(request.asked.place, request.names)
    }
    /** What was read ahead with what `sent` answered. */
    const kept = (
      reads: ReadonlyArray<ReadAhead.Read>,
      sent: Slot | undefined,
      when: Pick<StepReads.Entry, "at" | "sent" | "epoch" | "ahead">,
    ) => {
      const entries: StepReads.Interface["entries"] = new Map()
      const rows = sent?.reply?.[0] ? sent.reply[4] : undefined
      for (const [index, read] of (rows ? reads : []).entries()) {
        const found = rows![index]
        const tables = found && readsOf(read[0], read[1])
        if (tables) entries.set(keyOf(read), entryOf(read, tables, found, when))
      }
      return entries
    }
    // openforge (task e6satmz6yr7f): what is on its way after an event's own answer, by where it is kept and its read:
    // who asks for such a read waits for it instead of asking again.
    const coming = new WeakMap<StepReads.Interface["entries"], Map<string, Deferred.Deferred<void>>>()
    const comingTo = (entries: StepReads.Interface["entries"] | undefined, key: string | undefined) => {
      const later = entries && key !== undefined ? coming.get(entries)?.get(key) : undefined
      return later && Effect.uninterruptible(Deferred.await(later))
    }
    const expected = (
      reads: ReadonlyArray<ReadAhead.Read>,
      slot: Slot,
      when: Pick<StepReads.Entry, "at" | "sent" | "epoch" | "ahead">,
      keepers: ReadonlyArray<StepReads.Interface["entries"]>,
    ) => {
      const arrived = Deferred.makeUnsafe<void>()
      const keep = () => {
        const read = kept(reads, slot, when)
        for (const entries of keepers) {
          const waited = coming.get(entries)
          for (const [key, entry] of read) if (waited?.get(key) === arrived) entries.set(key, entry)
          for (const [key, later] of waited ?? []) if (later === arrived) waited!.delete(key)
        }
        Deferred.doneUnsafe(arrived, Effect.void)
      }
      for (const entries of keepers) {
        const waited = coming.get(entries) ?? new Map<string, Deferred.Deferred<void>>()
        coming.set(entries, waited)
        for (const read of reads) waited.set(keyOf(read), arrived)
      }
      if (slot.reply) return keep()
      slot.resume = keep
      watchSoon()
    }
    // Sends a statement; its slot gets the reply.
    const count = { sent: 0 }
    // Each answer to come has a slot, in their order.
    const slotOf = (event?: number): Slot => {
      count.sent = (count.sent + 1) | 0
      const slot: Slot = {
        number: count.sent,
        asker: StatementWaits.asker(),
        ...(event === undefined ? {} : { event }),
      }
      if (sent.push(slot) === 1) answers.ref()
      return slot
    }
    const send = (request: NonNullable<Request>): Slot => {
      const slot = slotOf(write(request))
      if (state.begin === undefined || !isStatement(request)) thread.postMessage(request)
      else {
        thread.postMessage([request[0], request[1], request[2], state.begin, request[4]] satisfies Request)
        state.begin = undefined
      }
      return slot
    }
    // Most statements are answered within microseconds: the main thread waits that long for the answer, as it waited
    // for a statement it ran itself, and reads it off the port. One not answered within SYNC_WAIT_MS is waited for
    // without holding the main thread. openforge (task hwhy5dzpn3xr): only a statement with nothing queued ahead of it
    // is waited for so: behind other chats' statements and events, its answer comes after theirs, and holding the main
    // thread meanwhile made 50 chats' tool turns 29 % slower than with the statements on the main thread.
    const awaitBriefly = (slot: Slot) => {
      if (sent[0] !== slot) return
      const until = performance.now() + SYNC_WAIT_MS
      const behind = () => ((slot.number - Atomics.load(opened.answered, 0)) | 0) > 0
      for (let left = SYNC_WAIT_MS; behind() && left > 0; left = until - performance.now())
        Atomics.wait(opened.answered, 0, Atomics.load(opened.answered, 0), left)
      for (let read = slot.reply ? undefined : receiveMessageOnPort(answers); read; ) {
        receive(read.message as Answer)
        read = slot.reply ? undefined : receiveMessageOnPort(answers)
      }
    }
    const outcome = (reply: Answer, operation: string): Effect.Effect<Array<any>, SqlError> => {
      if (reply[0] !== null) return Effect.succeed(reply[0] as Array<any>)
      if (state.stopped) return Effect.fail(state.stopped)
      const cause = new SqliteFailure(reply[2])
      return Effect.fail(
        new SqlError({ reason: classifySqliteError(cause, { message: "Failed to execute statement", operation }) }),
      )
    }
    // The statement's rows: at once when its answer came within SYNC_WAIT_MS, as nearly always; else once it comes,
    // waited for whatever interrupts the fiber, as a synchronous statement was.
    const rowsOf = (slot: Slot, operation: string) => replyOf(slot, (reply) => outcome(reply, operation))
    const replyOf = <A, E>(slot: Slot, decide: (reply: Answer) => Effect.Effect<A, E>) => {
      if (!slot.reply && !state.stopped) awaitBriefly(slot)
      if (slot.reply) return decide(slot.reply)
      return Effect.uninterruptible(
        Effect.callback<A, E>((resume) => {
          if (slot.reply) return resume(decide(slot.reply))
          slot.resume = (reply) => resume(decide(reply))
          watchSoon()
        }),
      )
    }
    const request = (
      fiber: Fiber.Fiber<unknown, unknown>,
      sql: string,
      params: ReadonlyArray<unknown>,
      values: boolean,
    ): StatementRequest => [
      sql,
      params,
      (values ? VALUES : 0) | (Context.get(fiber.context, SqlClient.SafeIntegers) ? SAFE_INTEGERS : 0),
    ]

    // On the connection a transaction or a reservation holds: sent at once, and its rows waited for whatever
    // interrupts the fiber, as a synchronous statement was.
    // A transaction's BEGIN is held back for its first statement; one that ends before any statement sends nothing.
    const held = (sql: string, params: ReadonlyArray<unknown>, values: boolean, operation: string) =>
      Effect.withFiber<Array<any>, SqlError>((fiber) => {
        if (state.stopped) return Effect.fail(state.stopped)
        if (sql === beginTransaction && !state.inTransaction) {
          state.begin = sql
          state.inTransaction = true
          return Effect.succeed([])
        }
        if (state.begin !== undefined && (sql === "COMMIT" || sql === "ROLLBACK")) {
          state.begin = undefined
          state.inTransaction = false
          return Effect.succeed([])
        }
        return rowsOf(send(request(fiber, sql, params, values)), operation)
      })
    // A statement of its own: sent once no transaction or reservation holds the connection, which is then free again
    // at once. The thread runs statements in the order sent, so the next one can go while this one runs.
    const permit = options.permit
    const sendable = () => !state.stopped && !state.retired
    const borrowed = (
      sql: string,
      params: ReadonlyArray<unknown>,
      values: boolean,
      operation: string,
    ): Effect.Effect<Array<any>, SqlError> =>
      Effect.withFiber<Array<any>, SqlError>((fiber) => {
        // The thread that only reads doesn't see what is written, so it can't tell whether a read may be used again.
        const memo = options.place === "reader" ? undefined : StepReads.of(fiber.context)
        const reads = memo && readsOf(sql)
        const sending = request(fiber, sql, params, values)
        const key = reads && keyOf(sending)
        const later = comingTo(memo?.entries, key)
        if (later) return Effect.andThen(later, borrowed(sql, params, values, operation))
        const reused = key === undefined ? undefined : memo!.entries.get(key)
        const usable = reused && fresh(reused)
        // One read ahead is asked for there; one sent now is asked for after the turn's newest event, or by its request.
        const asked = usable
          ? reused.ahead
          : (memo?.reaction ?? memo?.turn?.asked ?? memo?.request?.after.at(-1) ?? memo?.request?.asked)
        if (key !== undefined) StepReads.ask(asked, key, [sql, params, sending[2]])
        if (usable) return Effect.succeed(copyOf(reused.rows))
        // After an event that is stored later it stands for what would have come with that event, and is kept as that is.
        const ahead = key !== undefined && memo!.turn?.along ? asked : undefined
        const along = key === undefined ? [] : alongOf(memo!).filter((other) => keyOf(other) !== key)
        const read =
          key === undefined ? undefined : { at: performance.now(), sent: written.count, epoch: StepReads.epoch() }
        const slot: { sent?: Slot } = {}
        return permit
          .withPermit(
            Effect.sync(() => {
              if (sendable())
                slot.sent = send(along.length ? [sending[0], sending[1], sending[2], undefined, along] : sending)
            }),
          )
          .pipe(
            Effect.andThen(
              Effect.suspend((): Effect.Effect<Array<any>, SqlError> => {
                if (slot.sent) return rowsOf(slot.sent, operation)
                if (state.stopped) return Effect.fail(state.stopped)
                return Effect.map(options.elsewhere(sql, params, values), (rows) => [...rows])
              }),
            ),
            Effect.tap((rows) =>
              Effect.sync(() => {
                // What reacts to an event may go on for long: it keeps nothing of its own.
                if (!slot.sent || !read || !key || memo!.reaction) return
                memo!.entries.set(key, entryOf([sql, params, sending[2]], reads!, copyOf(rows), { ...read, ahead }))
                for (const [other, entry] of kept(along, slot.sent, { ...read, ahead: asked }))
                  memo!.entries.set(other, entry)
              }),
            ),
          )
      })

    // The next events of a turn or of a request: what was asked for after the ones before is learned, and what came
    // after these before goes with them.
    const nextOf = (memo: StepReads.Interface | undefined, aggregateID: string, types: string) => {
      const turn = memo?.turn?.sessionID === aggregateID ? memo.turn : undefined
      const request = memo?.request?.names.includes(aggregateID) ? memo.request : undefined
      const names = turn ? [turn.sessionID] : request?.names
      if (!names) return undefined
      const learn = learning(names)
      const place = `${turn ? (turn.last ?? "") : request!.asked.place} ${types}`
      const asked: StepReads.Asked = { place, reads: new Map() }
      if (turn) {
        turn.learn = learn
        const before = turn.places.get(place)
        if (before) learn(before)
        turn.places.set(place, asked)
        turn.last = types
        turn.asked = asked
      } else {
        request!.learn = learn
        request!.after.push(asked)
      }
      return { asked, reads: aheadAt(place, names) }
    }

    // openforge (task evak8bv5tsq2): an event sent whole goes as a statement of its own does, once no transaction holds
    // the connection; a fiber in a transaction of its own keeps its events in that transaction, statement by statement.
    // An event the thread declined, or didn't commit, gives no sequence: the main thread then runs it statement by
    // statement, and it fails as it always did.
    const eventOutcome = (reply: Answer) =>
      Effect.succeed(reply[0]?.length ? (reply[0] as ReadonlyArray<number>) : undefined)
    const events: Link["events"] = {
      opened: (aggregateID, type) =>
        Effect.withFiber((fiber) =>
          Effect.sync(() => {
            const memo = StepReads.of(fiber.context)
            if (memo?.turn) memo.turn.along = nextOf(memo, aggregateID, type)?.reads
          }),
        ),
      run: (calls, sending, apart) =>
        Effect.withFiber((fiber) => {
          const slot: { sent?: Slot; reads?: Slot } = {}
          const memo = StepReads.of(fiber.context)
          const ahead = nextOf(memo, calls[0].aggregateID, calls.map((call) => call.type).join("+"))
          const when = { at: performance.now(), epoch: StepReads.epoch() }
          return permit
            .withPermit(
              Effect.sync(() => {
                if (!sendable() || !(sending?.() ?? true)) return
                if (!ahead?.reads.length) return void (slot.sent = send({ events: calls }))
                slot.sent = send({ events: calls, ahead: ahead.reads, ...(apart ? { apart } : {}) })
                if (apart) slot.reads = slotOf()
              }),
            )
            .pipe(
              Effect.andThen(
                Effect.suspend(() => (slot.sent ? replyOf(slot.sent, eventOutcome) : Effect.succeed(undefined))),
              ),
              Effect.tap(() =>
                Effect.sync(() => {
                  if (!ahead) return
                  const from = { ...when, sent: slot.sent?.event ?? 0, ahead: ahead.asked }
                  const read = kept(slot.reads ? [] : ahead.reads, slot.sent, from)
                  if (slot.reads) expected(ahead.reads, slot.reads, from, [memo!.entries, read])
                  for (const [key, entry] of read) memo!.entries.set(key, entry)
                  for (const call of calls) StepReads.reacting(call.id, ahead.asked, read)
                }),
              ),
            )
        }),
    }

    // A unit goes as an event does.
    const alone: Link["units"]["alone"] = (call) =>
      Effect.suspend(() => {
        const slot: { sent?: Slot } = {}
        return permit
          .withPermit(
            Effect.sync(() => {
              if (sendable()) slot.sent = send({ unit: call })
            }),
          )
          .pipe(
            Effect.andThen(
              Effect.suspend(() =>
                slot.sent
                  ? replyOf(slot.sent, (reply) => Effect.succeed(reply[0]?.length ? { value: reply[0][0] } : undefined))
                  : Effect.succeed(undefined),
              ),
            ),
          )
      })
    const units: Link["units"] = {
      alone,
      run: (call) =>
        Effect.withFiber((fiber) => {
          const memo = StepReads.of(fiber.context)
          const read = memo && StoreUnit.rowsOf(call) ? StoreUnit.asRead(call) : undefined
          const later = comingTo(memo?.entries, read && keyOf(read))
          if (later) return Effect.andThen(later, units.run(call))
          const found = read && memo!.entries.get(keyOf(read))
          const usable = found && fresh(found)
          if (read) StepReads.ask(usable ? found.ahead : memo!.turn?.asked, keyOf(read), read)
          if (usable) {
            // Its result is handed out as it is, so only once.
            memo!.entries.delete(keyOf(read!))
            return Effect.succeed({ value: found.rows[0] })
          }
          return alone(call)
        }),
    }

    const connectionOf = (run: typeof held): SqlConnection.Connection => {
      const connection: SqlConnection.Connection = {
        execute: (sql, params, transformRows) => {
          const rows = run(sql, params, false, "execute")
          return transformRows ? Effect.map(rows, transformRows) : rows
        },
        executeRaw: (sql, params) => run(sql, params, false, "execute"),
        executeValues: (sql, params) => run(sql, params, true, "executeValues"),
        executeValuesUnprepared: (sql, params) => run(sql, params, true, "executeValues"),
        executeUnprepared: (sql, params, transformRows) => connection.execute(sql, params, transformRows),
        executeStream: () => Stream.die("executeStream not implemented"),
      }
      return connection
    }
    return {
      thread,
      connection: Object.assign(
        connectionOf((...statement) => StatementWaits.asking(held(...statement))),
        { isTransaction: () => state.inTransaction },
      ),
      pipelined: connectionOf(borrowed),
      events,
      units,
      usable: sendable,
      settled: Effect.suspend(() =>
        sent.length === 0 && !state.inTransaction ? Effect.void : Effect.asVoid(alone({ name: "", args: [] })),
      ),
      // One of no name: the thread loads what runs units, and declines it.
      warm: Effect.suspend(() => replyOf(send({ unit: { name: "", args: [] } }), () => Effect.void)),
      retire: Effect.callback<void>((resume) => {
        const done = () => {
          state.drained = undefined
          state.retired = true
          resume(Effect.void)
        }
        if (sent.length === 0) return done()
        state.drained = done
        watchSoon()
      }),
    }
  })

/** How a store's transactions begin. */
export const beginOf = (config: SqliteClient.SqliteClientConfig) =>
  config.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE"

/** The SQLite result code of a storage error rebuilt from the thread's. */
export const resultCode = (cause: unknown) => (cause instanceof SqliteFailure ? cause.errno : undefined)

/** A read's key: its statement, how its rows come, and its arguments; undefined when an argument isn't plain. */
function keyOf(read: ReadAhead.Read): string
function keyOf(read: StatementRequest): string | undefined
function keyOf([sql, params, flags]: StatementRequest) {
  if (!params.every((param) => param === null || ["string", "number", "boolean", "bigint"].includes(typeof param)))
    return undefined
  return `${flags}\u0000${sql}\u0000${params.map((param) => `${typeof param}:${String(param)}`).join("\u0000")}`
}

/** Rows a reader may change: a row of plain values is copied by itself, any other whole. */
const copyOf = (rows: ReadonlyArray<unknown>): Array<any> =>
  rows.map((row) =>
    Array.isArray(row) && row.every((value) => typeof value !== "object" || value === null)
      ? [...row]
      : structuredClone(row),
  )

/** What was written to a table, in writes sent: by any chat, and by each that is known. */
interface WrittenTable {
  /** The latest whose chat isn't known. */
  any: number
  latest: number
  readonly chats: Map<string, number>
}

/** The most chats a table's writes are told apart by, and the most statements kept as read. */
const MOST_CHATS = 1_000
const MOST_STATEMENTS = 1_000

type StatementRequest = Extract<Request, ReadonlyArray<unknown>>

const isStatement = (request: NonNullable<Request>): request is StatementRequest => Array.isArray(request)

type Slot = {
  readonly number: number
  readonly asker: StatementWaits.Asker
  readonly event?: number
  reply?: Answer
  resume?: (reply: Answer) => void
}

const stoppedFailure: Failure = { name: "Error", message: "The store thread stopped" }

/**
 * Where a store's thread begins: `store-worker.js` beside this module, a sibling of index.js in a build. A test puts the
 * release's own bundle here.
 */
export const entry = { url: new URL("./store-worker.js", import.meta.url) }

// Resolves once the thread has opened the store; a store it can't open fails as it does on the main thread.
const spawn = (start: Omit<Start, "answers" | "answered">) =>
  Effect.tryPromise({
    try: async () => {
      const { MessageChannel, Worker } = await import("node:worker_threads")
      const channel = new MessageChannel()
      const answered = new Int32Array(new SharedArrayBuffer(4))
      const thread = new Worker(entry.url, {
        workerData: { ...start, answers: channel.port2, answered } satisfies Start,
        transferList: [channel.port2],
      })
      const ready = await new Promise<Reply>((resolve, reject) => {
        thread.once("message", resolve)
        thread.once("error", reject)
        thread.once("exit", (code) => reject(new Error(`the store thread exited with code ${code}`)))
      }).finally(() => thread.removeAllListeners())
      if (ready._tag === "Ready") {
        thread.once("exit", () => {
          exited.add(thread)
          channel.port1.close()
        })
        thread.unref()
        return { thread, answers: channel.port1, answered }
      }
      channel.port1.close()
      void thread.terminate()
      throw new Unopened(ready.failure, ready.stage)
    },
    catch: (cause) =>
      cause instanceof Unopened
        ? new SqlError({
            reason: classifySqliteError(new SqliteFailure(cause.failure), {
              message: cause.stage === "open" ? "Failed to open database" : "Failed to configure database",
              operation: "connect",
            }),
          })
        : new SqlError({
            reason: new ConnectionError({ message: "The store thread didn't start", operation: "connect", cause }),
          }),
  })

class Unopened {
  constructor(
    readonly failure: Failure,
    readonly stage: "open" | "configure",
  ) {}
}

const closing = new WeakSet<Worker>()
const exited = new WeakSet<Worker>()

// The thread closes the connection after the statements already sent. It is never terminated while it may hold a
// transaction, since SQLite keeps the locks of a connection that was never closed; one that doesn't end in time is left
// to end with the process.
const close = ({ thread }: { readonly thread: Worker }) =>
  Effect.callback<void>((resume) => {
    closing.add(thread)
    if (exited.has(thread)) return resume(Effect.void)
    const timer = setTimeout(() => {
      thread.unref()
      resume(Effect.void)
    }, CLOSE_MILLIS)
    thread.once("exit", () => {
      clearTimeout(timer)
      resume(Effect.void)
    })
    thread.ref()
    thread.postMessage(null satisfies Request)
  })

// The service can't go on without its store: it logs why and exits, and starts again as after any crash.
export const stopService = (context: Context.Context<never>) => (error: SqlError) =>
  void Effect.runPromiseWith(context)(
    Effect.logFatal("the store thread stopped: the service stops and starts again", { cause: error.reason.cause }),
  ).finally(() => process.exit(1))
