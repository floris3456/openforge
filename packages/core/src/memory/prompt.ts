export * as MemoryPrompt from "./prompt.js"

import { and, asc, eq, gt, inArray, sql } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Option } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import { PacerHeaders } from "../pacer/headers.js"
import { PacerModels } from "../pacer/models.js"
import { PacerProject } from "../pacer/project.js"
import { SessionEvent } from "../session/event.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import { SessionMessageTable } from "../session/sql.js"
import { SessionTaskInput } from "../session/task-input.js"
import { MemoryClient } from "./client.js"
import { MemoryOffer } from "./offer.js"
import { MemoryPromptTable } from "./prompt.sql.js"
import { MemoryWait } from "./wait.js"

// Every prompt (the workspace's spec `docs/specs/memory.md`, section 3, "Every prompt"): when a prompt reaches
// a chat that has memory, CPP is asked once for the entries that match it closely, and its message of them goes in
// stored right after it, before the step that answers it. The board's news for the chat comes with the answer and
// follows as a notice of its own, "Board news" (the workspace's task a42h1j187wqc). Nothing earlier in the chat
// changes, so the prompt cache holds up to the prompt. No entries, no time left (`MemoryWait`), an error or memory
// closed put nothing in, and nothing says so. Each prompt is asked once: its entries' message's metadata (`memoryPrompt.prompt`) records it,
// else a row of `memory_prompt`, so a restart or a step tried again does not ask again.

export interface Interface {
  /**
   * Asks memory for each prompt since the chat's last step that was not asked yet. Never fails, and takes at most
   * `MemoryWait.LIMIT` for all of them, counted from `since`, when the first of them came in, or from now.
   */
  readonly ask: (input: {
    readonly session: SessionSchema.Info
    /** The agent the chat runs as: its role. */
    readonly agent: string
    readonly since?: number
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MemoryPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const projects = yield* PacerProject.Service
    const endpoints = yield* PacerEndpoint.Service
    const catalogs = yield* PacerModels.Service
    const client = yield* MemoryClient.Service

    /** What the prompts are asked with; undefined when there is nothing to ask. */
    const prepare = Effect.fnUntraced(function* (input: Parameters<Interface["ask"]>[0]) {
      // Whether the server answers prompts before anything of the chat is looked up: elsewhere a step costs nothing.
      if ((yield* endpoints.get()) === undefined) return
      const memoryOf = (yield* catalogs.get())?.pacer?.memory
      if (memoryOf?.prompt !== true || memoryOf.tools !== true) return
      // A chat in no project has no memory: nothing of it is looked up, at any step.
      const chat = yield* projects.session(input.session)
      const project = chat.project
      if (project === undefined) return
      const sessionID = input.session.id
      const prompts = yield* unasked(sessionID)
      if (!prompts.length) return
      // A chat has memory while its start block in view offers it; one built while memory was unreachable asks nothing.
      const block = yield* MemoryOffer.newestBlock(db, sessionID)
      if (!block?.visible || block.unavailable) return
      const memory = client.withHeaders(
        PacerHeaders.chat({ sessionID, parentID: input.session.parentID, project: chat.headers, agent: input.agent }),
      )
      return { project, prompts, memory }
    })

    const ask = Effect.fn("MemoryPrompt.ask")(function* (input: Parameters<Interface["ask"]>[0]) {
      const since = input.since ?? (yield* Clock.currentTimeMillis)
      const prepared = Option.getOrUndefined(yield* MemoryWait.within(prepare(input), since))
      if (prepared === undefined) return
      const { project, prompts, memory } = prepared
      const sessionID = input.session.id
      // One after another, so a prompt's entries are in view, and left out, for the next.
      yield* Effect.forEach(
        prompts,
        Effect.fnUntraced(function* (prompt) {
          if ((yield* MemoryWait.left(since)) === 0) return
          // Cut as the server counts, in code points.
          const text = [...prompt.text].slice(0, 2_000).join("")
          const answer = text.trim()
            ? Option.getOrUndefined(
                yield* MemoryOffer.inView(db, sessionID).pipe(
                  Effect.flatMap((exclude) => memory.prompt(project, { prompt: text, exclude })),
                  Effect.catch((error) =>
                    Effect.logInfo("memory gave no entries for the prompt", { reason: error.message }).pipe(
                      Effect.as(undefined),
                    ),
                  ),
                  (asked) => MemoryWait.within(asked, since),
                ),
              )
            : undefined
          const parts = partsOf(answer)
          if (answer && parts.memory)
            yield* bus.publish(SessionEvent.Synthetic, {
              sessionID,
              text: parts.memory,
              description: "Memory close to the prompt",
              metadata: {
                memoryPrompt: { project, recall: answer.recall, entries: answer.entries, prompt: prompt.id },
              },
            })
          if (parts.news)
            yield* bus.publish(SessionEvent.Synthetic, {
              sessionID,
              text: parts.news,
              description: "Board news",
              metadata: { boardNews: { project, prompt: prompt.id } },
            })
          if (parts.memory) return
          yield* db
            .insert(MemoryPromptTable)
            .values({
              message_id: prompt.id,
              session_id: sessionID,
              project,
              recall: answer?.recall ?? null,
              time_created: Date.now(),
            })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
        }),
        { discard: true },
      )
    })

    /**
     * The person's and automations' prompts after the chat's last step (and its latest compaction) that memory was not asked for: one
     * lookup when there are none, as at every step that answers no new prompt.
     */
    const unasked = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const prompts = yield* db
        .select({
          id: SessionMessageTable.id,
          seq: SessionMessageTable.seq,
          text: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.text')`,
        })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            SessionTaskInput.row,
            sql`${SessionMessageTable.seq} > coalesce((select max(${sql.raw("before.seq")}) from ${SessionMessageTable} as before
              where ${sql.raw("before.session_id")} = ${sessionID} and (${sql.raw("before.type")} = 'assistant'
                or (${sql.raw("before.type")} = 'compaction' and json_extract(${sql.raw("before.data")}, '$.status') = 'completed'))), -1)`,
          ),
        )
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      if (!prompts.length) return []
      const ids = prompts.map((prompt) => prompt.id)
      const recorded = yield* db
        .select({ id: MemoryPromptTable.message_id })
        .from(MemoryPromptTable)
        .where(inArray(MemoryPromptTable.message_id, ids))
        .all()
        .pipe(Effect.orDie)
      const messaged = yield* db
        .select({ id: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.metadata.memoryPrompt.prompt')` })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "synthetic"),
            gt(SessionMessageTable.seq, prompts[0]!.seq),
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.memoryPrompt.prompt') is not null`,
          ),
        )
        .all()
        .pipe(Effect.orDie)
      const asked = new Set<unknown>([...recorded.map((row) => row.id), ...messaged.map((row) => row.id)])
      return prompts.flatMap((prompt) =>
        asked.has(prompt.id) ? [] : [{ id: prompt.id as SessionMessage.ID, text: String(prompt.text ?? "") }],
      )
    })

    return Service.of({
      // A help, never a condition of the step: a defect here is logged and the step goes on.
      ask: (input) =>
        ask(input).pipe(
          Effect.catchDefect((defect) =>
            Effect.logWarning("memory's prompt entries failed", { defect: String(defect) }),
          ),
        ),
    })
  }),
)

/**
 * The two notices an answer makes: memory's entries, and the board's news for the chat (the task tool's, which is not
 * memory). CPP gives them apart; an older CPP gives one text, which is the board's news when it holds no entries.
 */
function partsOf(answer: MemoryClient.Prompted | undefined) {
  if (!answer?.text) return { memory: null, news: null }
  if (answer.parts) return answer.parts
  return answer.entries.length ? { memory: answer.text, news: null } : { memory: null, news: answer.text }
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Database.node, PacerEndpoint.node, PacerModels.node, PacerProject.node, MemoryClient.node],
})
