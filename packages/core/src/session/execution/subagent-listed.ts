export * as SubagentListed from "./subagent-listed.js"

import { and, eq, gte, lt } from "drizzle-orm"
import { Effect, Option, Schema, Semaphore } from "effect"
import type { ConfigRunningWork } from "@opencode/schema/config/running-work"
import { Config } from "../../config.js"
import { ConfigGlobal } from "../../config/global.js"
import type { Database } from "../../database/database.js"
import type { OutstandingItem } from "../../job/recovery.js"
import { KVTable } from "../../kv/sql.js"
import { SessionSchema } from "../schema.js"

// openforge (workspace task hcxkkkgvyavf): the running work a subagent's last report listed to its parent, so that the
// next one names an unchanged list by its count alone. It lies in the database, so it holds over a restart. Only the
// service's own execution writes it, so it is kept in memory too and read from the database once after a start: a turn
// makes a statement only when its report's list changed.

/**
 * `running_work` as global config (never a project's) says at each call. Optional, so a host without that config lists by
 * the defaults.
 */
export const limits: Effect.Effect<Effect.Effect<ConfigRunningWork.Info | undefined>> = Effect.gen(function* () {
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ConfigGlobal.Service))
  return config
    ? Effect.map(config.entries(), (entries) => Config.latest(entries, "running_work"))
    : Effect.succeed(undefined)
})

/** What a report that lists its running work makes of the last one's list. */
export interface Change {
  /** The parent was last told of exactly these items. */
  readonly same: boolean
  /** What it is told of from now on: at most a flat write, which the report's commit takes with it. */
  readonly write: Effect.Effect<void>
  /** The commit that `write` was part of went through. */
  readonly settled: () => void
}

export interface Interface {
  readonly next: (input: {
    readonly parent: SessionSchema.ID
    readonly child: SessionSchema.ID
    readonly items: ReadonlyArray<OutstandingItem>
  }) => Effect.Effect<Change>
}

const Listed = Schema.Struct({ parent: SessionSchema.ID, items: Schema.Array(Schema.String) })
const decode = Schema.decodeUnknownOption(Listed)

const PREFIX = "subagent.listed:"

const itemKey = (item: OutstandingItem) => {
  if (item.kind === "shell") return `shell:${item.shellID}`
  if (item.kind === "codemode") return `codemode:${item.jobID}`
  if (item.kind === "subagent") return `subagent:${item.childSessionID}`
  return `${item.kind}:${item.sessionID}:${item.path}`
}

export const make = (db: Database.Interface["db"]): Interface => {
  const listed = new Map<string, typeof Listed.Type>()
  const loading = Semaphore.makeUnsafe(1)
  const state = { loaded: false }

  // Every change follows a `next` of the same report, so none comes while this reads.
  const read = Effect.gen(function* () {
    if (state.loaded) return
    const rows = yield* db
      .select({ key: KVTable.key, value: KVTable.value })
      .from(KVTable)
      .where(and(gte(KVTable.key, PREFIX), lt(KVTable.key, `${PREFIX}\uffff`)))
      .all()
    for (const row of rows) {
      const value = Option.getOrUndefined(decode(row.value))
      if (value) listed.set(row.key, value)
    }
    state.loaded = true
  }).pipe(Effect.orDie)
  const load = Effect.suspend(() => (state.loaded ? Effect.void : loading.withPermits(1)(read)))

  return {
    next: Effect.fnUntraced(function* (input) {
      yield* load
      const key = `${PREFIX}${input.child}`
      const last = listed.get(key)
      if (input.items.length === 0)
        return {
          same: false,
          write: last
            ? db.delete(KVTable).where(eq(KVTable.key, key)).run().pipe(Effect.orDie, Effect.asVoid)
            : Effect.void,
          settled: () => void listed.delete(key),
        }
      const value = { parent: input.parent, items: input.items.map(itemKey).toSorted() }
      if (
        last?.parent === value.parent &&
        last.items.length === value.items.length &&
        last.items.every((item, index) => item === value.items[index])
      )
        return { same: true, write: Effect.void, settled: () => {} }
      return {
        same: false,
        write: db
          .insert(KVTable)
          .values({ key, value })
          .onConflictDoUpdate({ target: KVTable.key, set: { value } })
          .run()
          .pipe(Effect.orDie, Effect.asVoid),
        settled: () => void listed.set(key, value),
      }
    }),
  }
}
