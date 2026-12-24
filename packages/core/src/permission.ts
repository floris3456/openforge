export * as Permission from "./permission.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { isRecord } from "@opencode/util/record"
import path from "node:path"
import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Schema, Scope, Semaphore, Stream } from "effect"
import { Permission } from "@opencode/schema/permission"
import type { Tool } from "@opencode/schema/tool"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { SessionContinuity } from "./continuity.js"
import { Environment } from "./environment/index.js"
import { Location } from "./location.js"
import { Machines } from "./machine/machines.js"
import { ManagedPolicy } from "./managed-policy.js"
import { Agent } from "./agent.js"
import { SessionErrors } from "./session/error.js"
import { SessionEvent } from "./session/event.js"
import { InteractionSettlement } from "./session/interaction-settlement.js"
import { SessionSchema } from "./session/schema.js"
import { SessionStore } from "./session/store.js"
import { PermissionPolicy } from "./permission/policy.js"
import { PermissionRefusal } from "./permission/refusal.js"
import { PermissionSaved } from "./permission/saved.js"
import { PluginHooks } from "./plugin/hooks.js"

export * as Policy from "./permission/policy.js"
const PermissionEffect = Permission.Effect
export { PermissionEffect as Effect }
export { Rule, Ruleset } from "@opencode/schema/permission"
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]

export const ID = Permission.ID
export type ID = typeof ID.Type

export const Source = Permission.Source
export type Source = typeof Source.Type

export const Request = Permission.Request
export type Request = typeof Request.Type

export const Reply = Permission.Reply
export type Reply = typeof Reply.Type

export interface AssertInput extends Omit<Request, "id" | "message"> {
  readonly id?: ID
  readonly agent?: Agent.ID
}

/** The requester fields of a permission request made by a tool call. */
export const invocation = (context: Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">) => ({
  sessionID: context.sessionID,
  agent: context.agent,
  source: { type: "tool" as const, messageID: context.messageID, id: context.id },
})

export interface ReplyInput {
  readonly requestID: ID
  readonly reply: Reply
  readonly message?: string
  /** Replies only to a request of this Session. */
  readonly sessionID?: SessionSchema.ID
}

export interface AskResult {
  readonly id: ID
  readonly effect: Permission.Effect
}

export { Event } from "@opencode/schema/permission"

/**
 * Rules that settle a request which would otherwise ask, for work nobody is present to answer, such as a schedule's
 * check. A request they do not allow is denied. Configured denies still win, as they are evaluated first.
 */
export const Unattended = Context.Reference<Permission.Ruleset | undefined>("@opencode/Permission/Unattended", {
  defaultValue: () => undefined,
})

export class DeclinedError extends Schema.TaggedError<DeclinedError>()("Permission.DeclinedError", {}) {}

export class CancelledError extends Schema.TaggedError<CancelledError>()("Permission.CancelledError", {}) {
  override get message() {
    return "Permission request cancelled because the location shut down."
  }
}

export class CorrectedError extends Schema.TaggedError<CorrectedError>()("Permission.CorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return this.feedback
  }
}

export class BlockedError extends Schema.TaggedError<BlockedError>()("Permission.BlockedError", {
  rules: Permission.Ruleset,
  permission: Schema.String,
  resources: Schema.Array(Schema.String),
  reason: Schema.String.pipe(Schema.optional),
}) {
  override get message() {
    // openforge: the rule that denies it and what the agent may do instead (`PermissionRefusal`).
    return this.reason ?? PermissionRefusal.message(this)
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Permission.NotFoundError", {
  requestID: ID,
}) {}

export class AlreadyExistsError extends Schema.TaggedError<AlreadyExistsError>()("Permission.AlreadyExistsError", {
  requestID: ID,
}) {
  override get message() {
    return `Permission request already pending: ${this.requestID}`
  }
}

export type Error = BlockedError | CorrectedError

export { type EvaluateOptions, ignoresCase, pathActions } from "./permission/policy.js"

/** Path case-sensitivity options for the enclosing Location and any paired machines. */
export const evaluateOptions = Effect.gen(function* () {
  const environment = Option.getOrUndefined(yield* Effect.serviceOption(Environment.Service))
  const location = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
  const machines = Option.getOrUndefined(yield* Effect.serviceOption(Machines.Service))
  const isServerLocation =
    (!environment || environment.id === Environment.localID) && location?.workspaceID === undefined
  const caseInsensitive = locationCaseInsensitive(environment, location)
  const machineCaseInsensitive =
    isServerLocation && machines
      ? (machine: string) => machines.caseInsensitive(Environment.ID.make(machine))
      : undefined
  if (caseInsensitive === undefined && machineCaseInsensitive === undefined) return undefined
  return {
    ...(caseInsensitive !== undefined ? { caseInsensitive } : {}),
    ...(machineCaseInsensitive ? { machineCaseInsensitive } : {}),
  } satisfies PermissionPolicy.EvaluateOptions
})

function locationCaseInsensitive(environment?: Environment.Interface, location?: Location.Interface) {
  if (environment && !environment.local) return environment.caseInsensitive ?? environment.path === path.win32
  if (location?.workspaceID !== undefined) return false
  return environment?.caseInsensitive
}

/**
 * What "Allow always" saves for a web URL: its site, so approving one page doesn't allow every URL. Rules match the URL
 * as written, so the site is kept as written, with and without a path. The site ends where URL parsing ends it,
 * including at `\`, which parsers treat as `/`. A URL with credentials or whitespace in its site
 * (`https://opencode.ai@evil.com` goes to evil.com) saves only itself. Rules treat `*` and `?` as wildcards, so a site
 * with either, such as `https://*`, gets no pattern, and neither does an unusual URL with either: no "Allow always".
 */
export function site(url: string) {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0]
  if (origin) return [origin, `${origin}/*`]
  return /[*?]/.test(url) ? [] : [url]
}

export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return PermissionPolicy.evaluate(PermissionPolicy.fromRules(...rulesets), action, resource)
}

/** True when every resource for `action` is denied; trailing narrow denies preserve a blanket deny while any `allow` or `ask` keeps the action reachable. */
export function isActionDenied(action: string, ...rulesets: Permission.Ruleset[]): boolean {
  return PermissionPolicy.isActionDenied(PermissionPolicy.fromRules(...rulesets), action)
}

/** Whether a rerun tool asks what it asked before the restart; a changed file changes the metadata's diff. */
function sameRequest(left: Request, right: Request) {
  return (
    left.action === right.action &&
    SessionContinuity.same(left.resources, right.resources) &&
    SessionContinuity.same(left.save ?? [], right.save ?? []) &&
    SessionContinuity.same(left.metadata ?? {}, right.metadata ?? {})
  )
}

export interface Interface {
  readonly close: Effect.Effect<void>
  readonly ask: (input: AssertInput) => Effect.Effect<AskResult, SessionErrors.NotFoundError | AlreadyExistsError>
  readonly assert: (input: AssertInput) => Effect.Effect<void, Error | SessionErrors.NotFoundError>
  /** Fails only when the rules deny the request; never asks the user. */
  readonly assertNotDenied: (input: AssertInput) => Effect.Effect<void, BlockedError | SessionErrors.NotFoundError>
  /** True only when the rules already allow the request; never asks the user. */
  readonly allows: (input: AssertInput) => Effect.Effect<boolean, SessionErrors.NotFoundError>
  readonly reply: (input: ReplyInput) => Effect.Effect<void, NotFoundError>
  readonly get: (id: ID) => Effect.Effect<Request | undefined>
  readonly forSession: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Request>>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
  /**
   * Marks `call` as made by `parent`, such as a call inside a Code Mode program. It has an ID of its own but no row,
   * so until the scope closes, requests naming it as their source show on `parent`'s row.
   */
  readonly nested: (call: Tool.CallID, parent: Tool.CallID) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

interface Pending {
  readonly request: Request
  readonly agent?: Agent.ID
  readonly deferred: Deferred.Deferred<void, DeclinedError | CancelledError | CorrectedError>
  /** Stored, so the rerun of the asking tool after a restart finds it, and its answer. */
  readonly durable: boolean
}

const StoredReply = Schema.Struct({ reply: Reply, message: Schema.optional(Schema.String) })
const decodeRequest = Schema.decodeUnknownOption(Request)
const decodeReply = Schema.decodeUnknownOption(StoredReply)
// Replies a client may resend; enough for any burst of asks.
const REPLIED_LIMIT = 1_000

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const location = yield* Location.Service
    const agents = yield* Agent.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const hooks = yield* PluginHooks.Service
    const options = yield* evaluateOptions
    const continuity = yield* SessionContinuity.Service
    const pending = new Map<ID, Pending>()
    const replied = new Map<ID, SessionSchema.ID>()
    const parents = new Map<string, Tool.CallID>()
    let closed = false

    const settle = (deferred: Pending["deferred"], reply: typeof StoredReply.Type) => {
      if (reply.reply !== "reject") return Deferred.succeed(deferred, undefined)
      return Deferred.fail(
        deferred,
        reply.message ? new CorrectedError({ feedback: reply.message }) : new DeclinedError(),
      )
    }

    // Serializes a rerun taking its stored request with an answer to that stored request.
    const restoring = Semaphore.makeUnsafe(1)

    const remember = (request: Request) => {
      replied.set(request.id, request.sessionID)
      if (replied.size <= REPLIED_LIMIT) return
      const [oldest] = replied.keys()
      replied.delete(oldest)
    }

    const close = Effect.gen(function* () {
      closed = true
      // A stopping process keeps its stored requests for the rerun of their tools in the next one.
      const declined = continuity.stopping() ? [] : Array.from(pending.values())
      yield* Effect.forEach(declined, (item) =>
        bus
          .publish(Permission.Event.Replied, {
            sessionID: item.request.sessionID,
            requestID: item.request.id,
            reply: "reject",
          })
          .pipe(
            Effect.ensuring(Deferred.fail(item.deferred, new CancelledError())),
            Effect.ensuring(item.durable ? continuity.requests.remove(item.request.id) : Effect.void),
          ),
      )
      pending.clear()
    }).pipe(Effect.uninterruptible)
    yield* Effect.addFinalizer(() => close)

    const savedPolicy = Effect.fnUntraced(function* () {
      return PermissionPolicy.fromRules(
        (yield* saved.list({ projectID: location.project.id })).map(
          (item): Permission.Rule => ({
            action: item.action,
            resource: item.resource,
            effect: "allow",
          }),
        ),
      )
    })

    const configured = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, agentID?: Agent.ID) {
      const session = yield* sessions.get(sessionID)
      if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
      const agent = yield* agents.resolve(agentID ?? session.agent)
      return PermissionPolicy.fromRules(agent?.permissions ?? missingAgentPermissions, session.permissions ?? [])
    })

    const nested: Interface["nested"] = (call, parent) =>
      Effect.acquireRelease(
        // A call nested in a nested call shows on the row the outer one shows on.
        Effect.sync(() => void parents.set(call, parents.get(parent) ?? parent)),
        () => Effect.sync(() => void parents.delete(call)),
      )

    function row(source: AssertInput["source"]) {
      const parent = source && parents.get(source.id)
      return parent ? { ...source, id: parent } : source
    }

    const evaluateInput = Effect.fnUntraced(function* (input: AssertInput) {
      const statements = ManagedPolicy.statements(yield* config.entries())
      const base = yield* configured(input.sessionID, input.agent)
      if (PermissionPolicy.evaluateAll(base, input.action, input.resources, options) === "deny")
        return { effect: "deny" as const, policy: base }
      const policy = ManagedPolicy.toolPolicy(statements, input, options)
      if (policy?.effect === "deny") return { effect: "deny" as const, message: policy.message, policy: base }
      const saveDenied = ManagedPolicy.saveDenied(statements, input, options)
      const effective = saveDenied ? base : PermissionPolicy.fallback(base, yield* savedPolicy())
      const effect = PermissionPolicy.evaluateAll(effective, input.action, input.resources, options)
      const event = yield* hooks.trigger("permission", "evaluate", {
        sessionID: input.sessionID,
        agent: input.agent,
        action: input.action,
        resources: input.resources,
        metadata: input.metadata,
        source: row(input.source),
        effect,
      })
      const unattended = yield* Unattended
      if (event.effect !== "deny" && policy?.effect === "ask") {
        if (unattended === undefined)
          return { effect: "ask" as const, message: event.message, policy: effective, required: true }
        return {
          effect: "deny" as const,
          message: `Permission ${input.action} needs approval, and nobody is present to give it`,
          policy: effective,
        }
      }
      const save = saveDenied ? undefined : input.save
      if (event.effect !== "ask" || unattended === undefined)
        return { effect: event.effect, message: event.message, policy: effective, save }
      // When an evaluate hook downgraded `allow` to `ask`, unattended rules must explicitly allow the request
      // rather than inheriting the pre-hook `allow` from `effective`.
      const settled =
        effect === "ask" ? PermissionPolicy.override(effective, unattended) : PermissionPolicy.fromRules(unattended)
      if (
        (effect === "ask" || input.resources.length > 0) &&
        PermissionPolicy.evaluateAll(settled, input.action, input.resources, options) === "allow"
      )
        return { effect: "allow" as const, policy: effective }
      return {
        effect: "deny" as const,
        message: `Permission ${input.action} needs approval, and nobody is present to give it`,
        policy: effective,
      }
    })

    const blocked = (
      input: AssertInput,
      result: { readonly policy: PermissionPolicy.Policy; readonly message?: string },
    ) =>
      new BlockedError({
        rules: PermissionPolicy.relevant(result.policy, input.action),
        permission: input.action,
        resources: input.resources,
        reason: result.message,
      })

    function request(
      input: AssertInput,
      result: { readonly message?: string; readonly required?: boolean; readonly save?: readonly string[] },
    ): Request {
      const base = input.metadata && withoutUndefined(input.metadata)
      const metadata = result.required ? { ...base, required: true } : base
      return {
        id: input.id ?? ID.create(),
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        save: result.save,
        metadata,
        source: row(input.source),
        message: result.message,
      }
    }

    /** What the asking tool call asked before a restart, when this call is its rerun. */
    const stored = (input: Pick<Request, "sessionID" | "source">) =>
      Effect.gen(function* () {
        if (input.source === undefined || !(yield* continuity.rerun(input.source.id))) return undefined
        return yield* continuity.requests.find("permission", {
          sessionID: input.sessionID,
          messageID: input.source.messageID,
          callID: input.source.id,
        })
      })

    const create = (request: Request, agent?: Agent.ID, durable = false) =>
      restoring.withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const deferred = yield* Deferred.make<void, DeclinedError | CancelledError | CorrectedError>()
            const before = durable ? yield* stored(request) : undefined
            const previous = before && Option.getOrUndefined(decodeRequest(before.request))
            // The rerun asks what it asked before: the same request, shown with the same id, and any answer applies.
            const same = before && previous && before.agent === agent && sameRequest(previous, request)
            if (before && !same) yield* continuity.requests.remove(before.id)
            const value = same ? { ...request, id: previous.id } : request
            const item: Pending = { request: value, agent, deferred, durable }
            const answered = same ? Option.getOrUndefined(decodeReply(before.reply)) : undefined
            if (answered) {
              yield* settle(deferred, answered)
              return item
            }
            if (closed) {
              yield* Deferred.fail(deferred, new CancelledError())
              return item
            }
            if (pending.has(value.id)) return yield* new AlreadyExistsError({ requestID: value.id })
            pending.set(value.id, item)
            if (durable && !same && value.source)
              yield* continuity.requests.add({
                id: value.id,
                sessionID: value.sessionID,
                kind: "permission",
                messageID: value.source.messageID,
                callID: value.source.id,
                request: value,
                ...(agent === undefined ? {} : { agent }),
              })
            yield* bus
              .publish(Permission.Event.Asked, value)
              .pipe(Effect.onError(() => Effect.sync(() => pending.delete(value.id))))
            return item
          }),
        ),
      )

    const ask = Effect.fn("Permission.ask")(function* (input: AssertInput) {
      if (closed) return { id: input.id ?? ID.create(), effect: "deny" as const }
      const result = yield* evaluateInput(input)
      const value = request(input, result)
      if (result.effect === "ask") yield* create(value, input.agent)
      return { id: value.id, effect: result.effect }
    })

    const assert = Effect.fn("Permission.assert")((input: AssertInput) =>
      Effect.gen(function* () {
        // A running step still borrows this Location after reload. Only creating a prompt needs an open Location.
        const result = yield* evaluateInput(input)
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (result.effect === "deny") return yield* blocked(input, result)
            if (result.effect === "allow") return
            // A wait the tool can rerun after a stop is stored; the rerun's request then takes the stored id.
            const durable = input.source !== undefined && (yield* continuity.survives(input.source.id))
            const item = yield* create(request(input, result), input.agent, durable).pipe(
              // Internal callers never supply a request ID, so a duplicate is a defect here, not caller input.
              Effect.catchTag("Permission.AlreadyExistsError", (error) => Effect.die(error)),
            )
            return yield* restore(continuity.wait(input.source?.id, Deferred.await(item.deferred))).pipe(
              // Raise defects so tool mapError handlers can't turn a stop into a regular tool result.
              // SessionModelRequest recovers them. Corrections stay typed so the model gets the feedback.
              Effect.catchTag(["Permission.DeclinedError", "Permission.CancelledError"], Effect.die),
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  // A stop keeps the request, and any answer, for the next process.
                  if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && continuity.stopping()) return
                  // openforge (workspace task 9y963kyfz8c7): still here when its wait ends means nobody answered it.
                  const unanswered = pending.delete(item.request.id) && !closed
                  if (item.durable) yield* continuity.requests.remove(item.request.id)
                  if (unanswered)
                    yield* bus.publish(Permission.Event.Cancelled, {
                      sessionID: item.request.sessionID,
                      requestID: item.request.id,
                    })
                }),
              ),
            )
          }),
        )
      }),
    )

    const assertNotDenied = Effect.fn("Permission.assertNotDenied")(function* (input: AssertInput) {
      const result = yield* evaluateInput(input)
      if (result.effect !== "deny") return
      return yield* blocked(input, result)
    })

    const allows = Effect.fn("Permission.allows")(function* (input: AssertInput) {
      return (yield* evaluateInput(input)).effect === "allow"
    })

    // The answer is stored before it reaches the tool, so a stop in between still delivers it to the rerun.
    // openforge (workspace task 9y963kyfz8c7): no longer listed once its end is told, or a client that reads the list
    // then would show it again, and nothing would take it away.
    const answer = (item: Pending, reply: typeof StoredReply.Type) =>
      Effect.gen(function* () {
        const { id, sessionID } = item.request
        pending.delete(id)
        remember(item.request)
        yield* bus.publish(Permission.Event.Replied, { sessionID, requestID: id, reply: reply.reply }).pipe(
          Effect.andThen(item.durable ? continuity.requests.reply(id, reply) : Effect.void),
          Effect.onError(() =>
            Effect.sync(() => {
              replied.delete(id)
              pending.set(id, item)
            }),
          ),
        )
        yield* settle(item.deferred, reply)
      })

    // A request asked before a restart whose tool has not run again yet: the answer waits for the rerun.
    const replyStored = (input: ReplyInput) =>
      Effect.gen(function* () {
        const row = yield* continuity.requests.get(input.requestID)
        const request = row?.kind === "permission" ? Option.getOrUndefined(decodeRequest(row.request)) : undefined
        if (!row || !request || (input.sessionID !== undefined && request.sessionID !== input.sessionID))
          return yield* new NotFoundError({ requestID: input.requestID })
        if (row.reply !== undefined && row.reply !== null) return
        yield* continuity.requests.reply(request.id, {
          reply: input.reply,
          ...(input.reply === "reject" && input.message ? { message: input.message } : {}),
        })
        if (input.reply === "always" && request.save?.length)
          yield* saved.add({ projectID: location.project.id, action: request.action, resources: request.save })
        remember(request)
        yield* bus.publish(Permission.Event.Replied, {
          sessionID: request.sessionID,
          requestID: request.id,
          reply: input.reply,
        })
      })

    const asked = (id: ID) => pending.has(id) || replied.has(id)

    const reply = Effect.fn("Permission.reply")(function* (input: ReplyInput) {
      if (asked(input.requestID)) return yield* replyAsked(input)
      // A rerun may be taking its stored request: once it has, the answer is for the request it asked again.
      return yield* restoring
        .withPermit(Effect.suspend(() => (asked(input.requestID) ? replyAsked(input) : replyStored(input))))
        .pipe(Effect.uninterruptible)
    })

    // A request this process asked.
    const replyAsked = (input: ReplyInput) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const existing = pending.get(input.requestID)
          const owner = existing?.request.sessionID ?? replied.get(input.requestID)
          if (owner === undefined || (input.sessionID !== undefined && owner !== input.sessionID))
            return yield* new NotFoundError({ requestID: input.requestID })
          // A client that resends an answer it already gave gets the same success.
          if (!existing) return

          if (input.reply === "reject") {
            const stored = { reply: "reject" as const, ...(input.message ? { message: input.message } : {}) }
            yield* answer(existing, stored)
            for (const item of Array.from(pending.values())) {
              if (item.request.sessionID !== existing.request.sessionID) continue
              if (item.request.source?.messageID !== existing.request.source?.messageID) continue
              // Feedback applies to the whole batch, so parallel asks don't end the step.
              yield* answer(item, stored)
            }
            return
          }

          if (input.reply === "always" && existing.request.save?.length) {
            yield* saved.add({
              projectID: location.project.id,
              action: existing.request.action,
              resources: existing.request.save,
            })
          }
          yield* answer(existing, { reply: input.reply })
          if (input.reply !== "always" || !existing.request.save?.length) return

          for (const item of Array.from(pending.values())) {
            if (item.request.metadata?.required === true) continue
            const result = yield* evaluateInput({ ...item.request, agent: item.agent }).pipe(
              Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
            )
            if (result?.effect !== "allow") continue
            yield* answer(item, { reply: "always" })
          }
        }),
      )

    const list = Effect.fn("Permission.list")(function* () {
      return Array.from(pending.values(), (item) => item.request)
    })

    const get = Effect.fn("Permission.get")(function* (id: ID) {
      return pending.get(id)?.request
    })

    const forSession = Effect.fn("Permission.forSession")(function* (sessionID: SessionSchema.ID) {
      return Array.from(pending.values(), (item) => item.request).filter((request) => request.sessionID === sessionID)
    })

    // Standalone asks have no awaiting fiber, so a Session delete must reject them at the owner.
    yield* bus.subscribe(SessionEvent.Deleted).pipe(
      Stream.runForEach((event) =>
        InteractionSettlement.settle({ sessionID: event.data.sessionID, permission: { forSession, reply } }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    return Service.of({ ask, assert, assertNotDenied, allows, reply, get, forSession, list, nested, close })
  }),
)

// Tools copy optional inputs straight into metadata, nested objects included; undefined values are not JSON
// and would fail the HttpApi response encoder when clients list pending requests.
function withoutUndefined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, isRecord(value) ? withoutUndefined(value) : value]),
  )
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Config.node,
    Environment.node,
    Location.node,
    Machines.node,
    Agent.node,
    SessionStore.node,
    PermissionSaved.node,
    PluginHooks.node,
    SessionContinuity.node,
  ],
})
