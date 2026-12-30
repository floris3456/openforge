export * as PacerQuestions from "./questions.js"

import { Context, Effect, Layer, Schema } from "effect"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import { Pacer } from "@opencode/schema/pacer"
import { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import type { PacerIdentity } from "./identity.js"
import { PacerModels } from "./models.js"
import { PacerReview } from "./review.js"

// The questions of the project's chats that the person has neither answered nor dismissed (the workspace's
// `docs/specs/questions.md`; CPP's CLIENT-GUIDE, 4.16): those a reply asks, labelled `[person: question]`, and those of a
// review. CPP keeps them for every client, so one answered or dismissed anywhere is gone everywhere. Offered only while
// CPP's capabilities say `memory.questions`.

/** How long a chat's turn waits for its open questions. */
export const TIMEOUT = "2 seconds"

/** What a chat's own read says of the turn that starts, so that the question this very turn answers isn't open. */
export interface Turn {
  readonly sessionID: SessionID
  readonly project: string
  readonly headers: Readonly<Record<string, string>>
  readonly sender?: SessionInbox.Sender
  readonly answers: ReadonlyArray<string>
}

export interface Interface {
  readonly offered: () => Effect.Effect<boolean>
  /** The project's open questions, the newest first. */
  readonly list: (chat: PacerIdentity.Chat) => Effect.Effect<Pacer.Questions, PacerReview.Error>
  /** What the person did with some of them, and how many are left. */
  readonly change: (
    chat: PacerIdentity.Chat,
    change: Pacer.QuestionsChange,
  ) => Effect.Effect<Pacer.QuestionsLeft, PacerReview.Error>
  /** The open questions the chat itself asked, in CPP's words for its agent; empty for none. */
  readonly own: (turn: Turn) => Effect.Effect<string, PacerHttp.Error>
  /** Questions are answered: one in place by the person, or some of the chat's own by its agent's word. */
  readonly answered: (
    chat: Pick<Turn, "project" | "headers" | "sessionID">,
    which: { readonly ids: ReadonlyArray<string> } | { readonly numbers: ReadonlyArray<number> },
  ) => Effect.Effect<void, PacerHttp.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerQuestions") {}

const Named = Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String })))
const Left = {
  open: Schema.Finite,
  unread: Schema.Finite,
  newest: Schema.optional(Schema.NullOr(Schema.Finite)),
}
const Wire = Schema.Struct({
  ...Left,
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      chat: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            id: Schema.optional(Schema.NullOr(Schema.String)),
            title: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
      at: Schema.Finite,
      read: Schema.optional(Schema.NullOr(Schema.Finite)),
      line: Schema.String,
      text: Schema.String,
      message: Schema.optional(Schema.NullOr(Schema.String)),
      options: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
      task: Named,
      step: Named,
      round: Schema.optional(Schema.NullOr(Schema.Finite)),
      item: Schema.optional(Schema.NullOr(Schema.Finite)),
    }),
  ),
})
const Own = Schema.Struct({ text: Schema.optional(Schema.NullOr(Schema.String)) })
const Changed = Schema.Struct({ ...Left, unknown: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))) })

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const models = yield* PacerModels.Service

    const offered = () => Effect.map(models.get(), (catalog) => catalog?.pacer?.memory?.questions === true)
    const refuseUnoffered = Effect.flatMap(offered(), (yes) =>
      yes
        ? Effect.void
        : Effect.fail(new PacerReview.Unavailable({ reason: "This CLIProxyPacer keeps no questions yet." })),
    )
    const path = (project: string) => `/pacer/v1/memory/${encodeURIComponent(project)}/questions`
    const headers = (chat: PacerIdentity.Chat) =>
      PacerHeaders.chat({
        sessionID: chat.sessionID,
        parentID: chat.parentID,
        project: chat.headers,
        agent: chat.agent,
      })
    const left = (body: typeof Changed.Type | typeof Wire.Type, skew: number) => ({
      open: Math.max(0, Math.floor(body.open)),
      unread: Math.max(0, Math.floor(body.unread)),
      ...(body.newest == null ? {} : { newest: body.newest - skew }),
    })

    return Service.of({
      offered,

      list: Effect.fn("PacerQuestions.list")(function* (chat) {
        yield* refuseUnoffered
        const answer = yield* http
          .get(path(chat.project), Wire, { headers: headers(chat), failover: true })
          .pipe(Effect.mapError(PacerReview.failure))
        const skew = PacerReview.skewOf(answer.offset)
        return {
          ...left(answer.body, skew),
          items: itemsOf(answer.body, skew),
        }
      }),

      change: Effect.fn("PacerQuestions.change")(function* (chat, change) {
        yield* refuseUnoffered
        const answer = yield* http
          .post(path(chat.project), change, Changed, { headers: headers(chat) })
          .pipe(Effect.mapError(PacerReview.failure))
        return {
          ...left(answer.body, PacerReview.skewOf(answer.offset)),
          unknown: answer.body.unknown ?? [],
        }
      }),

      own: Effect.fn("PacerQuestions.own")(function* (turn) {
        const answer = yield* http.get(`${path(turn.project)}?chat=${encodeURIComponent(turn.sessionID)}`, Own, {
          headers: {
            ...PacerHeaders.chat({ sessionID: turn.sessionID, project: turn.headers }),
            ...PacerHeaders.turn(turn),
          },
          failover: true,
          timeout: TIMEOUT,
        })
        return answer.body.text?.trim() ?? ""
      }),

      answered: Effect.fn("PacerQuestions.answered")(function* (chat, which) {
        const body = { ...("numbers" in which ? { chat: chat.sessionID } : {}), ...which, what: "answered" }
        yield* http.post(path(chat.project), body, Schema.Unknown, {
          headers: PacerHeaders.chat({ sessionID: chat.sessionID, project: chat.headers }),
        })
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node, PacerModels.node] })

/** CPP's questions with openforge's names, their times by this clock. */
function itemsOf(body: typeof Wire.Type, skew: number): Pacer.Question[] {
  return body.items.map((item) => ({
    id: item.id,
    ...(item.chat?.id?.startsWith("ses") ? { sessionID: SessionID.make(item.chat.id) } : {}),
    ...(item.chat?.title ? { title: item.chat.title } : {}),
    at: item.at - skew,
    ...(item.read == null ? {} : { read: item.read - skew }),
    line: item.line,
    text: item.text,
    ...(item.message ? { messageID: item.message } : {}),
    ...(item.options ? { options: item.options } : {}),
    ...(item.task
      ? {
          review: {
            task: item.task.id,
            title: item.task.title,
            ...(item.step ? { step: item.step } : {}),
            ...(item.round == null ? {} : { round: item.round }),
            ...(item.item == null ? {} : { item: item.item }),
          },
        }
      : {}),
  }))
}
