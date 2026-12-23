import { Database } from "bun:sqlite"
import { workerData } from "node:worker_threads"

// The statistics' thread (session/stats-worker.ts), held still in the middle of its read: at its third statement over
// the messages it says so and waits until the test lets it go on. It also counts those statements and says when it ends.

export const Gate = { statements: 0, waiting: 1, open: 2, ended: 3 } as const

const gate = (workerData as { readonly gate?: Int32Array } | undefined)?.gate
if (gate) {
  const query = Database.prototype.query
  Database.prototype.query = function (this: Database, sql: string) {
    if (sql.includes("session_message") && Atomics.add(gate, Gate.statements, 1) === 2) {
      Atomics.store(gate, Gate.waiting, 1)
      Atomics.wait(gate, Gate.open, 0)
    }
    return query.call(this, sql)
  } as typeof query
  process.on("exit", () => Atomics.store(gate, Gate.ended, 1))
  await import("@opencode/core/session/stats-worker")
}
