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

/** A read's tables, and the parameters that confine every one of them to one chat's rows. */
export interface Reads {
  readonly tables: ReadonlyArray<string>
  /**
   * The chat all its rows belong to, or the indexes of the parameters that name it; undefined when a table isn't confined
   * to one.
   */
  readonly owners: ReadonlyArray<number> | string | undefined
}

const OWNER = /"([a-z0-9_]+)"\."(id|session_id|aggregate_id)" = (?:\?|"session_v2"\."id")/gi

/**
 * What a read reads. It is one chat's when each table it names is held to one by its key, `"table"."session_id" = ?`
 * (`"session_v2"."id"` and `"event_sequence"."aggregate_id"` for theirs), or to the row of `session_v2` it reads. One
 * with an OR or a table without such a key counts as reading every chat's rows.
 */
export const readsOf = (sql: string): Reads | undefined => {
  const tables = readTables(sql)
  if (tables === undefined) return undefined
  if (/\bor\b/i.test(sql)) return { tables, owners: undefined }
  const owners = new Map<string, number>()
  const joined = new Set<string>()
  for (const match of sql.matchAll(OWNER)) {
    const table = match[1]!.toLowerCase()
    if (match[2]!.toLowerCase() === "id" && table !== "session_v2") continue
    if (match[0].endsWith("?")) owners.set(table, count(sql, match.index + match[0].length) - 1)
    else joined.add(table)
  }
  if (!tables.every((table) => owners.has(table) || (joined.has(table) && owners.has("session_v2"))))
    return { tables, owners: undefined }
  return { tables, owners: [...new Set(tables.map((table) => owners.get(table) ?? owners.get("session_v2")!))] }
}

/** How many parameters the statement binds up to `end`. A question mark in a quoted text would be counted too. */
const count = (sql: string, end: number) => {
  let found = 0
  for (let at = sql.indexOf("?"); at >= 0 && at < end; at = sql.indexOf("?", at + 1)) found++
  return found
}

/** A table that was written, and the chat whose rows they were; without one they may be any chat's. */
export type Written = readonly [table: string, sessionID?: string]

const OTHERS = /"(?:session_id|aggregate_id|parent_id|id)"\s*(?:<>|!=|not\b)/i

/**
 * What a statement writes: the rows of the chats its parameters name, or any chat's when it names none or asks for
 * others than it names. `about` is the chat of the event it is part of, to which a row belongs that it finds by another
 * key, such as a message's. Undefined for one that writes nothing; the table "*" for one whose table isn't known.
 */
export const writtenBy = (
  sql: string,
  params: ReadonlyArray<unknown>,
  about?: string,
): ReadonlyArray<Written> | undefined => {
  const table = writtenTable(sql)
  if (table === undefined) return undefined
  if (table === "*" || OTHERS.test(sql)) return [[table]]
  const named = params.filter((param): param is string => typeof param === "string" && param.startsWith("ses_"))
  if (named.length > 0) return [...new Set(named)].map((sessionID) => [table, sessionID] as const)
  return about === undefined ? [[table]] : [[table, about]]
}
