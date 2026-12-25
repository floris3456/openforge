export * as MemoryPlans from "./plans.js"

import { eq, sql } from "drizzle-orm"
import { Context, type Duration, Effect, Layer } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import { PacerHeaders } from "../pacer/headers.js"
import { PacerModels } from "../pacer/models.js"
import { PacerProject } from "../pacer/project.js"
import { Permission } from "../permission.js"
import { SessionEvent } from "../session/event.js"
import { PromptStartTable, PromptToolsTable } from "../session/prompt-start.sql.js"
import type { SessionSchema } from "../session/schema.js"
import { Wildcard } from "../util/wildcard.js"
import { MemoryClient } from "./client.js"
import { MemoryOffer } from "./offer.js"
import { MemoryTask } from "./task.js"
import { MemoryTexts } from "./texts.js"

// Task plans (the workspace's spec `docs/specs/task-plans.md`, sections 6 and 8), where a chat has CPP's `task` tool:
// an edit outside a task changes nothing (`TaskPlansPlugin`), and a turn that changed something without a task call
// ends with one check. When they apply is openforge's; their words and which task the check names are CPP's (workspace
// reference `docs/reference/cpp-tools-api.md`). What a chat works under is frozen per span, as its tools are: its tools
// are those recorded at its latest cold point (`SessionPromptStart`), with its start block in view. A chat without the
// tool cannot make a task, so nothing of this applies to it.

export interface Interface {
  /**
   * Whether the chat works under task plans: its start block in view was built while memory could be reached, and the
   * tools of its latest cold point hold `task` — itself, or Code Mode's `execute` while the catalog says `task` runs in
   * it — which it can call now. Never fails.
   */
  readonly planned: (session: SessionSchema.Info) => Effect.Effect<boolean>
  /** CPP's task check for the chat, or null when its task or subtask is not active; the chat's place follows CPP's. */
  readonly check: (session: SessionSchema.Info) => Effect.Effect<string | null, MemoryClient.Error>
  /** Whether top-level chats go on while an order of their own can: the server's switch. */
  readonly keepGoing: () => Effect.Effect<boolean>
  /**
   * What sends the chat back to its next open order, or null when none can go on; its place follows CPP's. While work
   * of the chat's own runs in the background (`running`), the orders it is on itself are none.
   */
  readonly next: (
    session: SessionSchema.Info,
    running: boolean,
  ) => Effect.Effect<MemoryClient.Next | null, MemoryClient.Error>
  /**
   * What an edit outside a task answers, when the chat could make a task now: one read of its place within
   * {@link REACH}. Undefined otherwise, so that a chat is never locked out of editing while memory cannot be reached.
   * Never fails.
   */
  readonly refusal: (session: SessionSchema.Info) => Effect.Effect<string | undefined>
}

/** How long the read that says whether memory can be reached may take before an edit or the end of a turn goes ahead. */
export const REACH = "2 seconds"

export class Service extends Context.Service<Service, Interface>()("@opencode/MemoryPlans") {}

type Db = Database.Interface["db"]

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const endpoints = yield* PacerEndpoint.Service
    const catalogs = yield* PacerModels.Service
    const client = yield* MemoryClient.Service
    const projects = yield* PacerProject.Service
    const agents = yield* Agent.Service
    const texts = yield* MemoryTexts.Service

    /** Whether the chat's agent may call `task`, for a chat whose start is not recorded (`freeze_prompt` off). */
    const allowed = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      const agent = (yield* agents.select(session.agent)).info
      if (!agent) return false
      const rule = Permission.merge(agent.permissions, session.permissions ?? []).findLast((rule) =>
        Wildcard.match("task", rule.action),
      )
      return !(rule?.resource === "*" && rule.effect === "deny")
    })

    /** The chat's place as CPP says it, copied into its metadata when it moved, and the check's line. */
    const chat = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      options?: Parameters<MemoryClient.Interface["chat"]>[1],
    ) {
      const named = yield* projects.session(session)
      if (named.project === undefined) return undefined
      // A chat that names no agent runs as the default one.
      const agent = String((yield* agents.select(session.agent)).id)
      const answer = yield* client
        .withHeaders(
          PacerHeaders.chat({
            sessionID: session.id,
            parentID: session.parentID,
            project: named.headers,
            agent,
          }),
        )
        .chat(named.project, options)
      if (answer.place !== undefined) {
        const place = MemoryTask.fromPlace(answer.place)
        if (!MemoryTask.at(session.metadata, place))
          yield* bus.publish(SessionEvent.MetadataUpdated, {
            sessionID: session.id,
            metadata: MemoryTask.placed(session.metadata, place),
          })
      }
      return answer
    })

    return Service.of({
      planned: Effect.fn("MemoryPlans.planned")(function* (session) {
        // Without the server, or on one that serves no memory now, the task tool answers that memory is unavailable.
        if ((yield* endpoints.get()) === undefined) return false
        const catalog = yield* catalogs.get()
        if (catalog && catalog.pacer?.memory?.tools !== true) return false
        const block = yield* MemoryOffer.newestBlock(db, session.id)
        if (!block?.visible || block.unavailable) return false
        const tools = yield* recorded(db, session.id)
        if (tools === undefined) return yield* allowed(session)
        // In Code Mode the recorded definitions hold `execute`, and the catalog says whether the server's `task` runs
        // in it: one that does is the tool the chat can call now.
        return tools.task || (tools.execute && catalog?.pacer?.tools?.get("task")?.codemode === true)
      }),
      check: Effect.fn("MemoryPlans.check")(function* (session) {
        return (yield* chat(session))?.check ?? null
      }),
      keepGoing: () => Effect.map(catalogs.get(), (catalog) => catalog?.pacer?.memory?.keepGoing === true),
      next: Effect.fn("MemoryPlans.next")(function* (session, running) {
        return (yield* chat(session, { timeout: REACH, next: { running } }))?.next ?? null
      }),
      refusal: Effect.fn("MemoryPlans.refusal")(function* (session) {
        const refused = (yield* texts.get())?.refused
        if (refused === undefined) return undefined
        const answer = yield* chat(session, { timeout: REACH }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("memory cannot be reached, so an edit outside a task goes ahead", {
              sessionID: session.id,
              reason: error.message,
            }).pipe(Effect.as(undefined)),
          ),
        )
        // CPP may know the chat inside a task its metadata did not say yet.
        if (answer === undefined || answer.place) return undefined
        return refused
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Database.node,
    PacerEndpoint.node,
    PacerModels.node,
    MemoryClient.node,
    MemoryTexts.node,
    PacerProject.node,
    Agent.node,
  ],
})

/**
 * Whether the tools recorded at the chat's latest cold point, with what its tool messages changed since, hold `task` and whether they hold `execute` (Code Mode's
 * tool, whose catalog decides whether `task` runs in it); undefined when none are recorded. One lookup, which reads the
 * recorded definitions in the database without decoding them here.
 */
const recorded = Effect.fnUntraced(function* (db: Db, sessionID: SessionSchema.ID) {
  const holds = (name: string) =>
    sql<number>`exists (select 1 from ${PromptToolsTable}, json_each(${PromptToolsTable.value}) where ${PromptToolsTable.hash} = case when ${PromptStartTable.marks} is null then ${PromptStartTable.tools} else ${PromptStartTable.told_tools} end and json_extract(json_each.value, '$.name') = ${name})`
  const row = yield* db
    .select({ task: holds("task"), execute: holds("execute") })
    .from(PromptStartTable)
    .where(eq(PromptStartTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? undefined : { task: row.task === 1, execute: row.execute === 1 }
})
