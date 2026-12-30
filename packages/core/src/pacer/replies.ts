export * as PacerReplies from "./replies.js"

import { Context, Effect, Layer, Schema } from "effect"
import type { Pacer } from "@opencode/schema/pacer"
import { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ReplyHeader } from "@opencode/util/reply-header"
import { AnsweredLine } from "../session/runner/answered-line.js"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import type { PacerIdentity } from "./identity.js"
import { PacerModels } from "./models.js"
import { PacerReview } from "./review.js"

// The replies of a project's main chats for the Replies screen (the workspace's `docs/specs/questions.md`; CPP's
// CLIENT-GUIDE, 4.17), from CPP's log: also those no client has loaded, and the questions that are answered or dismissed.
// Offered only while CPP's capabilities say `memory.project_replies`.

const PAGE = 50

export interface Interface {
  readonly list: (
    chat: PacerIdentity.Chat,
    query: Pacer.RepliesQuery,
  ) => Effect.Effect<Pacer.Replies, PacerReview.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerReplies") {}

const text = Schema.optional(Schema.NullOr(Schema.String))
const Wire = Schema.Struct({
  replies: Schema.Array(
    Schema.Struct({
      id: Schema.Union([Schema.Finite, Schema.String]),
      at: Schema.Finite,
      chat: text,
      chat_title: text,
      text: Schema.String,
      message: text,
      question: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, state: Schema.String }))),
    }),
  ),
  total: Schema.Finite,
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const models = yield* PacerModels.Service

    const list = Effect.fn("PacerReplies.list")(function* (chat: PacerIdentity.Chat, query: Pacer.RepliesQuery) {
      if ((yield* models.get())?.pacer?.memory?.projectReplies !== true)
        return yield* new PacerReview.Unavailable({ reason: "This CLIProxyPacer gives no project's replies yet." })
      const asked = new URLSearchParams({
        ...(query.search ? { q: query.search } : {}),
        ...(query.label ? { tag: query.label, for: "person" } : {}),
        limit: String(PAGE),
        ...(query.cursor ? { offset: query.cursor } : {}),
      })
      const answer = yield* http
        .get(`/pacer/v1/memory/${encodeURIComponent(chat.project)}/replies?${asked}`, Wire, {
          headers: PacerHeaders.chat({
            sessionID: chat.sessionID,
            parentID: chat.parentID,
            project: chat.headers,
            agent: chat.agent,
          }),
          failover: true,
        })
        .pipe(Effect.mapError(PacerReview.failure))
      const skew = PacerReview.skewOf(answer.offset)
      const until = Number(query.cursor ?? 0) + answer.body.replies.length
      return {
        items: answer.body.replies.map((reply): Pacer.Reply => {
          const said = ReplyHeader.person(AnsweredLine.strip(reply.text).text.trim())
          const state = reply.question?.state
          return {
            id: String(reply.id),
            ...(reply.chat?.startsWith("ses_") ? { sessionID: SessionID.make(reply.chat) } : {}),
            ...(reply.chat_title ? { title: reply.chat_title } : {}),
            ...(said.kind ? { label: said.kind } : {}),
            text: said.text.trim(),
            ...(reply.message ? { messageID: reply.message } : {}),
            ...(reply.question
              ? {
                  question: {
                    id: reply.question.id,
                    state: state === "answered" || state === "dismissed" ? state : "open",
                  },
                }
              : {}),
            at: reply.at - skew,
          }
        }),
        ...(answer.body.replies.length > 0 && until < answer.body.total ? { next: String(until) } : {}),
      }
    })

    return Service.of({ list })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node, PacerModels.node] })
