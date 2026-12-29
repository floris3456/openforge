export * as PacerEntries from "./entries.js"

import { Context, Effect, Layer, Schema } from "effect"
import type { Pacer } from "@opencode/schema/pacer"
import { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import type { PacerIdentity } from "./identity.js"
import { PacerInspect } from "./inspect.js"
import { PacerModels } from "./models.js"
import { PacerReview } from "./review.js"

// A project's decisions and memories for the Replies screen (the workspace's `docs/specs/questions.md`), read through
// CPP's inspection, which serves a project its own as well.

const PAGE = 50
const FOUND = 20

export interface Interface {
  readonly list: (
    chat: PacerIdentity.Chat,
    query: Pacer.EntriesQuery,
  ) => Effect.Effect<Pacer.Entries, PacerReview.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerEntries") {}

const text = Schema.optional(Schema.NullOr(Schema.String))
const By = Schema.optional(Schema.NullOr(Schema.Struct({ person: text, role: text, chat: text })))
const One = Schema.Struct({
  id: Schema.String,
  kind: text,
  headline: text,
  text: Schema.String,
  basis: text,
  by: By,
  at: Schema.Finite,
})
const WireEntries = Schema.Struct({ entries: Schema.Array(One), next: text })
const WireRules = Schema.Struct({
  rules: Schema.Array(
    Schema.Struct({ id: Schema.String, title: text, text: Schema.String, author: text, by: By, at: Schema.Finite }),
  ),
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const models = yield* PacerModels.Service

    const list = Effect.fn("PacerEntries.list")(function* (chat: PacerIdentity.Chat, query: Pacer.EntriesQuery) {
      if ((yield* models.get())?.pacer?.memory?.inspect !== true)
        return yield* new PacerReview.Unavailable({ reason: PacerInspect.NO_INSPECTION })
      const read = <Body>(
        what: string,
        body: Schema.Codec<Body, unknown>,
        fields: Record<string, string | undefined>,
      ) => {
        const given = Object.entries(fields).flatMap(([name, value]) =>
          value === undefined ? [] : [[name, value] as [string, string]],
        )
        return http
          .get(
            `/pacer/v1/inspect/projects/${encodeURIComponent(chat.project)}/${what}?${new URLSearchParams(given)}`,
            body,
            {
              headers: PacerHeaders.chat({
                sessionID: chat.sessionID,
                parentID: chat.parentID,
                project: chat.headers,
                agent: chat.agent,
              }),
              failover: true,
            },
          )
          .pipe(Effect.mapError(PacerReview.failure))
      }
      const page = (cursor: string | undefined) =>
        query.search
          ? read("recall", WireEntries, { q: query.search, limit: String(FOUND), cursor })
          : read("entries", WireEntries, {
              kind: query.part === "decisions" ? "decision" : undefined,
              limit: String(PAGE),
              cursor,
            })
      const wanted = (item: Pacer.Entry) =>
        query.search !== undefined || query.part !== "memories" || item.kind === "memory"

      const [first, rules] = yield* Effect.all(
        [
          page(query.cursor),
          query.part === "decisions" && !query.cursor && !query.search
            ? read("rules", WireRules, {})
            : Effect.undefined,
        ],
        { concurrency: 2 },
      )
      let answer = first
      let items = entriesOf(answer).filter(wanted)
      // CPP lists every kind at once: a page of decisions alone holds no memory.
      while (items.length === 0 && answer.body.next && !query.search) {
        answer = yield* page(answer.body.next)
        items = entriesOf(answer).filter(wanted)
      }
      const ruled = (rules?.body.rules ?? []).map((rule) => ({
        id: rule.id,
        kind: "rule" as const,
        ...(rule.title ? { headline: rule.title } : {}),
        text: rule.text,
        ...writtenBy(rule.by, rule.author),
        at: rule.at - PacerReview.skewOf(rules!.offset),
      }))
      return {
        items: ruled.length === 0 ? items : [...items, ...ruled].toSorted((a, b) => b.at - a.at),
        ...(answer.body.next ? { next: answer.body.next } : {}),
      }
    })

    return Service.of({ list })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node, PacerModels.node] })

const writtenBy = (by: typeof By.Type, author?: string | null) => {
  const name = author || by?.person
  return {
    ...(name ? { by: by?.role && !author ? `${name} (${by.role})` : name } : {}),
    ...(by?.chat?.startsWith("ses_") ? { sessionID: SessionID.make(by.chat) } : {}),
  }
}

const entriesOf = (answer: {
  readonly body: typeof WireEntries.Type
  readonly offset: Parameters<typeof PacerReview.skewOf>[0]
}): Pacer.Entry[] =>
  answer.body.entries.map((entry) => ({
    id: entry.id,
    kind: entry.kind === "decision" ? "decision" : "memory",
    ...(entry.headline ? { headline: entry.headline } : {}),
    text: entry.text,
    ...(entry.basis ? { basis: entry.basis } : {}),
    ...writtenBy(entry.by),
    at: entry.at - PacerReview.skewOf(answer.offset),
  }))
