export * as PacerWakes from "./wakes.js"

import { and, eq, isNotNull, min, sql } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import type { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { AutomationTable } from "../automation/sql.js"
import { Database } from "../database/database.js"

// When this install's automations will next wake each chat by themselves, which the connection tells CPP (`wake`
// events): a board's blocked step whose worker waits for its own wake is watched, not silent (task fxycdep83769). Read
// from the automations' table, so an automation made, moved, paused, run or removed by any process here counts.

/** How often the connection reads them again. */
export const POLL_MS = 60_000

export interface Interface {
  /** Each chat an active timed automation will prompt, with the earliest such time. */
  readonly pending: Effect.Effect<ReadonlyMap<SessionID, number>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerWakes") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    // A prompt action names the chat it wakes (`to.session`, the creating chat by default); a subagent target starts a
    // new chat each run, and code and shell actions prompt no chat of their own.
    const woken = sql<SessionID | null>`json_extract(${AutomationTable.action}, '$.to.session')`
    return Service.of({
      pending: db
        .select({ sessionID: woken, at: min(AutomationTable.next_due_at) })
        .from(AutomationTable)
        .where(
          and(
            eq(AutomationTable.status, "active"),
            isNotNull(AutomationTable.next_due_at),
            sql`json_extract(${AutomationTable.action}, '$.type') = 'prompt'`,
            isNotNull(woken),
          ),
        )
        .groupBy(woken)
        .all()
        .pipe(
          Effect.orDie,
          Effect.map(
            (rows) =>
              new Map(
                rows.flatMap((row) => (row.sessionID && row.at != null ? [[row.sessionID, row.at] as const] : [])),
              ),
          ),
        ),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
