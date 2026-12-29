export * as PacerHttp from "./http.js"

import { Clock, Context, Duration, Effect, Layer, Option, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { PacerEndpoint } from "./endpoint.js"
import { PacerHeaders } from "./headers.js"
import { PacerInstall } from "./install.js"
import { PacerLeads } from "./leads.js"
import { PacerWhere } from "./where.js"

/** No CPP is set up: no base URL or no key. */
export class NotSetUp extends Schema.TaggedError<NotSetUp>()("PacerHttp.NotSetUp", {}) {
  override get message() {
    return "CLIProxyPacer is not set up"
  }
}

/** CPP did not answer: the network failed, the call timed out, or it answered 5xx. */
export class Unreachable extends Schema.TaggedError<Unreachable>()("PacerHttp.Unreachable", {
  status: Schema.optional(Schema.Number),
  /** Milliseconds the answer's `Retry-After` asks to wait. */
  retryAfter: Schema.optional(Schema.Number),
  reason: Schema.String,
  /** No answer came within the call's timeout: CPP may be away, or slow. */
  timedOut: Schema.optional(Schema.Boolean),
  /** CPP's own "CPP is down" (`cpp_down`): this instance cannot serve now (it stops, or reaches no active). */
  cppDown: Schema.optional(Schema.Boolean),
}) {
  override get message() {
    return `CLIProxyPacer is unreachable: ${this.reason}`
  }
}

/**
 * The project a memory answer of `project_memory_off` or `project_forbidden` names, and whether the chat was moved into
 * it on CPP's Projects page (workspace spec `docs/specs/cpp-projects.md`, "Memory follows the project"); both absent
 * from a server before moves.
 */
export const Project = Schema.Struct({ id: Schema.String, name: Schema.String })
export type Project = typeof Project.Type

/** CPP refused the key (401 or 403). */
export class Refused extends Schema.TaggedError<Refused>()("PacerHttp.Refused", {
  status: Schema.Number,
  /** The answer's `error.type`, such as memory's `project_forbidden`. */
  type: Schema.optional(Schema.String),
  project: Schema.optional(Project),
  moved: Schema.optional(Schema.Boolean),
  reason: Schema.String,
}) {
  override get message() {
    return `CLIProxyPacer refused the key (${this.status}): ${this.reason}`
  }
}

/**
 * The proxy has no pacer: a 404 that is not CPP's own (a proxy without CPP's client API), or one whose `type` says
 * what is off (memory's `project_memory_off`). Capabilities that say
 * `pacer: null` make the catalog's `pacer` null (`PacerModels`) rather than this error. CPP's 503 `unavailable` (its
 * pacer store not open yet) is {@link Unreachable}: it passes.
 */
export class NoPacer extends Schema.TaggedError<NoPacer>()("PacerHttp.NoPacer", {
  status: Schema.optional(Schema.Number),
  /** The answer's `error.type`, such as memory's `project_memory_off`. */
  type: Schema.optional(Schema.String),
  project: Schema.optional(Project),
  moved: Schema.optional(Schema.Boolean),
  reason: Schema.String,
}) {
  override get message() {
    return `This proxy has no pacer: ${this.reason}`
  }
}

/** CPP's own 404 (`not_found`): the pacer runs, but holds nothing under that path, such as an unknown chat. */
export class NotFound extends Schema.TaggedError<NotFound>()("PacerHttp.NotFound", {
  reason: Schema.String,
}) {
  override get message() {
    return `CLIProxyPacer has no such item: ${this.reason}`
  }
}

/** Any other answer: a redirect (never followed), another 4xx, or a body that does not decode. */
export class Unexpected extends Schema.TaggedError<Unexpected>()("PacerHttp.Unexpected", {
  status: Schema.optional(Schema.Number),
  reason: Schema.String,
}) {
  override get message() {
    return `Unexpected answer from CLIProxyPacer: ${this.reason}`
  }
}

export type Error = NotSetUp | Unreachable | Refused | NoPacer | NotFound | Unexpected

/**
 * CPP did not answer at all (refused, reset, no answer in time), its gateway said it is down, or it said "CPP is down"
 * itself: the address is away, and another of CPP's addresses may answer (`PacerEndpoint.failover`).
 */
export function down(error: Error) {
  return (
    error._tag === "PacerHttp.Unreachable" &&
    (error.status === undefined || error.status === 502 || error.status === 504 || error.cppDown === true)
  )
}

/**
 * Bounds of the server's clock minus the local one, in milliseconds, from an answer's `Date` header: the server read
 * its clock as `Date` (whole seconds, so between `Date` and a second later) at a moment between the request's sending
 * and its answer's arrival, so the difference lies in [Date − arrival, Date + 1000 − sending].
 */
export interface Offset {
  readonly low: number
  readonly high: number
}

export interface Answer<A> {
  readonly body: A
  /** Undefined when the answer has no valid `Date`. */
  readonly offset: Offset | undefined
}

/** An answer passed on as it came: its status, headers and body, whatever the status. */
export interface Relayed {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export interface StreamAnswer {
  readonly offset: Offset | undefined
  readonly headers: Readonly<Record<string, string>>
  /** The raw body. Ending or interrupting it closes the request. */
  readonly body: Stream.Stream<Uint8Array, Unreachable>
}

export interface Options {
  /** The endpoint to call; defaults to the current one. */
  readonly endpoint?: PacerEndpoint.Endpoint
  /** How long the call may take; for a stream, until its headers arrive. Default 10 seconds. */
  readonly timeout?: Duration.Input
  readonly headers?: Readonly<Record<string, string>>
  /** What the call shows in the key's place: a ticket CPP gave out for it. */
  readonly ticket?: string
  /**
   * For a call safe to send twice, such as a read: when the address does not answer ({@link down}), the endpoint moves
   * to another of CPP's addresses that does (`PacerEndpoint.failover`), as a model request's retry does, and the call
   * is made there at once.
   */
  readonly failover?: boolean
}

export interface Interface {
  readonly get: <A, I>(path: string, schema: Schema.Codec<A, I>, options?: Options) => Effect.Effect<Answer<A>, Error>
  readonly patch: <A, I>(
    path: string,
    body: unknown,
    schema: Schema.Codec<A, I>,
    options?: Options,
  ) => Effect.Effect<Answer<A>, Error>
  readonly post: <A, I>(
    path: string,
    body: unknown,
    schema: Schema.Codec<A, I>,
    options?: Options,
  ) => Effect.Effect<Answer<A>, Error>
  /** A POST whose answer has no body to read, such as a 204: any 2xx is success. */
  readonly notify: (path: string, body: unknown, options?: Options) => Effect.Effect<void, Error>
  /** A PUT whose body is bytes, such as a file's: any 2xx is success. */
  readonly put: (path: string, bytes: Uint8Array, contentType: string, options?: Options) => Effect.Effect<void, Error>
  /** A HEAD's status, whatever it is: a client asks whether CPP holds something before it sends it. */
  readonly head: (path: string, options?: Options) => Effect.Effect<number, Error>
  /** A GET whose body is read as it arrives, such as the change stream. */
  readonly stream: (path: string, options?: Options) => Effect.Effect<StreamAnswer, Error>
  /**
   * A GET whose answer goes back as it came, whatever its status, for a caller that passes CPP's own answer on
   * (`PacerInspect`). A redirect is {@link Unexpected}; no answer, or a gateway's 502 or 504, is {@link Unreachable},
   * so that `failover` moves on. With `write`, that POST, PATCH, PUT or DELETE and its JSON body instead.
   */
  readonly relay: (path: string, options?: Options, write?: Write) => Effect.Effect<Relayed, Error>
}

/** A write {@link Interface.relay} sends instead of its GET: never with `failover`, as it is not safe to send twice. */
export interface Write {
  readonly method: "POST" | "PATCH" | "PUT" | "DELETE"
  readonly body: unknown
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerHttp") {}

/** A call's timeout unless it says its own: no answer by then is `Unreachable`. */
export const TIMEOUT_MS = 10_000
const defaultTimeout = TIMEOUT_MS

const ApiError = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      type: Schema.optional(Schema.String),
      code: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
      // Read on their own, so that a project of another shape loses only itself, not the answer's type.
      project: Schema.optional(Schema.Unknown),
      moved: Schema.optional(Schema.Unknown),
    }),
  }),
)
const decodeApiError = Schema.decodeUnknownOption(ApiError)
const decodeProject = Schema.decodeUnknownOption(Project)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const endpoints = yield* PacerEndpoint.Service
    const where = yield* Effect.serviceOption(PacerWhere.Service)
    const install = yield* Effect.serviceOption(PacerInstall.Service)
    const leads = yield* Effect.serviceOption(PacerLeads.Service)
    /**
     * The request's headers, with where its chat works when they name one and whether it leads (`PacerLeads`), and this
     * home's install.
     */
    const headers = Effect.fnUntraced(function* (given: Readonly<Record<string, string>> | undefined) {
      const named = Option.isSome(install) && given?.[PacerHeaders.INSTALL] === undefined
      const installed = named ? { ...given, ...PacerHeaders.install(install.value.id) } : given
      const uuid = installed?.["X-Pacer-Session"]
      const own =
        uuid !== undefined && Option.isSome(leads)
          ? { ...installed, ...PacerHeaders.leads(leads.value.chat(uuid)) }
          : installed
      if (!own || uuid === undefined || Option.isNone(where) || own[PacerHeaders.WHERE] !== undefined) return own
      return { ...own, ...PacerHeaders.where(yield* where.value.chat(uuid)) }
    })

    const send = Effect.fn("PacerHttp.send")(function* (
      request: (url: string) => HttpClientRequest.HttpClientRequest,
      path: string,
      options: Options | undefined,
      init: RequestInit,
    ) {
      const endpoint = options?.endpoint ?? (yield* endpoints.get())
      if (!endpoint) return yield* new NotSetUp()
      const url = target(endpoint, path)
      // A path that leaves the endpoint's origin would send the key elsewhere: a bug, not an answer.
      if (!url) return yield* Effect.die(new Error(`Not a path under CLIProxyPacer's root: ${path}`))
      const given = yield* headers(options?.headers)
      const sent = yield* Clock.currentTimeMillis
      const response = yield* http
        .execute(
          request(url).pipe(
            HttpClientRequest.setHeaders(given ?? {}),
            HttpClientRequest.bearerToken(options?.ticket ?? endpoint.key),
          ),
        )
        .pipe(
          // Never follow a redirect: the key would go with it to wherever it points.
          Effect.provideService(FetchHttpClient.RequestInit, init),
          Effect.mapError(unreachable),
        )
      return { response, offset: offset(response.headers.date, sent, yield* Clock.currentTimeMillis) }
    })

    /** `call` on the current endpoint, and with `failover` once more on the next address when that one is down. */
    const failing = <A>(
      options: Options | undefined,
      call: (options: Options | undefined) => Effect.Effect<A, Error>,
    ): Effect.Effect<A, Error> => {
      const failover = endpoints.failover
      if (!options?.failover || !failover) return call(options)
      return Effect.gen(function* () {
        const at = options.endpoint ?? (yield* endpoints.get())
        if (!at) return yield* call(options)
        return yield* call({ ...options, endpoint: at }).pipe(
          Effect.catchIf(down, (error) =>
            Effect.gen(function* () {
              // No answer in time may be a slow answer from an address that is there: it stays unless its `/healthz`
              // goes unanswered too.
              const healthy = endpoints.healthy
              if (error._tag === "PacerHttp.Unreachable" && error.timedOut && healthy && (yield* healthy(at.root)))
                return yield* error
              yield* failover(at)
              const now = yield* endpoints.get()
              if (!now || PacerEndpoint.same(now, at)) return yield* error
              return yield* call({ ...options, endpoint: now })
            }),
          ),
        )
      })
    }

    const json = <A, I>(
      request: (url: string) => HttpClientRequest.HttpClientRequest,
      path: string,
      schema: Schema.Codec<A, I>,
      options: Options | undefined,
    ): Effect.Effect<Answer<A>, Error> => failing(options, (options) => once(request, path, schema, options))

    const once = <A, I>(
      request: (url: string) => HttpClientRequest.HttpClientRequest,
      path: string,
      schema: Schema.Codec<A, I>,
      options: Options | undefined,
    ) =>
      Effect.gen(function* () {
        const sent = yield* send(request, path, options, { redirect: "manual" })
        const text = yield* sent.response.text.pipe(Effect.mapError(unreachable))
        const refused = refusal(sent.response, text)
        if (refused) return yield* refused
        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError(
            (error) =>
              new Unexpected({ status: sent.response.status, reason: `the answer does not decode: ${error.message}` }),
          ),
        )
        return { body, offset: sent.offset } satisfies Answer<A>
      }).pipe(timeout(options))

    return Service.of({
      get: (path, schema, options) =>
        json((url) => HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson), path, schema, options),
      patch: (path, body, schema, options) =>
        json(
          (url) =>
            HttpClientRequest.patch(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.bodyJsonUnsafe(body)),
          path,
          schema,
          options,
        ),
      post: (path, body, schema, options) =>
        json(
          (url) =>
            HttpClientRequest.post(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.bodyJsonUnsafe(body)),
          path,
          schema,
          options,
        ),
      notify: (path, body, options) =>
        Effect.gen(function* () {
          const sent = yield* send(
            (url) => HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
            path,
            options,
            { redirect: "manual" },
          )
          const text = yield* sent.response.text.pipe(Effect.mapError(unreachable))
          const refused = refusal(sent.response, text)
          if (refused) return yield* refused
        }).pipe(timeout(options)),
      put: (path, bytes, contentType, options) =>
        Effect.gen(function* () {
          const sent = yield* send(
            (url) => HttpClientRequest.put(url).pipe(HttpClientRequest.bodyUint8Array(bytes, contentType)),
            path,
            options,
            { redirect: "manual" },
          )
          const text = yield* sent.response.text.pipe(Effect.mapError(unreachable))
          const refused = refusal(sent.response, text)
          if (refused) return yield* refused
        }).pipe(timeout(options)),
      head: (path, options) =>
        Effect.gen(function* () {
          const sent = yield* send(HttpClientRequest.head, path, options, { redirect: "manual" })
          return sent.response.status
        }).pipe(timeout(options)),
      stream: (path, options) =>
        Effect.gen(function* () {
          // Bun's fetch would end a quiet stream after five minutes; the caller watches the heartbeat instead.
          const sent = yield* send(HttpClientRequest.get, path, options, {
            redirect: "manual",
            timeout: false,
          } as BunFetchRequestInit)
          if (sent.response.status < 200 || sent.response.status >= 300) {
            const refused = refusal(sent.response, yield* sent.response.text.pipe(Effect.mapError(unreachable)))
            if (refused) return yield* refused
          }
          return {
            offset: sent.offset,
            headers: sent.response.headers,
            body: sent.response.stream.pipe(Stream.mapError(unreachable)),
          } satisfies StreamAnswer
        }).pipe(timeout(options)),
      relay: (path, options, write) =>
        failing(write ? { ...options, failover: false } : options, (options) =>
          Effect.gen(function* () {
            const request = write
              ? (url: string) =>
                  ({
                    POST: HttpClientRequest.post,
                    PATCH: HttpClientRequest.patch,
                    PUT: HttpClientRequest.put,
                    DELETE: HttpClientRequest.delete,
                  })
                    [write.method](url)
                    .pipe(HttpClientRequest.bodyJsonUnsafe(write.body))
              : HttpClientRequest.get
            const sent = yield* send(request, path, options, { redirect: "manual" })
            const body = yield* sent.response.text.pipe(Effect.mapError(unreachable))
            const status = sent.response.status
            if (status >= 300 && status < 400)
              return yield* new Unexpected({ status, reason: `redirect (${status}) refused` })
            if (status === 502 || status === 504) return yield* new Unreachable({ status, reason: `HTTP ${status}` })
            return { status, headers: sent.response.headers, body } satisfies Relayed
          }).pipe(timeout(options)),
        ),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [PacerEndpoint.node, httpClient, PacerWhere.node, PacerInstall.node, PacerLeads.node],
})

/** The request URL for a path under the endpoint's root, when it stays on the endpoint's origin. */
function target(endpoint: PacerEndpoint.Endpoint, path: string) {
  const url = path.startsWith("/") && URL.canParse(endpoint.root + path) ? new URL(endpoint.root + path) : undefined
  return url?.origin === endpoint.origin ? url.href : undefined
}

/** The error class of an answer that is not a 2xx; undefined for a 2xx. */
function refusal(response: HttpClientResponse.HttpClientResponse, text: string) {
  const status = response.status
  if (status >= 200 && status < 300) return undefined
  const error = Option.getOrUndefined(decodeApiError(text))?.error
  const reason = error?.message ?? error?.type ?? `HTTP ${status}`
  if (status >= 300 && status < 400) return new Unexpected({ status, reason: `redirect (${status}) refused` })
  const project = Option.getOrUndefined(decodeProject(error?.project))
  const named = {
    ...(error?.type === undefined ? {} : { type: error.type }),
    ...(project === undefined ? {} : { project }),
    ...(typeof error?.moved === "boolean" ? { moved: error.moved } : {}),
  }
  if (status === 401 || status === 403) return new Refused({ status, ...named, reason })
  if (status === 404 && error?.type === "not_found") return new NotFound({ reason })
  if (status === 404) return new NoPacer({ status, ...named, reason })
  if (status >= 500)
    return new Unreachable({
      status,
      retryAfter: retryAfter(response.headers["retry-after"]),
      reason,
      ...(status === 503 && cppDown(error) ? { cppDown: true } : {}),
    })
  return new Unexpected({ status, reason })
}

/**
 * CPP's "CPP is down" (`pair_forward.rs`'s `cpp_down`: `code: "cpp_down"`, or only its message on older routes); not
 * the "CPP is down: no account for <model> can be reached from here" of a model blocked by the pair's network rule,
 * which the other instance would forward back here.
 */
function cppDown(error: { readonly code?: string; readonly message?: string } | undefined) {
  if (error?.code === "cpp_down") return true
  const message = error?.message ?? ""
  return message.startsWith("CPP is down") && !/^CPP is down: no account for .+ can be reached from here/.test(message)
}

function timeout(options: Options | undefined) {
  const duration = options?.timeout ?? defaultTimeout
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new Unreachable({
              reason: `no answer within ${Duration.format(Duration.fromInputUnsafe(duration))}`,
              timedOut: true,
            }),
          ),
      }),
    )
}

function unreachable(error: HttpClientError.HttpClientError) {
  const cause = error.reason._tag === "TransportError" ? error.reason.cause : undefined
  return new Unreachable({
    reason: cause instanceof Error && cause.message ? `${error.message}: ${cause.message}` : error.message,
  })
}

function offset(date: string | undefined, sent: number, arrived: number): Offset | undefined {
  const server = date === undefined ? Number.NaN : Date.parse(date)
  return Number.isFinite(server) ? { low: server - arrived, high: server + 1000 - sent } : undefined
}

function retryAfter(value: string | undefined) {
  const seconds = value === undefined || value.trim() === "" ? Number.NaN : Number(value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined
}
