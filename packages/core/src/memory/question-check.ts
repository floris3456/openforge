export * as MemoryQuestionCheck from "./question-check.js"

import { Context, Effect, Exit, Layer } from "effect"
import type { Question } from "@opencode/schema/question"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Agent } from "../agent.js"
import { KV } from "../kv.js"
import { PacerHeaders } from "../pacer/headers.js"
import { PacerModels } from "../pacer/models.js"
import { PacerProject } from "../pacer/project.js"
import type { SessionSchema } from "../session/schema.js"
import { SessionStore } from "../session/store.js"
import { MemoryClient } from "./client.js"
import { MemoryOrders } from "./orders.js"

// Whether a question states something none of its options lets the person refuse (the workspace's task jrgxfc1hcpgm):
// before it goes out, CPP is asked (`POST …/questions/check`, while its capabilities say `question_check`). What it
// answers, made ready by CPP, is what the agent reads instead of an answer, once: the chat's next question goes out
// unchecked. Whatever goes wrong here lets the question out, with one line in the log.

/** How long the answer is waited for. */
export const WAIT = "10 seconds"

export interface Interface {
  /** What the chat's agent is told instead of an answer; undefined when its question may go out. Never fails. */
  readonly check: (
    sessionID: SessionSchema.ID,
    questions: ReadonlyArray<Question.Prompt>,
  ) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MemoryQuestionCheck") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const catalogs = yield* PacerModels.Service
    const projects = yield* PacerProject.Service
    const client = yield* MemoryClient.Service
    const agents = yield* Agent.Service
    const store = yield* SessionStore.Service
    const kv = yield* KV.Service

    const ask = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, questions: ReadonlyArray<Question.Prompt>) {
      if ((yield* catalogs.get())?.pacer?.memory?.questionCheck !== true) return undefined
      const session = yield* store.get(sessionID)
      if (!session) return undefined
      const chat = yield* projects.session(session)
      if (chat.project === undefined) return undefined
      // Kept in the database, so that a restart in between doesn't have the question come back again.
      if ((yield* kv.take(returned(sessionID))) !== undefined) return undefined
      const agent = yield* agents.select(session.agent)
      const answer = yield* client
        .withHeaders(
          PacerHeaders.chat({
            sessionID,
            parentID: session.parentID,
            project: chat.headers,
            agent: String(agent.id),
          }),
        )
        .checkQuestions(chat.project, questions, { timeout: WAIT })
      const text = answer.text?.trim()
      if (text) return MemoryOrders.first(text, MemoryOrders.SHOWN)
      if (answer.why === "busy" || answer.why === "late") return yield* Effect.fail({ _tag: answer.why })
      return undefined
    })

    return Service.of({
      check: Effect.fn("MemoryQuestionCheck.check")(function* (sessionID, questions) {
        const exit = yield* ask(sessionID, questions).pipe(
          Effect.timeoutOrElse({ duration: WAIT, orElse: () => Effect.fail({ _tag: "no answer in time" }) }),
          Effect.exit,
        )
        if (Exit.isSuccess(exit)) {
          if (exit.value !== undefined) yield* kv.set(returned(sessionID), true)
          return exit.value
        }
        // Never the error's own words: an answer that refuses the question may quote it.
        yield* Effect.logWarning("a question went out unchecked", { sessionID, why: MemoryOrders.why(exit) })
        return undefined
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PacerModels.node, PacerProject.node, MemoryClient.node, Agent.node, SessionStore.node, KV.node],
})

/** Where it is kept that the chat's last question was given back. */
const returned = (sessionID: SessionSchema.ID) => `question-returned/${sessionID}`
