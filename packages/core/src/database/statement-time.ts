/**
 * The driver's own time of the last slow statement, in milliseconds (`EventLoop.SLICE_MS` or more), until the database
 * session's next statement gives the event loop its turn (`afterSlow`); -1 when there is none, and always with a driver
 * that times nothing. A statement runs synchronously on the main thread, so its call is the time it held it; a wait
 * before it, such as for the connection behind another fiber's transaction, is not part of it.
 */
export const StatementTime = { slow: -1 }

/**
 * The slow statements since somebody last asked (`takeSlowStatements`): how many, how long they held the thread together,
 * and the text of the longest, as it was prepared. The service record names them when the event loop stood still.
 */
export interface SlowStatements {
  readonly count: number
  readonly took: number
  readonly longest: { readonly sql: string; readonly took: number }
}

const since: { slow: SlowStatements | undefined } = { slow: undefined }

export function noteSlowStatement(sql: string, took: number) {
  const before = since.slow
  since.slow = {
    count: (before?.count ?? 0) + 1,
    took: (before?.took ?? 0) + took,
    longest: before && before.longest.took >= took ? before.longest : { sql, took },
  }
}

export function takeSlowStatements() {
  const slow = since.slow
  since.slow = undefined
  return slow
}
