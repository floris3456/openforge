export * as PacerSummaryStream from "./summary-stream.js"

import type { HttpHandler } from "@opencode/ai/effect"
import { Framing, RequestExecutor } from "@opencode/ai/openforge"
import { Effect, Option, Schema, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"

// A summary CLIProxyPacer writes, as events while it is written (its CLIENT-GUIDE 4.2, "A summary as it is written";
// workspace task 31kft7w2g45t). Read inside the summary's own HTTP request, which then gets the JSON answer the stream
// ends with, status and all, as from a server that doesn't stream: everything after it is one path.

/** Asks for the events. A server that doesn't know the word ignores it and answers as before; the body is the same. */
const ASK = ["X-Pacer-Compact", "stream"] as const

/** Without a byte this long the connection is lost: CLIProxyPacer sends a comment at least every 15 s. */
export const SILENCE = "60 seconds"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** A model writes the summary now; from the second try on, after one that failed: the text so far is void. */
const Started = Schema.Struct({
  type: Schema.Literal("compaction.started"),
  attempt: Schema.optional(Schema.Number),
  model: Schema.String,
  cold: Schema.optional(Schema.Boolean),
  writer: Schema.optional(Schema.String),
  after: Schema.optional(Schema.Struct({ model: Schema.String, reason: Schema.optional(Schema.String) })),
})
export type Started = typeof Started.Type

const Delta = Schema.Struct({ type: Schema.Literal("compaction.delta"), text: Schema.String })
export type Delta = typeof Delta.Type

const Completed = Schema.Struct({
  type: Schema.Literal("compaction.completed"),
  response: Schema.Unknown,
  compaction: Schema.Struct({
    model: Schema.optional(Schema.String),
    cold: Schema.optional(Schema.Boolean),
    writer: Schema.optional(Schema.String),
    user_messages: Schema.optional(Count),
    tokens: Schema.optional(
      Schema.Struct({ summary: Count, added: Count, estimated: Schema.optional(Schema.Array(Schema.String)) }),
    ),
  }),
})
export type Completed = typeof Completed.Type

const Failed = Schema.Struct({
  type: Schema.Literal("compaction.failed"),
  status: Schema.Number,
  error: Schema.Unknown,
})

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([Started, Delta, Completed, Failed])))

/** The stream ended, broke or fell silent before its summary was whole. */
export class Cut extends Error {
  constructor(options?: ErrorOptions) {
    super("CLIProxyPacer's summary broke off", options)
  }
}

const MEANINGS: Record<string, string> = {
  401: "not signed in",
  403: "not allowed",
  404: "not found",
  408: "timed out",
  413: "too large",
  429: "too many requests",
  500: "server error",
  502: "bad gateway",
  503: "unavailable",
  504: "timed out",
  529: "overloaded",
}

/** An HTTP error's code, a common one with its meaning: `529 (overloaded)`. */
export const status = (code: number | string) => (MEANINGS[code] ? `${code} (${MEANINGS[code]})` : `${code}`)

/** Why a try failed (`after.reason`), in words; a provider's own error code as it is. */
export function reason(word: string | undefined) {
  if (word === undefined || word === "") return "it failed"
  if (/^\d+$/.test(word)) return `error ${status(word)}`
  return (
    {
      silent: "no answer in time",
      cut: "cut off for time",
      no_summary: "no usable summary",
      no_answer: "the connection broke",
    }[word] ?? word
  )
}

/** Sends the request asking for the events, tells `on` of each, and answers with the JSON they end with. */
export const send =
  (handler: HttpHandler, on: (event: Started | Delta | Completed) => Effect.Effect<unknown>): HttpHandler =>
  (request) =>
    Effect.gen(function* () {
      const response = yield* handler(HttpClientRequest.setHeader(request, ...ASK))
      if (!response.headers["content-type"]?.toLowerCase().startsWith("text/event-stream")) return response
      const end = yield* RequestExecutor.responseStream(response).pipe(
        // Ends it, so without its last event: cut.
        Stream.timeout(SILENCE),
        Framing.sse.frame,
        // A name it doesn't know, or one of another shape, is passed over.
        Stream.flatMap((data) => Stream.fromIterable(Option.toArray(decode(data)))),
        Stream.tap((event) => (event.type === "compaction.failed" ? Effect.void : on(event))),
        Stream.filter((event) => event.type === "compaction.completed" || event.type === "compaction.failed"),
        Stream.runHead,
        Effect.mapError((cause) => new Cut({ cause })),
      )
      if (Option.isNone(end)) return yield* Effect.fail(new Cut())
      const answer =
        end.value.type === "compaction.completed"
          ? Response.json(end.value.response)
          : Response.json(
              { error: end.value.error },
              { status: end.value.status >= 400 && end.value.status <= 599 ? Math.floor(end.value.status) : 502 },
            )
      return HttpClientResponse.fromWeb(request, answer)
    })
