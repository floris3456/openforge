export * as MemoryOrders from "./orders.js"

import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Agent } from "../agent.js"
import { PacerHeaders } from "../pacer/headers.js"
import { PacerModels } from "../pacer/models.js"
import { PacerProject } from "../pacer/project.js"
import type { SessionSchema } from "../session/schema.js"
import { MemoryClient } from "./client.js"

// Which of the owner's rulings an order touches (the workspace's task r5qjs6f9tz9d): once a chat's order to a subagent
// has gone out, CPP is asked beside it (`POST …/orders`, while its capabilities say `order_rulings`), and what it
// answers, made ready by CPP, stands under the tool's own result (`SubagentTool`). The order never waits for it and
// never changes by it: whatever goes wrong here ends as no text and one line in the log.

/** How long the answer is waited for, from when the order went out. */
export const WAIT = "10 seconds"
/** The most characters of an order CPP takes; the rest of a longer one is left out. */
export const ORDER = 32_000
/** The most characters of an answer that are shown: CPP promises no more. */
export const SHOWN = 800

export interface Order {
  /** The order as the subagent gets it, without what openforge adds. */
  readonly text: string
  readonly to: SessionSchema.ID
  readonly task?: string
}

/** An order that was asked about. */
export interface Asked {
  /** What to show under the result, once it is there or the wait is over: undefined for nothing. Never fails. */
  readonly text: Effect.Effect<string | undefined>
  /** Whether `text` answers at once. */
  readonly settled: () => boolean
}

export interface Interface {
  /** Asks about an order that went out; returns at once and never fails. */
  readonly ask: (sender: SessionSchema.Info, order: Order) => Effect.Effect<Asked>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MemoryOrders") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const catalogs = yield* PacerModels.Service
    const projects = yield* PacerProject.Service
    const client = yield* MemoryClient.Service
    const agents = yield* Agent.Service
    // The question outlives a call that moved to the background, never this location.
    const scope = yield* Scope.Scope

    const question = Effect.fnUntraced(function* (sender: SessionSchema.Info, order: Order) {
      if ((yield* catalogs.get())?.pacer?.memory?.orderRulings !== true) return undefined
      const chat = yield* projects.session(sender)
      if (chat.project === undefined) return undefined
      const agent = yield* agents.select(sender.agent)
      const answer = yield* client
        .withHeaders(
          PacerHeaders.chat({
            sessionID: sender.id,
            parentID: sender.parentID,
            project: chat.headers,
            agent: String(agent.id),
          }),
        )
        .orders(chat.project, { ...order, text: first(order.text, ORDER) }, { timeout: WAIT })
      return answer === null || answer.trim() === "" ? undefined : first(answer.trim(), SHOWN)
    })

    return Service.of({
      ask: Effect.fnUntraced(function* (sender, order) {
        const fiber = yield* question(sender, order).pipe(
          Effect.timeoutOrElse({ duration: WAIT, orElse: () => Effect.fail({ _tag: "no answer in time" }) }),
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isSuccess(exit)
              ? Effect.succeed(exit.value)
              : // Never the error's own words: an answer that refuses the order may quote it.
                Effect.logWarning("an order went out without the rulings it touches", {
                  sessionID: sender.id,
                  to: order.to,
                  why: why(exit),
                }).pipe(Effect.as(undefined)),
          ),
          Effect.forkIn(scope),
        )
        return {
          text: Fiber.await(fiber).pipe(Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : undefined))),
          settled: () => fiber.pollUnsafe() !== undefined,
        }
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PacerModels.node, PacerProject.node, MemoryClient.node, Agent.node],
})

/** The first `most` characters, never half of one. */
export function first(text: string, most: number) {
  return text.length <= most ? text : Array.from(text).slice(0, most).join("")
}

/** What went wrong, by its name alone. */
export function why(exit: Exit.Failure<unknown, { readonly _tag: string }>) {
  const error = Exit.findErrorOption(exit)
  return error._tag === "Some" ? error.value._tag : "unexpected"
}

/** The note a chat reads with its next request when the call that sent the order had moved on before the answer came. */
export function noteText(order: { readonly to: SessionSchema.ID; readonly description: string }, text: string) {
  return `For the order you sent to subagent ${order.to} ("${order.description}"):\n\n${text}`
}
