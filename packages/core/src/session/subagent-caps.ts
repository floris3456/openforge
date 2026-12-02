export * as SubagentCaps from "./subagent-caps.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { ConfigAgent } from "@opencode/schema/config/agent"
import { Effect, Option } from "effect"
import type { Job } from "../job.js"
import type { Session } from "../session.js"
import type { SessionSchema } from "./schema.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, section 2): an agent's `subagents.max` and `roles` cap the
// children of its chat working at once, in all and per role (the child's agent). What counts is a child that works, or
// works through a chat below it (draining, its job running, or a background job of its own running, such as a render
// in a shell), and one another call of the subagent tool is starting or sending work to. The caps stop only the
// subagent tool's own starts and follow-ups: a child woken by the person, by news or by its own children always runs.
// A follow-up to a child already working joins its run and adds none.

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

export const make = (deps: { readonly sessions: Session.Interface; readonly jobs: Job.Interface }) => {
  const slots = new Set<Slot>()

  const running = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    return (yield* deps.sessions.active).has(sessionID) || (yield* deps.jobs.get(sessionID))?.status === "running"
  })

  /** The children of `parent` that work, each itself or through a chat below it: draining, or owning a running job. */
  const busy = Effect.fnUntraced(function* (parent: SessionSchema.ID) {
    const seen = new Map<SessionSchema.ID, Option.Option<SessionSchema.Info>>()
    const lookup = (id: SessionSchema.ID) => {
      const known = seen.get(id)
      if (known !== undefined) return Effect.succeed(known)
      return deps.sessions.get(id).pipe(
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
    const owners = (yield* deps.jobs.runningBackground).map((recovery) =>
      recovery.kind === "subagent" ? recovery.childSessionID : recovery.sessionID,
    )
    const found = yield* Effect.forEach(new Set([...(yield* deps.sessions.active), ...owners]), (id) =>
      childOf(id, LEVELS),
    )
    return new Map(found.flatMap((child) => (Option.isSome(child) ? [[child.value.id, child.value] as const] : [])))
  })

  /**
   * Holds a place for one more `role` child of `parent` (`target` for a follow-up), or fails with the refusal when the
   * parent's agent's caps are full. Undefined when nothing needs holding: no caps, or a follow-up to a working child.
   */
  const reserve = Effect.fnUntraced(function* (input: {
    readonly parent: SessionSchema.ID
    readonly caps: ConfigAgent.Subagents | undefined
    readonly role: string
    readonly title: string
    readonly target?: SessionSchema.Info
  }) {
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
    if (refused !== undefined) return yield* new ToolFailure({ message: refused })
    const slot: Slot = { parent: input.parent, role: input.role, title: input.title, id: input.target?.id }
    slots.add(slot)
    return slot
  })

  const release = (slot: Slot | undefined) =>
    Effect.sync(() => {
      if (slot !== undefined) slots.delete(slot)
    })

  return { reserve, release }
}

/** How many chats up from a working one to look for the parent's child. */
const LEVELS = 8

const named = (child: Working) => `"${child.title}" (${child.id ?? "starting"})`

const text = (label: string, cap: number, names: ReadonlyArray<string>) =>
  `${label}: ${names.length} of ${cap} working${names.length > 0 ? ` (${names.join(", ")})` : ""}: wait for one to end.`
