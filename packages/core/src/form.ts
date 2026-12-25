export * as Form from "./form.js"

import { Form } from "@opencode/schema/form"
import {
  Cache,
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "./bus.js"
import { SessionContinuity } from "./continuity.js"
import { SessionEvent } from "./session/event.js"
import { InteractionSettlement } from "./session/interaction-settlement.js"
import { SessionSchema } from "./session/schema.js"

const RETENTION = Duration.minutes(10)

export const ID = Form.ID
export type ID = typeof ID.Type

export const Info = Form.Info
export type Info = typeof Info.Type

export const Field = Form.Field
export type Field = Form.Field

export const Fields = Form.Fields
export type Fields = Form.Fields

export const When = Form.When
export type When = Form.When

export const State = Form.State
export type State = typeof State.Type
export type TerminalState = Exclude<State, { readonly status: "pending" }>
/**
 * openforge: what `askUntil` ends with when its `until` came first: the form stays pending, shown to the person, and
 * `value` is what `until` gave.
 */
export interface Open<A> {
  readonly status: "open"
  readonly form: Info
  /** Stored, so a restart shows it again and keeps its answer. */
  readonly durable: boolean
  readonly value: A
}

export const Answer = Form.Answer
export type Answer = typeof Answer.Type

export const Reply = Form.Reply
export type Reply = typeof Reply.Type

export { Event } from "@opencode/schema/form"

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Form.NotFoundError", {
  id: ID,
}) {
  override get message() {
    return `Form not found: ${this.id}`
  }
}

export class AlreadySettledError extends Schema.TaggedError<AlreadySettledError>()("Form.AlreadySettledError", {
  id: ID,
}) {
  override get message() {
    return `Form already settled: ${this.id}`
  }
}

export class AlreadyExistsError extends Schema.TaggedError<AlreadyExistsError>()("Form.AlreadyExistsError", {
  id: ID,
}) {
  override get message() {
    return `Form already exists: ${this.id}`
  }
}

/**
 * openforge: the location an open question was shown in closed (a configuration reload) while it waited for its answer.
 * It is still pending, and stored when durable: its follower shows it again where the chat's location is now.
 */
export class ClosedError extends Schema.TaggedError<ClosedError>()("Form.ClosedError", {
  id: ID,
}) {
  override get message() {
    return `Form's location closed while it was open: ${this.id}`
  }
}

export class InvalidAnswerError extends Schema.TaggedError<InvalidAnswerError>()("Form.InvalidAnswerError", {
  id: ID,
  message: Schema.String,
}) {}

export class InvalidFormError extends Schema.TaggedError<InvalidFormError>()("Form.InvalidFormError", {
  message: Schema.String,
}) {}

export type CreateInput = Omit<Form.Info, "id"> & { readonly id?: ID }

export interface ReplyInput {
  readonly id: ID
  readonly answer: Answer
  /** The Session the answer is for; a question of another Session is not found. */
  readonly sessionID?: string
}

export interface CancelOptions {
  readonly message?: string
  /** The Session the form is for; a question of another Session is not found. */
  readonly sessionID?: string
}

export interface ListInput {
  readonly sessionID?: Form.Info["sessionID"]
}

export interface Interface {
  readonly close: Effect.Effect<void>
  readonly create: (input: CreateInput) => Effect.Effect<Info, AlreadyExistsError | InvalidFormError>
  readonly ask: (input: CreateInput) => Effect.Effect<TerminalState, AlreadyExistsError | InvalidFormError>
  /**
   * openforge: `ask` until `until` succeeds first; the form then stays pending, shown, and its stored question is kept
   * for `opened`, which runs before this returns, even when the caller is interrupted, and follows it (`settled`).
   */
  readonly askUntil: <A>(
    input: CreateInput,
    until: Effect.Effect<A>,
    opened: (open: Open<A>) => Effect.Effect<void>,
  ) => Effect.Effect<TerminalState | Open<A>, AlreadyExistsError | InvalidFormError>
  /**
   * openforge: resolves with how an open form was settled: answered, or dismissed (also by a withdrawal). Fails with
   * `ClosedError` when this location closes first: `close` leaves open forms pending, for their follower to show again.
   */
  readonly settled: (id: ID) => Effect.Effect<TerminalState, NotFoundError | ClosedError>
  /**
   * openforge: shows a stored open question again, with the same id, in a new process (its call returned before the
   * restart) or a location built anew (a configuration reload); settled at once when it was answered or dismissed
   * while no location showed it. Undefined for a row that holds no form.
   */
  readonly reopen: (request: SessionContinuity.PendingRequest) => Effect.Effect<Info | undefined>
  readonly get: (id: ID) => Effect.Effect<Info, NotFoundError>
  readonly list: (input?: ListInput) => Effect.Effect<ReadonlyArray<Info>>
  readonly state: (id: ID) => Effect.Effect<State, NotFoundError>
  readonly reply: (input: ReplyInput) => Effect.Effect<void, AlreadySettledError | InvalidAnswerError | NotFoundError>
  readonly cancel: (id: ID, options?: CancelOptions) => Effect.Effect<void, AlreadySettledError | NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Form") {}

interface Entry {
  readonly form: Info
  readonly state: State
  readonly deferred: Deferred.Deferred<TerminalState>
  /** Stored, so the rerun of the asking tool after a restart finds it, and its answer. */
  readonly durable?: boolean
  /** openforge: left open by its asking call and followed; `close` leaves it pending for its follower. */
  readonly open?: boolean
}

/** The tool call a question belongs to, as the question tool records it. */
const ToolSource = Schema.Struct({ tool: Schema.Struct({ messageID: Schema.String, id: Schema.String }) })
const toolSource = (metadata: unknown) => Option.getOrUndefined(Schema.decodeUnknownOption(ToolSource)(metadata))?.tool
const decodeInfo = Schema.decodeUnknownOption(Info)
const decodeAnswer = Schema.decodeUnknownOption(Answer)
/**
 * A stored question that was dismissed, kept in its reply where an answer would be. No answer has this shape (an
 * answer's values are never objects), so a release that only knows answers asks the question again.
 */
const Dismissed = Schema.Struct({ cancelled: Schema.Struct({ message: Schema.optional(Schema.String) }) })
const decodeDismissed = Schema.decodeUnknownOption(Dismissed)
const dismissal = (message: string | undefined) => ({ cancelled: message === undefined ? {} : { message } })
const cancelled = (message: string | undefined): Extract<TerminalState, { status: "cancelled" }> => ({
  status: "cancelled",
  ...(message === undefined ? {} : { message }),
})
/** What a stored reply settled its question with: an answer or a dismissal. */
const settledBy = (reply: unknown): TerminalState | undefined => {
  const answer = decodeAnswer(reply)
  if (Option.isSome(answer)) return { status: "answered", answer: answer.value }
  return Option.getOrUndefined(Option.map(decodeDismissed(reply), (value) => cancelled(value.cancelled.message)))
}
const sameForm = (left: Info, right: Omit<Info, "id">) =>
  left.title === right.title && SessionContinuity.same(left.fields, right.fields)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const continuity = yield* SessionContinuity.Service
    // Serializes a rerun taking its stored question with an answer to that stored question.
    const restoring = Semaphore.makeUnsafe(1)
    let closed = false
    // Done once `close` has run: an open form's follower learns that it must show it again elsewhere.
    const shut = yield* Deferred.make<void>()
    const forms = yield* Cache.makeWith<ID, Entry>(
      () => Effect.die(new Error("Form cache must be used via set/getSuccess, never get")),
      {
        capacity: Number.MAX_SAFE_INTEGER,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && exit.value.state.status === "pending" ? Duration.infinity : RETENTION,
      },
    )

    /** What the asking tool call asked before a restart, when this call is its rerun. */
    const stored = (input: CreateInput) =>
      Effect.gen(function* () {
        const source = toolSource(input.metadata)
        if (source === undefined || !(yield* continuity.rerun(source.id))) return undefined
        return yield* continuity.requests.find("form", {
          sessionID: SessionSchema.ID.make(input.sessionID),
          messageID: source.messageID,
          callID: source.id,
        })
      })

    const requireEntry = Effect.fn("Form.requireEntry")((id: ID) =>
      Cache.getSuccess(forms, id).pipe(
        Effect.flatMap((entry) => Effect.fromOption(entry, () => new NotFoundError({ id }))),
      ),
    )

    const createEntry = (input: CreateInput, durable: boolean) =>
      restoring.withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const before = durable ? yield* stored(input) : undefined
            const previous = before && Option.getOrUndefined(decodeInfo(before.request))
            // The rerun asks what it asked before: the same question, shown with the same id, and any answer applies.
            const same = before && previous && sameForm(previous, input)
            if (before && !same) yield* continuity.requests.remove(before.id)
            const id = same ? previous.id : (input.id ?? ID.create())
            const existing = yield* Cache.getSuccess(forms, id)
            if (Option.isSome(existing)) return yield* new AlreadyExistsError({ id })
            const invalid = validateFields(input.fields)
            if (invalid) return yield* new InvalidFormError({ message: invalid })
            const form: Info = {
              id,
              sessionID: input.sessionID,
              title: input.title,
              ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
              fields: input.fields,
            }
            // Answered or dismissed before the restart, or while no process asked it, as one resent through a release
            // switch arrives.
            const state: State = (same ? settledBy(before.reply) : undefined) ?? { status: "pending" }
            const deferred = yield* Deferred.make<TerminalState>()
            if (state.status !== "pending") yield* Deferred.succeed(deferred, state)
            yield* Cache.set(forms, id, { form, state, deferred, durable })
            if (state.status !== "pending") return form
            const source = durable && !same ? toolSource(input.metadata) : undefined
            if (source)
              yield* continuity.requests.add({
                id,
                sessionID: SessionSchema.ID.make(input.sessionID),
                kind: "form",
                messageID: source.messageID,
                callID: source.id,
                request: form,
              })
            yield* bus.publish(Form.Event.Created, { form }).pipe(Effect.onError(() => Cache.invalidate(forms, id)))
            if (closed) yield* cancel(id).pipe(Effect.orDie)
            return form
          }),
        ),
      )

    const create = Effect.fn("Form.create")((input: CreateInput) => createEntry(input, false))

    const asking = <A>(input: CreateInput, until: Effect.Effect<A>, opened: (open: Open<A>) => Effect.Effect<void>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // A question its tool can rerun after a stop is stored; the rerun finds it and its answer.
          const callID = toolSource(input.metadata)?.id
          const form = yield* createEntry(input, yield* continuity.survives(callID))
          const entry = yield* requireEntry(form.id).pipe(Effect.orDie)
          const open = until.pipe(
            Effect.map((value): Open<A> => ({ status: "open", form, durable: entry.durable === true, value })),
          )
          return yield* restore(continuity.wait(callID, Effect.raceFirst(Deferred.await(entry.deferred), open))).pipe(
            Effect.onExit((exit) => {
              // An open question stays shown, and stored, for whoever follows it.
              if (Exit.isSuccess(exit) && exit.value.status === "open")
                return Cache.getSuccess(forms, form.id).pipe(
                  Effect.flatMap((current) =>
                    Option.isSome(current) ? Cache.set(forms, form.id, { ...current.value, open: true }) : Effect.void,
                  ),
                  Effect.andThen(opened(exit.value)),
                )
              const interrupted = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
              // A stop keeps the question, and any answer or dismissal, for the next process.
              if (interrupted && continuity.stopping()) return Effect.void
              const forget = entry.durable ? continuity.requests.remove(form.id) : Effect.void
              return interrupted ? Effect.ignore(cancel(form.id)).pipe(Effect.andThen(forget)) : forget
            }),
          )
        }),
      )

    const ask = Effect.fn("Form.ask")((input: CreateInput) =>
      asking(input, Effect.never, () => Effect.void).pipe(
        Effect.flatMap((state) =>
          state.status === "open" ? Effect.die(new Error("Form.ask never leaves a form open")) : Effect.succeed(state),
        ),
      ),
    )

    const askUntil = Effect.fn("Form.askUntil")(
      <A>(input: CreateInput, until: Effect.Effect<A>, opened: (open: Open<A>) => Effect.Effect<void>) =>
        asking(input, until, opened),
    )

    const settled = Effect.fn("Form.settled")(function* (id: ID) {
      const entry = yield* requireEntry(id)
      return yield* Effect.raceFirst(
        Deferred.await(entry.deferred),
        Deferred.await(shut).pipe(Effect.andThen(new ClosedError({ id }))),
      )
    })

    const reopen = Effect.fn("Form.reopen")((request: SessionContinuity.PendingRequest) =>
      restoring.withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const form = Option.getOrUndefined(decodeInfo(request.request))
            if (!form) return undefined
            if (Option.isSome(yield* Cache.getSuccess(forms, form.id))) return form
            const state: State = settledBy(request.reply) ?? { status: "pending" }
            const deferred = yield* Deferred.make<TerminalState>()
            if (state.status !== "pending") yield* Deferred.succeed(deferred, state)
            yield* Cache.set(forms, form.id, { form, state, deferred, durable: true, open: true })
            if (state.status !== "pending") return form
            // Clients that still show it keep it (same id); its notification is not raised again.
            yield* bus
              .publish(Form.Event.Created, { form })
              .pipe(Effect.onError(() => Cache.invalidate(forms, form.id)))
            return form
          }),
        ),
      ),
    )

    const get = Effect.fn("Form.get")(function* (id: ID) {
      return (yield* requireEntry(id)).form
    })

    const list = Effect.fn("Form.list")(function* (input?: ListInput) {
      const entries = yield* Cache.values(forms)
      return Array.from(entries)
        .filter((entry) => entry.state.status === "pending")
        .filter((entry) => input?.sessionID === undefined || entry.form.sessionID === input.sessionID)
        .map((entry) => entry.form)
    })

    const state = Effect.fn("Form.state")(function* (id: ID) {
      return (yield* requireEntry(id)).state
    })

    // A question asked before a restart whose tool has not run again yet: the answer waits for the rerun.
    const replyStored = (input: ReplyInput) =>
      Effect.gen(function* () {
        const row = yield* continuity.requests.get(input.id)
        const form = row && row.kind !== "permission" ? Option.getOrUndefined(decodeInfo(row.request)) : undefined
        if (!row || !form || (input.sessionID !== undefined && form.sessionID !== input.sessionID))
          return yield* new NotFoundError({ id: input.id })
        if (row.reply !== undefined && row.reply !== null) {
          if (SessionContinuity.same(row.reply, input.answer)) return
          return yield* new AlreadySettledError({ id: input.id })
        }
        const invalid = validateAnswer(form.fields, input.answer)
        if (invalid) return yield* new InvalidAnswerError({ id: input.id, message: invalid })
        yield* continuity.requests.reply(input.id, input.answer)
        yield* bus.publish(Form.Event.Replied, { id: input.id, sessionID: form.sessionID, answer: input.answer })
      })

    const replyLive = (input: ReplyInput, entry: Entry) =>
      Effect.gen(function* () {
        if (input.sessionID !== undefined && entry.form.sessionID !== input.sessionID)
          return yield* new NotFoundError({ id: input.id })
        // A client that resends the answer it already gave gets the same success.
        if (entry.state.status === "answered" && SessionContinuity.same(entry.state.answer, input.answer)) return
        if (entry.state.status !== "pending") return yield* new AlreadySettledError({ id: input.id })
        const invalid = validateAnswer(entry.form.fields, input.answer)
        if (invalid) return yield* new InvalidAnswerError({ id: input.id, message: invalid })
        const next: TerminalState = { status: "answered", answer: input.answer }
        // Stored before it reaches the tool, so a stop in between still delivers it to the rerun.
        if (entry.durable) yield* continuity.requests.reply(input.id, input.answer)
        yield* bus.publish(Form.Event.Replied, {
          id: input.id,
          sessionID: entry.form.sessionID,
          answer: input.answer,
        })
        yield* Cache.set(forms, input.id, { ...entry, state: next })
        yield* Deferred.succeed(entry.deferred, next)
      })

    const reply = Effect.fn("Form.reply")((input: ReplyInput) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const cached = yield* Cache.getSuccess(forms, input.id)
          if (Option.isSome(cached)) return yield* replyLive(input, cached.value)
          return yield* restoring.withPermit(
            Effect.gen(function* () {
              // The rerun may have asked it again while this waited for it.
              const asked = yield* Cache.getSuccess(forms, input.id)
              if (Option.isSome(asked)) return yield* replyLive(input, asked.value)
              return yield* replyStored(input)
            }),
          )
        }),
      ),
    )

    // A question asked before a restart whose tool has not run again yet: the rerun finds it dismissed.
    const cancelStored = (id: ID, options?: CancelOptions) =>
      Effect.gen(function* () {
        const row = yield* continuity.requests.get(id)
        const form = row && row.kind !== "permission" ? Option.getOrUndefined(decodeInfo(row.request)) : undefined
        if (!row || !form || (options?.sessionID !== undefined && form.sessionID !== options.sessionID))
          return yield* new NotFoundError({ id })
        if (row.reply !== undefined && row.reply !== null) {
          if (settledBy(row.reply)?.status === "cancelled") return
          return yield* new AlreadySettledError({ id })
        }
        yield* continuity.requests.reply(id, dismissal(options?.message))
        yield* bus.publish(Form.Event.Cancelled, { id, sessionID: form.sessionID })
      })

    const cancelLive = (id: ID, entry: Entry, options?: CancelOptions) =>
      Effect.gen(function* () {
        if (options?.sessionID !== undefined && entry.form.sessionID !== options.sessionID)
          return yield* new NotFoundError({ id })
        // A client that resends the dismissal it already gave gets the same success.
        if (entry.state.status === "cancelled") return
        if (entry.state.status !== "pending") return yield* new AlreadySettledError({ id })
        const next = cancelled(options?.message)
        // Stored before it reaches the tool, so a stop in between still delivers it to the rerun.
        if (entry.durable) yield* continuity.requests.reply(id, dismissal(options?.message))
        yield* bus.publish(Form.Event.Cancelled, { id, sessionID: entry.form.sessionID })
        yield* Cache.set(forms, id, { ...entry, state: next })
        yield* Deferred.succeed(entry.deferred, next)
      })

    const cancel = Effect.fn("Form.cancel")((id: ID, options?: CancelOptions) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const cached = yield* Cache.getSuccess(forms, id)
          if (Option.isSome(cached)) return yield* cancelLive(id, cached.value, options)
          return yield* restoring.withPermit(
            Effect.gen(function* () {
              // The rerun may have asked it again while this waited for it.
              const asked = yield* Cache.getSuccess(forms, id)
              if (Option.isSome(asked)) return yield* cancelLive(id, asked.value, options)
              return yield* cancelStored(id, options)
            }),
          )
        }),
      ),
    )

    const close = Effect.sync(() => {
      closed = true
    }).pipe(
      Effect.andThen(Cache.values(forms)),
      Effect.flatMap((entries) =>
        Effect.forEach(
          // A stopping process keeps its stored questions for the rerun of their tools in the next one. An open question
          // is left pending for its follower, which shows it again where its chat's location is now.
          Array.from(entries).filter(
            (entry) => entry.state.status === "pending" && !entry.open && !(entry.durable && continuity.stopping()),
          ),
          (entry) => cancel(entry.form.id).pipe(Effect.ignore),
          { discard: true },
        ),
      ),
      Effect.andThen(Deferred.succeed(shut, undefined)),
    )
    yield* Effect.addFinalizer(() => close)
    // Forms live in this Location's cache, so settle them when their Session is deleted.
    yield* bus.subscribe(SessionEvent.Deleted).pipe(
      Stream.runForEach((event) =>
        InteractionSettlement.settle({ sessionID: event.data.sessionID, forms: { list, cancel } }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    return Service.of({ create, ask, askUntil, settled, reopen, get, list, state, reply, cancel, close })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, SessionContinuity.node],
})

export function validateAnswer(form: ReadonlyArray<Form.Field>, answer: Answer) {
  const fields = new Map(form.map((field) => [field.key, field] as const))
  for (const key of Object.keys(answer)) {
    if (!fields.has(key)) return `Unknown form field: ${key}`
  }
  for (const field of form) {
    const value = answer[field.key]
    if (field.type === "external") {
      if (value !== true) return `External form field must be acknowledged: ${field.key}`
      continue
    }
    const active = isActive(field, answer)
    if (value === undefined) {
      if (field.required && active) return `Missing required form field: ${field.key}`
      continue
    }
    if (!active) return `Form field is not active: ${field.key}`
    const invalid = validateField(field, value)
    if (invalid) return invalid
  }
}

type InputField = Exclude<Form.Field, Form.ExternalField>

function isActive(field: InputField, answer: Answer) {
  if (!field.when) return true
  return field.when.every((when) => matches(when, answer[when.key]))
}

// An unanswered referenced field makes the condition false for both ops. Combined with inactive
// fields being unanswerable, this cascades: hiding a field falsifies every condition referencing it.
function matches(when: Form.When, value: Form.Value | undefined) {
  if (value === undefined) return false
  const hit = Array.isArray(value) ? value.some((item) => item === when.value) : value === when.value
  return when.op === "eq" ? hit : !hit
}

// Create-time validation of `when` references: each condition must point at an earlier field,
// carry a value matching that field's type, and use a declared option when the field's options
// are closed. Rejecting these at creation surfaces authoring mistakes to the caller instead of
// silently never matching.
export function validateFields(fields: ReadonlyArray<Form.Field>) {
  if (fields.length === 0) return "Form must have at least one field"
  const earlier = new Map<string, InputField>()
  const keys = new Set<string>()
  for (const field of fields) {
    if (keys.has(field.key)) return `Duplicate form field key: ${field.key}`
    keys.add(field.key)
    if (field.type === "external") continue
    for (const when of field.when ?? []) {
      const target = earlier.get(when.key)
      if (!target) return `Form field condition must reference an earlier field: ${field.key} -> ${when.key}`
      const invalid = validateWhen(when, target)
      if (invalid) return `${invalid}: ${field.key} -> ${when.key}`
    }
    earlier.set(field.key, field)
  }
}

function validateWhen(when: Form.When, target: InputField) {
  if (target.type === "boolean") {
    if (typeof when.value !== "boolean") return "Form field condition value must be a boolean"
    return
  }
  if (target.type === "number" || target.type === "integer") {
    if (typeof when.value !== "number") return "Form field condition value must be a number"
    return
  }
  // string and multiselect targets both compare against string values
  if (typeof when.value !== "string") return "Form field condition value must be a string"
  const closed = target.type === "multiselect" ? !target.custom : target.options !== undefined && !target.custom
  if (closed && !target.options?.some((option) => option.value === when.value)) {
    return "Form field condition value must be one of the field's options"
  }
}

function validateField(field: InputField, value: Form.Value): string | undefined {
  if (field.type === "string") {
    if (typeof value !== "string") return `Expected string for form field: ${field.key}`
    if (field.required && value.length === 0) return `Missing required form field: ${field.key}`
    if (field.minLength !== undefined && value.length < field.minLength) return `Form field is too short: ${field.key}`
    if (field.maxLength !== undefined && value.length > field.maxLength) return `Form field is too long: ${field.key}`
    if (field.pattern !== undefined) {
      try {
        if (!new RegExp(field.pattern).test(value)) return `Form field does not match pattern: ${field.key}`
      } catch {
        return `Form field has invalid pattern: ${field.key}`
      }
    }
    if (field.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
      return `Expected email for form field: ${field.key}`
    if (field.format === "uri" && !URL.canParse(value)) return `Expected URI for form field: ${field.key}`
    if (field.format === "date" && !isDate(value)) return `Expected date for form field: ${field.key}`
    if (field.format === "date-time" && !isDateTime(value)) return `Expected date-time for form field: ${field.key}`
    if (field.options && !field.custom && !field.options.some((option) => option.value === value)) {
      return `Invalid option for form field: ${field.key}`
    }
    return
  }
  if (field.type === "number" || field.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `Expected number for form field: ${field.key}`
    if (field.type === "integer" && !Number.isInteger(value)) return `Expected integer for form field: ${field.key}`
    if (field.minimum !== undefined && value < field.minimum) return `Form field is too small: ${field.key}`
    if (field.maximum !== undefined && value > field.maximum) return `Form field is too large: ${field.key}`
    return
  }
  if (field.type === "boolean") {
    if (typeof value !== "boolean") return `Expected boolean for form field: ${field.key}`
    return
  }
  if (field.type === "multiselect") {
    if (!isStringArray(value)) return `Expected string array for form field: ${field.key}`
    if (field.required && value.length === 0) return `Missing required form field: ${field.key}`
    if (field.minItems !== undefined && value.length < field.minItems)
      return `Too few selections for form field: ${field.key}`
    if (field.maxItems !== undefined && value.length > field.maxItems)
      return `Too many selections for form field: ${field.key}`
    if (!field.custom && value.some((item) => !field.options.some((option) => option.value === item))) {
      return `Invalid option for form field: ${field.key}`
    }
  }
}

function isStringArray(value: Form.Value): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string")
}

function isDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function isDateTime(value: string) {
  return !Number.isNaN(new Date(value).getTime())
}
