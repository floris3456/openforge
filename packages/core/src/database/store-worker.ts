import { parentPort, workerData } from "node:worker_threads"
import { constants, Database, SQLiteError } from "bun:sqlite"
// Sets how many statements the connection keeps prepared, as on the main thread.
import "./sqlite.bun.js"
import { type Written, writtenBy } from "./statement-tables.js"
import type { ReadAhead } from "./read-ahead.js"
import { takeSlowStatements } from "./statement-time.js"
import { StatementWaits } from "./statement-waits.js"
import { StoreUnit } from "./store-unit.js"
import type { Events } from "./store-events.js"
import {
  type Answer,
  type Failure,
  type Ran,
  type Reply,
  type Request,
  SAFE_INTEGERS,
  type Start,
  VALUES,
} from "./store-protocol.js"

// openforge (spec database-off-main-thread): the store thread. It owns the service's one connection to a store file and
// runs every statement the service sends, one at a time in the order sent, so that a statement that waits on the disk
// or on another process's lock waits here and not on the service's thread. It opens the file as @effect/sql-sqlite-bun
// does; the service's side (store-thread.ts) compiles the statements and shapes the rows. It runs nothing on its own:
// no timer, no poll, only the statements it is sent.

const port = parentPort
if (port) {
  const start = workerData as Start
  const post = (reply: Reply) => port.postMessage(reply)
  const db = open(start, post)
  if (db) {
    // openforge (task evak8bv5tsq2): the first event or unit sent whole loads what runs it (store-events.ts); the messages
    // that come meanwhile wait behind it, in order.
    const events: { loaded?: Events; loading?: Array<Request> } = {}
    // What an event sent whole wrote, for the service's reuse of a step's reads (StepReads). A row it names by another
    // key than its chat's, such as a message's, is the chat's the event is about.
    const wrote = new Map<string, Written>()
    const about = { sessionID: undefined as string | undefined }
    const ranWhole = (request: Extract<Request, { readonly events: unknown }>): Answer => {
      wrote.clear()
      const { aggregateID } = request.events[0]
      about.sessionID = aggregateID.startsWith("ses_") ? aggregateID : undefined
      const answer = events.loaded!.run(request.events)
      if (answer[0] === null) return answer
      const written = [...wrote.values()]
      // One it declined runs on the service's thread, which reads after it.
      const ahead = answer[0].length === 0 || request.apart ? undefined : request.ahead?.map(readAhead)
      return [answer[0], answer[1], undefined, written, ahead]
    }
    const ranWith = (request: Extract<Request, ReadonlyArray<unknown>>): Answer => {
      const answer = run(db, request)
      if (answer[0] === null || !request[4]) return answer
      return [answer[0], answer[1], undefined, undefined, request[4].map(readAhead)]
    }
    const readAhead = ([sql, params, flags]: ReadAhead.Read) => {
      try {
        const unit = StoreUnit.fromRead(sql, params)
        // One that needs what isn't loaded, or that failed, is asked for again by itself.
        if (unit) {
          const rows = events.loaded?.unit(unit)[0]
          return rows?.length ? rows : null
        }
        return execute(db, sql, params, flags)
      } catch {
        return null
      }
    }
    const reply = (answer: Answer, began: number) => {
      const took = performance.now() - began
      const slow = takeSlowStatements()
      const timed = took < StatementWaits.COUNTED_MS ? answer : withTime(answer, [took, slow?.longest.sql])
      start.answers.postMessage(timed)
      Atomics.add(start.answered, 0, 1)
      Atomics.notify(start.answered, 0)
    }
    const handle = (request: Request) => {
      if (request === null) {
        db.close()
        start.answers.close()
        port.close()
        return
      }
      const began = performance.now()
      const answer =
        "unit" in request
          ? events.loaded!.unit(request.unit)
          : "events" in request
            ? ranWhole(request)
            : ranWith(request)
      reply(answer, began)
      if (!("events" in request) || !request.apart) return
      const after = performance.now()
      // Nothing is read after what wasn't stored: the service runs those events itself.
      const stored = answer[0] !== null && answer[0].length > 0
      const ahead = stored ? request.ahead?.map(readAhead) : undefined
      reply([[], db.inTransaction, undefined, undefined, ahead], after)
    }
    port.on("message", (request: Request) => {
      if (events.loading) return void events.loading.push(request)
      if (request === null || Array.isArray(request) || events.loaded) return handle(request)
      events.loading = [request]
      void import("./store-events.js")
        .then((module) =>
          module.load(db, start.filename, (sql, params, flags) => {
            for (const each of writtenBy(sql, params, about.sessionID) ?? []) wrote.set(each.join(" "), each)
            return execute(db, sql, params, flags)
          }),
        )
        // Without what runs them, every event is declined: the main thread runs each itself, which costs far more than no
        // thread at all (load-5 of 24 Dec 2026: half again as slow), so it is said.
        .catch((cause): Events => {
          console.error("The store thread can't run events, so the service's thread runs them:", cause)
          return { run: () => [[], false], unit: () => [[], false] }
        })
        .then((loaded) => {
          events.loaded = loaded
          const waiting = events.loading!
          events.loading = undefined
          for (const next of waiting) handle(next)
        })
    })
    post({ _tag: "Ready" })
  }
  if (!db) {
    start.answers.close()
    port.close()
  }
}

function withTime(answer: Answer, ran: Ran): Answer {
  if (answer[0] === null) return [null, answer[1], answer[2], undefined, undefined, ran]
  return [answer[0], answer[1], undefined, answer[3], answer[4], ran]
}

function execute(db: Database, sql: string, params: ReadonlyArray<unknown>, flags: number): Array<unknown> {
  const statement = db.query(sql)
  // @ts-ignore bun-types lacks safeIntegers, as in @effect/sql-sqlite-bun
  statement.safeIntegers((flags & SAFE_INTEGERS) !== 0)
  return (
    ((flags & VALUES) !== 0 ? statement.values(...(params as never[])) : statement.all(...(params as never[]))) ?? []
  )
}

function run(db: Database, request: Extract<Request, ReadonlyArray<unknown>>): Answer {
  try {
    // Timed as the others are: it is what waits for another program that writes.
    if (request[3] !== undefined) execute(db, request[3], [], 0)
    return [execute(db, request[0], request[1], request[2]), db.inTransaction]
  } catch (cause) {
    return [null, db.inTransaction, failure(cause)]
  }
}

function open(start: Start, post: (reply: Reply) => void) {
  const db = (() => {
    try {
      return new Database(
        start.filename,
        start.filename.startsWith("file:")
          ? constants.SQLITE_OPEN_URI |
            (start.readonly ? constants.SQLITE_OPEN_READONLY : 0) |
            (start.readwrite || start.create ? constants.SQLITE_OPEN_READWRITE : 0) |
            (start.create ? constants.SQLITE_OPEN_CREATE : 0)
          : { readonly: start.readonly, readwrite: start.readwrite, create: start.create },
      )
    } catch (cause) {
      post({ _tag: "Unopened", failure: failure(cause), stage: "open" })
      return undefined
    }
  })()
  if (!db) return undefined
  try {
    db.run(`PRAGMA busy_timeout = ${start.busyTimeout};`)
    if (!start.disableWAL && !start.readonly) journalInWal(db, start.busyTimeout)
    return db
  } catch (cause) {
    db.close()
    post({ _tag: "Unopened", failure: failure(cause), stage: "configure" })
    return undefined
  }
}

// Switching to WAL can fail with SQLITE_BUSY without invoking the busy handler, so it is tried again until busyTimeout
// has passed, each try's own busy wait limited to the time left.
function journalInWal(db: Database, busyTimeout: number) {
  const deadline = performance.now() + busyTimeout
  while (true) {
    db.run(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(deadline - performance.now()))}`)
    try {
      db.run("PRAGMA journal_mode = WAL;")
      break
    } catch (cause) {
      const busy = cause instanceof SQLiteError && ((cause.errno & 0xff) === 5 || (cause.errno & 0xff) === 6)
      if (!busy || performance.now() >= deadline) throw cause
      Bun.sleepSync(10)
    }
  }
  db.run(`PRAGMA busy_timeout = ${busyTimeout}`)
}

function failure(cause: unknown): Failure {
  if (cause instanceof SQLiteError)
    return {
      name: cause.name,
      message: cause.message,
      code: cause.code,
      errno: cause.errno,
      byteOffset: cause.byteOffset,
    }
  if (cause instanceof Error) return { name: cause.name, message: cause.message }
  return { name: "Error", message: String(cause) }
}
