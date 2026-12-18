import { parentPort, workerData } from "node:worker_threads"
import { constants, Database, SQLiteError } from "bun:sqlite"
// Sets how many statements the connection keeps prepared, as on the main thread.
import "./sqlite.bun.js"
import {
  type Answer,
  type Failure,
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
    port.on("message", (request: Request) => {
      if (request === null) {
        db.close()
        start.answers.close()
        port.close()
        return
      }
      start.answers.postMessage(run(db, request))
      Atomics.add(start.answered, 0, 1)
      Atomics.notify(start.answered, 0)
    })
    post({ _tag: "Ready" })
  }
  if (!db) {
    start.answers.close()
    port.close()
  }
}

function run(db: Database, request: NonNullable<Request>): Answer {
  try {
    if (request[3] !== undefined) db.run(request[3])
    const statement = db.query(request[0])
    // @ts-ignore bun-types lacks safeIntegers, as in @effect/sql-sqlite-bun
    statement.safeIntegers((request[2] & SAFE_INTEGERS) !== 0)
    const params = request[1] as never[]
    const rows = ((request[2] & VALUES) !== 0 ? statement.values(...params) : statement.all(...params)) ?? []
    return [rows, db.inTransaction]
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
