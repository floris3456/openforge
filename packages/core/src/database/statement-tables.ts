// openforge (task hwhy5dzpn3xr): the tables a statement reads or writes, as far as its SQL names them (StepReads). A
// module without imports, since the store thread uses it too.

/** The tables a read names, or undefined when it isn't a plain read. */
export const readTables = (sql: string) => {
  if (!/^\s*select\b/i.test(sql)) return undefined
  return [...sql.matchAll(/\b(?:from|join)\s+"?([A-Za-z0-9_]+)"?/gi)].map((match) => match[1]!.toLowerCase())
}

/** The table a statement writes, "*" when it writes but can't be named, or undefined for a read or a transaction's
 *  own statements (BEGIN, COMMIT, ROLLBACK, savepoints, pragmas), whose writes are named one by one. */
export const writtenTable = (sql: string) => {
  if (/^\s*(?:select|begin|commit|rollback|savepoint|release|pragma)\b/i.test(sql)) return undefined
  const match = sql.match(
    /^\s*(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from)\s+"?([A-Za-z0-9_]+)"?/i,
  )
  return match ? match[1]!.toLowerCase() : "*"
}
