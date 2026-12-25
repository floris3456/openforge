export * as SessionOpenQuestions from "./open-questions.js"

import { Context, Deferred, Effect, Layer, Option, Stream } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { SessionContinuity } from "../continuity.js"
import { Form } from "../form.js"
import { Instance } from "../instance/service.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionSender } from "./sender.js"
import { SessionStore } from "./store.js"
import { SessionSynthetic } from "./synthetic.js"

// openforge: questions don't block (the workspace's spec docs/specs/questions-dont-block.md). While a chat's question
// waits and a subagent or background shell command of the chat ends, the question's call returns without an answer
// and the question stays open: shown to the person, stored, and followed here, so that its answer or dismissal reaches
// the chat as a message. A new question of the chat withdraws its open one. A restart or a configuration reload
// doesn't end it: it is shown again from where it is stored.

export interface Interface {
  /**
   * Resolves with what of the chat's background work ended: once a report of one of its subagents or background
   * commands reaches its inbox, or at once when one already waits there.
   */
  readonly arrived: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<string>>
  /** Follows a question its call left open: its answer or dismissal reaches its chat as a message. */
  readonly follow: (forms: Form.Interface, open: Form.Open<unknown>) => Effect.Effect<void>
  /** Withdraws the chat's open questions: they leave the screen, and the chat is told. */
  readonly withdraw: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** The chats with a question an earlier process left open. */
  readonly asked: Effect.Effect<ReadonlyArray<SessionSchema.ID>>
  /** Shows the open questions an earlier process left again and follows them; delivers those answered meanwhile. */
  readonly restore: (of: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionOpenQuestions") {}

interface Followed {
  readonly forms: Form.Interface
  readonly form: Form.Info
  /** The message its answer or dismissal becomes; stored with it, so a restart delivers it once. */
  readonly messageID: SessionMessage.ID
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const inbox = yield* SessionInbox.Service
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    // Not Session.Service: this module is imported, through the question tool, while session.ts loads.
    const synthetic = SessionSynthetic.make(store, inbox, execution.wake)
    const instances = yield* Instance.Service
    const continuity = yield* SessionContinuity.Service
    const scope = yield* Effect.scope
    const followed = new Map<Form.ID, Followed>()

    const arrived: Interface["arrived"] = (sessionID) =>
      Effect.gen(function* () {
        const found = yield* Deferred.make<ReadonlyArray<string>>()
        // Listening before the inbox is read, so a report admitted in between is seen by one or the other.
        yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
          Stream.map((event) => (event.data.sessionID === sessionID ? finished(event.data.item) : undefined)),
          Stream.filter((what): what is string => what !== undefined),
          Stream.runHead,
          Effect.flatMap((first) => (Option.isSome(first) ? Deferred.succeed(found, [first.value]) : Effect.void)),
          Effect.forkScoped({ startImmediately: true }),
        )
        const waiting = (yield* inbox.list(sessionID)).flatMap((item) => finished(item) ?? [])
        if (waiting.length > 0) return waiting
        return yield* Deferred.await(found)
      }).pipe(Effect.scoped)

    const deliver = Effect.fnUntraced(function* (id: Form.ID, state: Form.TerminalState) {
      const question = followed.get(id)
      // Withdrawn: the withdrawal told the chat.
      if (!question) return
      followed.delete(id)
      yield* synthetic({
        id: question.messageID,
        sessionID: SessionSchema.ID.make(question.form.sessionID),
        ...(state.status === "answered"
          ? answeredMessage(question.form, state.answer)
          : dismissedMessage(question.form, state.message)),
      }).pipe(
        // A chat deleted meanwhile has no one left to tell.
        Effect.catchTag("Session.NotFoundError", () => Effect.void),
        Effect.catchTag("Session.SyntheticConflictError", (error) =>
          Effect.logWarning("cannot deliver the answer to an open question", { id, error }),
        ),
      )
      yield* continuity.requests.remove(id)
    })

    const watch = (forms: Form.Interface, form: Form.Info, messageID: SessionMessage.ID) =>
      Effect.sync(() => followed.set(form.id, { forms, form, messageID })).pipe(
        Effect.andThen(
          forms.settled(form.id).pipe(
            Effect.flatMap((state) => deliver(form.id, state)),
            Effect.catchTag("Form.NotFoundError", () => Effect.sync(() => followed.delete(form.id))),
            Effect.catchTag("Form.ClosedError", () => reshow(form.id)),
            Effect.forkIn(scope, { startImmediately: true }),
          ),
        ),
        Effect.asVoid,
      )

    /**
     * Shows a stored open question again where its chat's location is now, and follows it: after a restart, or once
     * the location it was shown in closed. `gone` when its chat is; `unreadable` when the row holds no form.
     */
    const show = (request: SessionContinuity.PendingRequest) =>
      Effect.gen(function* () {
        const session = yield* store.get(request.sessionID)
        if (!session) return "gone" as const
        return yield* Effect.gen(function* () {
          const forms = yield* Form.Service
          const form = yield* forms.reopen(request)
          if (!form) return "unreadable" as const
          yield* watch(forms, form, SessionMessage.ID.make(request.messageID))
          return "shown" as const
        }).pipe(instances.provide(session))
      })

    // The location it was shown in closed (a configuration reload builds every location anew): shown again in the new
    // one. When it can't be, it leaves the screen and the chat is told it was withdrawn, never that the person
    // dismissed it; a chat that is gone is told nothing.
    const reshow = (id: Form.ID): Effect.Effect<void> =>
      Effect.gen(function* () {
        const question = followed.get(id)
        // Withdrawn meanwhile; or the process stops, and the next one shows it again.
        if (!question || continuity.stopping()) return
        const request = yield* continuity.requests.get(id)
        const shown = request
          ? yield* show(request).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("cannot show an open question again after a reload", { id, cause }).pipe(
                  Effect.as("failed" as const),
                ),
              ),
            )
          : "unreadable"
        if (shown === "shown") return
        followed.delete(id)
        // The closed location's form is still on clients' screens: its cancellation takes it off.
        yield* question.forms.cancel(id).pipe(Effect.ignore)
        yield* continuity.requests.remove(id)
        if (shown === "gone") return
        yield* synthetic({
          sessionID: SessionSchema.ID.make(question.form.sessionID),
          ...withdrawnMessage(question.form, "reload"),
        }).pipe(Effect.ignore)
      })

    const follow: Interface["follow"] = (forms, open) =>
      Effect.gen(function* () {
        const messageID = SessionMessage.ID.create()
        if (open.durable) yield* continuity.requests.open(open.form.id, messageID)
        yield* watch(forms, open.form, messageID)
      })

    const withdraw: Interface["withdraw"] = (sessionID) =>
      Effect.forEach(
        Array.from(followed.values()).filter((question) => question.form.sessionID === sessionID),
        (question) =>
          Effect.gen(function* () {
            followed.delete(question.form.id)
            yield* question.forms.cancel(question.form.id).pipe(Effect.ignore)
            yield* continuity.requests.remove(question.form.id)
            // A fresh id: no other item has it.
            yield* synthetic({ sessionID, ...withdrawnMessage(question.form, "new") }).pipe(Effect.ignore)
          }),
        { discard: true },
      ).pipe(Effect.uninterruptible)

    const asked: Interface["asked"] = Effect.map(continuity.requests.opened, (requests) => [
      ...new Set(requests.map((request) => request.sessionID)),
    ])

    const restore: Interface["restore"] = Effect.fn("SessionOpenQuestions.restore")(function* (of) {
      yield* Effect.forEach(
        yield* Effect.filter(yield* continuity.requests.opened, (request) => of(request.sessionID)),
        (request) =>
          show(request).pipe(
            Effect.flatMap((shown) => (shown === "shown" ? Effect.void : continuity.requests.remove(request.id))),
            Effect.catchCause((cause) =>
              Effect.logWarning("cannot show an open question again after the restart", { id: request.id, cause }),
            ),
          ),
        { discard: true },
      )
    })

    return Service.of({ arrived, follow, withdraw, asked, restore })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Bus.node, SessionInbox.node, SessionStore.node, SessionExecution.node, Instance.node, SessionContinuity.node],
})

/** What the call reads when it returns without an answer: at once, or as something `arrived`. */
export function waiting(arrived: ReadonlyArray<string>) {
  if (arrived.length === 0)
    return "Your question is on the person's screen, and the answer will reach you as a message. Go on now with everything that doesn't depend on it; what it asks about is theirs to decide, so act on that once the answer is here."
  return `No answer yet: ${list(arrived)} arrived while your question waited. Your question stays on the person's screen and the answer will reach you as a message. Go on with what doesn't depend on it; don't act on what it asks until the answer arrives.`
}

/** The chat's background work a pending inbox item reports the end of, in words; undefined for anything else. */
function finished(item: SessionInbox.Item | SessionInbox.Info) {
  if (item.type !== "synthetic") return undefined
  const metadata = item.payload.metadata
  const description = item.payload.description ?? ""
  const what = short(description)
  // openforge: a headed report's line ends with its header (`SubagentReply.description`); the subagent is its title.
  const header = ` · ${String(metadata?.reply)}`
  // openforge: an idle subagent's silent note waits for the chat's next request; it ends no wait.
  if (metadata?.source === "subagent" && metadata.silent === true) return undefined
  if (metadata?.source === "subagent")
    return `the report of subagent "${short(description.endsWith(header) ? description.slice(0, -header.length) : description)}"`
  // A command the chat backgrounded has a job; a `!` command the person ran has none.
  if (metadata?.source === "shell" && metadata.jobID !== undefined) return `the result of background command "${what}"`
  return undefined
}

function answeredMessage(form: Form.Info, answer: Form.Answer) {
  const asked = questions(form)
  const answers = asked.map((question) => `"${question.text}": ${value(answer[question.key])}`)
  return {
    text:
      asked.length === 1
        ? `The person answered your question ${answers[0]}`
        : `The person answered your questions: ${answers.join("; ")}`,
    description:
      asked.length === 1
        ? `Answer to "${short(asked[0]!.text)}": ${value(answer[asked[0]!.key])}`
        : `Answers to ${asked.length} questions`,
    metadata: { source: "question", state: "answered", formID: form.id, ...SessionSender.mark("unknown") },
  }
}

/** With `message`, a client that has nobody to answer dismissed it, and says so to the model. */
function dismissedMessage(form: Form.Info, message: string | undefined) {
  const asked = questions(form)
  const named = `${asked.length === 1 ? "question" : "questions"} ${quoted(asked)}`
  return {
    text: message === undefined ? `The person dismissed your ${named}.` : `Your ${named} got no answer: ${message}`,
    description:
      asked.length === 1 ? `Question "${short(asked[0]!.text)}" dismissed` : `${asked.length} questions dismissed`,
    metadata: { source: "question", state: "dismissed", formID: form.id, ...SessionSender.mark("unknown") },
  }
}

/** Why an open question was withdrawn: the chat asked a new one, or a configuration reload couldn't show it again. */
function withdrawnMessage(form: Form.Info, why: "new" | "reload") {
  const asked = questions(form)
  const reason =
    why === "new"
      ? "you asked a new question while it was open, and one question is open at a time."
      : "the configuration was reloaded. Ask again if you still need the answer."
  return {
    text: `Your ${asked.length === 1 ? "question" : "questions"} ${quoted(asked)} ${asked.length === 1 ? "was" : "were"} withdrawn: ${reason}`,
    description:
      asked.length === 1 ? `Question "${short(asked[0]!.text)}" withdrawn` : `${asked.length} questions withdrawn`,
    metadata: { source: "question", state: "withdrawn", formID: form.id },
  }
}

/** The form's questions, as the question tool asked them. */
function questions(form: Form.Info) {
  return form.fields.map((field) => ({ key: field.key, text: field.description ?? field.title ?? field.key }))
}

function quoted(asked: ReadonlyArray<{ readonly text: string }>) {
  return list(asked.map((question) => `"${question.text}"`))
}

function value(answer: Form.Answer[string] | undefined) {
  if (answer === undefined || answer === "" || (Array.isArray(answer) && answer.length === 0)) return "Unanswered"
  return Array.isArray(answer) ? answer.join(", ") : String(answer)
}

function list(items: ReadonlyArray<string>) {
  if (items.length <= 1) return items.join("")
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

function short(text: string) {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}
