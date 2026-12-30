import path from "node:path"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { statement } from "./counter"

const root = path.resolve(import.meta.dir, "../../../../..")
const statements = path.join(root, "packages/core/src/database/drizzle")

/** Where each statement is written, by its SQL (`statement`), as openforge makes it: the first place outside what builds statements. */
export const sites = new Map<string, string>()

const note = (text: string) => {
  const sql = statement(text)
  if (sites.has(sql)) return
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 60
  const lines = new Error().stack?.split("\n") ?? []
  Error.stackTraceLimit = limit
  for (const line of lines) {
    const found = line.match(/^\s*at (?:(.*?) \()?(\/.*?):(\d+):\d+\)?$/)
    if (!found || !found[2]!.startsWith(`${root}/packages/`) || found[2]!.includes("/node_modules/")) continue
    if (found[2]!.startsWith(statements) || found[2]!.startsWith(import.meta.dir)) continue
    const name = found[1] && !/^(<anonymous>|next)$/.test(found[1]) ? `${found[1]}, ` : ""
    sites.set(sql, `${name}${path.relative(root, found[2]!)}:${found[3]}`)
    return
  }
}

/** Notes where each statement is written, from now on. */
export const followSites = () => {
  const session = EffectDrizzleSqlite.EffectSQLiteSession.prototype
  const prepare = session.prepareQuery
  session.prepareQuery = function (this: typeof session, ...args: Parameters<typeof prepare>) {
    note(args[0].sql)
    return prepare.apply(this, args)
  } as typeof prepare
  // One given as SQL is made ready only as it runs, when what wrote it is no longer on the stack.
  for (const kind of [EffectDrizzleSqlite.EffectSQLiteDatabase, EffectDrizzleSqlite.EffectSQLiteTransaction]) {
    const database = Object.getPrototypeOf(kind.prototype) as {
      raw: (query: unknown, ...rest: unknown[]) => unknown
    }
    if (Object.hasOwn(database, "followed")) continue
    Object.defineProperty(database, "followed", { value: true })
    let owner = database
    while (!Object.hasOwn(owner, "raw")) owner = Object.getPrototypeOf(owner)
    if (Object.hasOwn(owner, "followedRaw")) continue
    Object.defineProperty(owner, "followedRaw", { value: true })
    const raw = owner.raw
    owner.raw = function (this: unknown, ...args) {
      const made = raw.apply(this, args) as { getQuery: () => { sql: string } }
      note(made.getQuery().sql)
      return made
    }
  }
}
