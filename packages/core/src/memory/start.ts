export * as MemoryStart from "./start.js"

import { and, desc, eq, gt, type SQL, sql } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Option, Stream, type Duration } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import { PacerHeaders } from "../pacer/headers.js"
import { PacerModels } from "../pacer/models.js"
import { PacerProject } from "../pacer/project.js"
import { SessionEvent } from "../session/event.js"
import { SessionMark } from "../session/mark.js"
import type { SessionSchema } from "../session/schema.js"
import { SessionMessageTable } from "../session/sql.js"
import { SessionTaskInput } from "../session/task-input.js"
import { MemoryClient } from "./client.js"
import { MemoryFollowed } from "./followed.js"
import { MemoryKnown } from "./known.js"
import { MemoryOffer } from "./offer.js"
import { MemoryPrompt } from "./prompt.js"
import { MemorySummary } from "./summary.js"
import { MemoryTask } from "./task.js"
import { MemoryTexts } from "./texts.js"
import { MemoryWait } from "./wait.js"

// The start block (the workspace's spec `docs/specs/memory.md`, section 3): one durable synthetic message per span of
// a chat the model sees, put in at the step boundary before the step's request is built. CPP writes it (`POST …/start`
// with the tools the agent may use, workspace reference `docs/reference/cpp-tools-api.md`); openforge decides when it
// goes in, and its line in the person's view. As with file instructions (`SessionInstructions`), the message's
// metadata is the only ledger: a block that a compaction or a revert took out of view is built again, from the chat's
// newest prompt and, after a compaction on a server with `summary`, with the entries close to its summary
// (`MemorySummary`). It is stored, so every step of the span sends the same bytes. It goes in only where the chat's
// prompt cache is new anyway, before the span's first step: a chat that stepped without one gets none until its next
// compaction, nor does a chat whose project CPP keeps memory from (`MemoryClient.Closed`, workspace spec
// `docs/specs/cpp-projects.md`). One whose first step only had no time left for it (`MemoryWait`) gets it before its
// next step, at the chat's end, where it changes nothing sent before. Its memory tools are its tool list's
// (`PacerOffer`).

/** How long the start call may take before a step that no prompt waits for goes on without it. */
const TIMEOUT = "2 seconds"
/** The same when it carries a compaction's summary, which the server searches part by part. */
const SUMMARY_TIMEOUT = "5 seconds"
/** How many entries the block holds at most, on a server that answers no prompts (`MemoryPrompt`). */
const LIMIT = 5

export interface Interface {
  /**
   * Puts a start block in the chat when none is in view, then the entries close to each new prompt (`MemoryPrompt`).
   * Never fails. A prompt that waits, `since` when it came in, waits at most `MemoryWait.LIMIT` for all of it; where none
   * does, each call has its own limit.
   */
  readonly ensure: (input: {
    readonly session: SessionSchema.Info
    /** The agent the chat runs as: its role. */
    readonly agent: string
    /** Which of CPP's memory tools the agent may use, for CPP to say in the block (`tools` of its start). */
    readonly recall: boolean
    readonly remember: boolean
    readonly task: boolean
    readonly since?: number
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MemoryStart") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const kv = yield* KV.Service
    const projects = yield* PacerProject.Service
    const endpoints = yield* PacerEndpoint.Service
    const catalogs = yield* PacerModels.Service
    const client = yield* MemoryClient.Service
    const prompts = yield* MemoryPrompt.Service
    const texts = yield* MemoryTexts.Service
    // What followed a search is added beside the chat; built with the start block, it runs wherever chats run.
    yield* MemoryFollowed.Service

    // What a server said of memory, for a chat that starts before its catalog is read again. A catalog is set only
    // while the endpoint it was read from is still the current one (`PacerModels.refresh`).
    yield* catalogs.changes().pipe(
      Stream.runForEach((catalog) =>
        Effect.gen(function* () {
          const endpoint = yield* endpoints.get()
          if (catalog && endpoint) yield* MemoryKnown.write(kv, endpoint, catalog)
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    // The chats whose step had no time left for the block, and since when: their next step tries again.
    const missed = new Map<SessionSchema.ID, number>()

    /** The block the chat is to get now; undefined when it gets none. Writes nothing. */
    const read = Effect.fnUntraced(function* (input: Parameters<Interface["ensure"]>[0]) {
      const endpoint = yield* endpoints.get()
      if (endpoint === undefined) return
      // Whether the server serves memory before anything of the chat is looked up: on a server without it, a step
      // costs memory nothing.
      const catalog = yield* catalogs.get()
      // Not read yet, as right after a start: as the server was last known.
      if (!(catalog ? catalog.pacer?.memory?.tools === true : yield* MemoryKnown.read(kv, endpoint))) return
      // A chat in no project has no memory: nothing of it is looked up, at any step.
      const chat = yield* projects.session(input.session)
      const project = chat.project
      if (project === undefined) return
      const sessionID = input.session.id
      const last = yield* MemoryOffer.newestBlock(db, sessionID)
      if (last?.visible) return
      if (yield* MemoryOffer.stepped(db, sessionID, missed.get(sessionID))) return
      // A server that answers each prompt gives the block no entries: they come with the prompts.
      const limit = catalog?.pacer?.memory?.prompt === true ? 0 : LIMIT
      const prompt = yield* newestPrompt(sessionID)
      if (!prompt) return
      const memory = client.withHeaders(
        PacerHeaders.chat({ sessionID, parentID: input.session.parentID, project: chat.headers, agent: input.agent }),
      )
      const request = {
        // Cut as the server counts, in code points.
        prompt: [...prompt].slice(0, 2_000).join(""),
        limit,
        tools: { recall: input.recall, remember: input.remember, task: input.task },
      }
      // After a compaction, the entries close to its summary; a chat's first block has none to search.
      const compaction =
        limit === 0 && catalog?.pacer?.memory?.summary === true
          ? yield* MemoryOffer.newestCompaction(db, sessionID)
          : undefined
      const summary = compaction ? MemorySummary.parts(compaction.summary) : []
      // The limit of a prompt that waits ends the calls itself.
      const limited = (own: Duration.Input) => (input.since === undefined ? { timeout: own } : {})
      const plain = memory.start(project, request, limited(TIMEOUT))
      return yield* (
        summary.length
          ? memory
              .start(
                project,
                { ...request, summary, exclude: yield* MemoryOffer.inView(db, sessionID) },
                limited(SUMMARY_TIMEOUT),
              )
              .pipe(
                Effect.map((started) => ({ started, summary: true })),
                // Without the summary's entries the block is built as it would be without a summary.
                Effect.catch((error) =>
                  error._tag === "MemoryClient.Closed"
                    ? Effect.fail(error)
                    : Effect.logInfo("memory gave no entries for the summary", { reason: error.message }).pipe(
                        Effect.andThen(plain),
                        Effect.map((started) => ({ started, summary: false })),
                      ),
                ),
              )
          : plain.pipe(Effect.map((started) => ({ started, summary: false })))
      ).pipe(
        Effect.map((answer) => ({
          text: answer.started.text,
          description: lineOf(answer.started, answer.summary),
          place: answer.started.place,
          memory: {
            project,
            recall: answer.started.recall,
            entries: answer.started.entries,
            ...(answer.started.said ? { said: answer.started.said } : {}),
            // What the task part may show, so that a prompt's entries leave them out.
            shown: answer.started.shown,
          },
        })),
        // CPP keeps the project's memory from this key: no block till the chat's next cold point.
        Effect.catchTag("MemoryClient.Closed", (closed) =>
          Effect.logInfo("memory is closed to this chat's project", {
            project,
            type: closed.type,
            name: closed.project,
            moved: closed.moved,
          }).pipe(Effect.as(undefined)),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("memory's start block could not be read", { reason: error.message })
            // A chat that had a block before keeps it: after a compaction its message is still stored. A revert
            // deletes the messages it takes back, the block among them, so a failure right after one gives CPP's line
            // for memory out of reach, as it was last read; none when it never was.
            const text = last?.text ?? (yield* texts.get())?.unavailable
            if (text === undefined) return undefined
            return {
              text,
              description: last ? "Memory as before" : "Memory unavailable",
              place: undefined,
              memory: { project, unavailable: true },
            }
          }),
        ),
      )
    })

    const ensure = Effect.fn("MemoryStart.ensure")(function* (input: Parameters<Interface["ensure"]>[0]) {
      const sessionID = input.session.id
      const found = yield* MemoryWait.within(read(input), input.since)
      if (Option.isNone(found)) {
        if (!missed.has(sessionID)) missed.set(sessionID, yield* Clock.currentTimeMillis)
        return
      }
      missed.delete(sessionID)
      const block = found.value
      if (block === undefined) return
      if (block.place !== undefined) {
        const place = MemoryTask.fromPlace(block.place)
        if (!MemoryTask.at(input.session.metadata, place))
          yield* bus.publish(SessionEvent.MetadataUpdated, {
            sessionID,
            metadata: MemoryTask.placed(input.session.metadata, place),
          })
      }
      yield* bus.publish(SessionEvent.Synthetic, {
        sessionID,
        text: block.text,
        description: block.description,
        metadata: { memory: block.memory },
      })
    })

    const newestPrompt = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const newest = (type: "user" | "synthetic", ...where: ReadonlyArray<SQL | undefined>) =>
        db
          .select({
            seq: SessionMessageTable.seq,
            text: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.text')`,
          })
          .from(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, type), ...where))
          .orderBy(desc(SessionMessageTable.seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
      const person = yield* newest("user")
      const [marked] = yield* SessionMark.find(db, sessionID, [SessionMark.AUTOMATION], { after: person?.seq, limit: 1 })
      const automation = yield* newest(
        "synthetic",
        marked
          ? eq(SessionMessageTable.seq, marked.seq)
          : and(
              person && gt(SessionMessageTable.seq, person.seq),
              SessionMark.unmarked(sessionID),
              SessionTaskInput.row,
            ),
      )
      const text = (automation ?? person)?.text
      return typeof text === "string" ? text : undefined
    })

    return Service.of({
      // The block is a help, never a condition of the step: a defect here is logged and the step goes on.
      ensure: (input) =>
        ensure(input).pipe(
          Effect.catchDefect((defect) => Effect.logWarning("memory's start block failed", { defect: String(defect) })),
          Effect.andThen(prompts.ask({ session: input.session, agent: input.agent, since: input.since })),
        ),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Database.node,
    KV.node,
    PacerEndpoint.node,
    PacerModels.node,
    PacerProject.node,
    MemoryClient.node,
    MemoryFollowed.node,
    MemoryPrompt.node,
    MemoryTexts.node,
  ],
})

/**
 * The block's line in the chat's view (spec notice-view, section 4): what it holds, as the TUI shows it. The model gets
 * the block's text only, never this.
 */
function lineOf(started: MemoryClient.Started, summary: boolean) {
  if (started.entries.length > 0) return summary ? "Memory close to the summary" : "Memory nearest to the prompt"
  // A server that names no `said`, or a summary without vectors, cannot tell why none came.
  if (!summary || !started.meaning || started.said === undefined) return "Memory"
  const said = started.said.length
  if (said === 0) return "Memory · nothing close to the summary"
  return `Memory · the summary already says the ${said} ${said === 1 ? "entry" : "entries"} close to it`
}
