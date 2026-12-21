export * as SubagentCaps from "./subagent-caps.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { ConfigAgent } from "@opencode/schema/config/agent"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, FiberSet, Layer, Option, Semaphore, Stream } from "effect"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Instance } from "../instance/service.js"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { SessionEvent } from "./event.js"
import type { SessionSchema } from "./schema.js"
import { ToolRefusal } from "../tool/refusal.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, section 2): an agent's `subagents.max` and `roles` cap the
// children of its chat working at once, in all and per role (the child's agent). What counts is a child that works, or
// works through a chat below it (draining, its job running, or a background job of its own running, such as a render
// in a shell), and one another call of the subagent tool is starting or sending work to, or a wake is waking. The caps
// stop the subagent tool's own starts and follow-ups, and hold a board news wake (`wake`) until a place frees: the
// person's verdict still wakes a chat at once, since CLIProxyPacer answers it alone while the wake is held. A child
// woken by the person or by its own children always runs. A follow-up to a child already working joins its run and
// adds none.

/** A child counted against its parent's caps. */
export interface Working {
  readonly role: string
  readonly title: string
  /** Its chat; none yet while another call is still making it. */
  readonly id?: SessionSchema.ID
}

/** The place a call holds against its parent's caps until the call ends; its `id` is set once its child is made. */
export interface Slot {
  readonly parent: SessionSchema.ID
  readonly role: string
  readonly title: string
  id?: SessionSchema.ID
}

/** A wake of a chat: told whether its parent's caps have a place for it now. */
export type Admit = (room: boolean) => Effect.Effect<void>

export interface Interface {
  /**
   * Holds a place for one more `role` child of `parent` (`target` for a follow-up), or fails with the refusal when the
   * parent's agent's caps are full. Undefined when nothing needs holding: no caps, or a follow-up to a working child.
   */
  readonly reserve: (input: Reserve) => Effect.Effect<Slot | undefined, ToolFailure>
  readonly release: (slot: Slot | undefined) => Effect.Effect<void>
  /**
   * Wakes chat `sessionID` with `admit(true)` while its parent's caps have a place for it, holding that place until
   * `admit` ends, and at once for a chat that is no subagent or whose parent has no caps. Otherwise `admit(false)` runs
   * now, and the wake waits, one a chat (a newer in place of the one waiting), until a place frees under its parent,
   * when `admit(true)` runs. `admit` never fails.
   */
  readonly wake: (sessionID: SessionSchema.ID, admit: Admit) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentCaps") {}

interface Reserve {
  readonly parent: SessionSchema.ID
  readonly caps: ConfigAgent.Subagents | undefined
  readonly role: string
  readonly title: string
  readonly target?: SessionSchema.Info
}

/** Why one more `role` child working would exceed `caps`, or undefined when it fits. */
export function refusal(caps: ConfigAgent.Subagents | undefined, role: string, working: ReadonlyArray<Working>) {
  const cap = caps?.roles?.[role]
  const same = working.filter((child) => child.role === role)
  if (cap !== undefined && same.length >= cap) return text(role, cap, same.map(named))
  if (caps?.max !== undefined && working.length >= caps.max)
    return text(
      "subagents",
      caps.max,
      working.map((child) => `${child.role} ${named(child)}`),
    )
  return undefined
}

/** Wakes waiting at most; past it the one waiting longest goes, its news left with CLIProxyPacer. */
export const WAITING = 1_000

// Typed, so that the nodes that take this one don't infer through a Location's services.
export const layer: Layer.Layer<Service, never, Session.Service | Job.Service | Bus.Service | Instance.Service> =
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const instances = yield* Instance.Service
      const fork = yield* FiberSet.makeRuntime<never, void, never>()
      const slots = new Set<Slot>()
      // Oldest first.
      const waiting = new Map<SessionSchema.ID, Admit>()
      // One wake decided at a time, so that a wake run once a place frees runs once.
      const deciding = yield* Semaphore.make(1)

      const running = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        return (yield* sessions.active).has(sessionID) || (yield* jobs.get(sessionID))?.status === "running"
      })

      /** The children of `parent` that work, each itself or through a chat below it: draining, or owning a running job. */
      const busy = Effect.fnUntraced(function* (parent: SessionSchema.ID) {
        const seen = new Map<SessionSchema.ID, Option.Option<SessionSchema.Info>>()
        const lookup = (id: SessionSchema.ID) => {
          const known = seen.get(id)
          if (known !== undefined) return Effect.succeed(known)
          return sessions.get(id).pipe(
            Effect.option,
            Effect.tap((found) => Effect.sync(() => seen.set(id, found))),
          )
        }
        const childOf = (id: SessionSchema.ID, levels: number): Effect.Effect<Option.Option<SessionSchema.Info>> =>
          lookup(id).pipe(
            Effect.flatMap((found) => {
              if (Option.isNone(found) || found.value.parentID === undefined || levels === 0)
                return Effect.succeed(Option.none())
              if (found.value.parentID === parent) return Effect.succeed(found)
              return childOf(found.value.parentID, levels - 1)
            }),
          )
        const owners = (yield* jobs.runningBackground).map((recovery) =>
          recovery.kind === "subagent" ? recovery.childSessionID : recovery.sessionID,
        )
        const found = yield* Effect.forEach(new Set([...(yield* sessions.active), ...owners]), (id) =>
          childOf(id, LEVELS),
        )
        return new Map(found.flatMap((child) => (Option.isSome(child) ? [[child.value.id, child.value] as const] : [])))
      })

      /** The place {@link Interface.reserve} holds, or the refusal's text when the caps are full. */
      const place = Effect.fnUntraced(function* (input: Reserve) {
        if (input.caps?.max === undefined && input.caps?.roles?.[input.role] === undefined) return undefined
        if (input.target !== undefined && (yield* running(input.target.id))) return undefined
        const children = yield* busy(input.parent)
        if (input.target !== undefined && children.has(input.target.id)) return undefined
        const now = [...children.values()].map((child) => ({
          role: child.agent ?? "subagent",
          title: child.title ?? child.id,
          id: child.id,
        }))
        // Synchronous from here, so that calls made side by side count each other's places.
        const held = [...slots].filter(
          (slot) =>
            slot.parent === input.parent &&
            (slot.id === undefined || (slot.id !== input.target?.id && !now.some((child) => child.id === slot.id))),
        )
        const refused = refusal(input.caps, input.role, [...now, ...held])
        if (refused !== undefined) return refused
        const slot: Slot = { parent: input.parent, role: input.role, title: input.title, id: input.target?.id }
        slots.add(slot)
        return slot
      })

      /** The place waking `sessionID` takes under its parent's caps, as {@link place} answers. */
      const placeOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const child = Option.getOrUndefined(yield* sessions.get(sessionID).pipe(Effect.option))
        if (child?.parentID === undefined) return undefined
        const parent = Option.getOrUndefined(yield* sessions.get(child.parentID).pipe(Effect.option))
        if (parent === undefined) return undefined
        const agent = yield* Effect.serviceOption(Agent.Service).pipe(
          Effect.flatMap((agents) =>
            Option.isSome(agents) ? agents.value.resolve(parent.agent) : Effect.succeed(undefined),
          ),
          instances.provide(parent),
          Effect.orElseSucceed(() => undefined),
        )
        return yield* place({
          parent: parent.id,
          caps: agent?.subagents,
          role: child.agent ?? "subagent",
          title: child.title ?? child.id,
          target: child,
        })
      })

      const release = (slot: Slot | undefined) =>
        Effect.sync(() => {
          if (slot === undefined || !slots.delete(slot)) return
          if (waiting.size > 0) fork(retry)
        })

      /** Runs `admit(true)` with the place it holds, given back when it ends. */
      const run = (admit: Admit, slot: Slot | undefined) =>
        admit(true).pipe(Effect.ensuring(Effect.sync(() => slot && slots.delete(slot))))

      /** The wakes waiting whose parent has a place for them now, each run, oldest first. */
      const retry = deciding.withPermit(
        Effect.gen(function* () {
          for (const [sessionID, admit] of [...waiting]) {
            if (waiting.get(sessionID) !== admit) continue
            const placed = yield* placeOf(sessionID)
            if (typeof placed === "string") continue
            waiting.delete(sessionID)
            yield* run(admit, placed)
          }
        }),
      )

      // A place frees when a chat's run ends, once it is idle: its terminal event comes before its run is over.
      yield* bus
        .subscribe([
          SessionEvent.Execution.Succeeded,
          SessionEvent.Execution.Failed,
          SessionEvent.Execution.Interrupted,
        ])
        .pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (waiting.size === 0) return
              if (event.type === "session.execution.interrupted" && event.data.reason === "shutdown") return
              fork(sessions.wait(event.data.sessionID).pipe(Effect.ignore, Effect.andThen(retry)))
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )

      return Service.of({
        reserve: (input) =>
          place(input).pipe(
            Effect.flatMap((placed) =>
              typeof placed === "string"
                ? Effect.fail(new ToolFailure({ message: placed, metadata: ToolRefusal.metadata("subagent places") }))
                : Effect.succeed(placed),
            ),
          ),
        release,
        wake: (sessionID, admit) =>
          deciding.withPermit(
            Effect.gen(function* () {
              const placed = yield* placeOf(sessionID)
              if (typeof placed !== "string") {
                waiting.delete(sessionID)
                return yield* run(admit, placed)
              }
              waiting.delete(sessionID)
              waiting.set(sessionID, admit)
              if (waiting.size > WAITING) waiting.delete(waiting.keys().next().value!)
              yield* admit(false)
            }),
          ),
      })
    }),
  )

export const node = makeGlobalNode({ service: Service, layer, deps: [Session.node, Job.node, Bus.node, Instance.node] })

/** How many chats up from a working one to look for the parent's child. */
const LEVELS = 8

const named = (child: Working) => `"${child.title}" (${child.id ?? "starting"})`

const text = (label: string, cap: number, names: ReadonlyArray<string>) =>
  `${label}: ${names.length} of ${cap} working${names.length > 0 ? ` (${names.join(", ")})` : ""}: wait for one to end.`
