export * as PacerInspect from "./inspect.js"

import { randomBytes, timingSafeEqual } from "node:crypto"
import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { PacerEndpoint } from "./endpoint.js"
import { PacerHttp } from "./http.js"
import { PacerModels } from "./models.js"

/**
 * Reading other projects on CPP from an agent's shell (workspace spec `docs/specs/cpp-inspect-cli.md`): `openforge
 * cpp` asks the service, which asks CPP with the install's client key, so the key never enters the shell. A chat's
 * command gets the service's address and a token made at each start of the service and held only in its memory; the
 * token opens the inspection routes alone. Their writes are a standing rule posted into another project (workspace
 * spec `docs/specs/standing-rules.md`, section 6), and tasks and goals filed there (the spec's change of 2026-12-12).
 * Every call carries the headers of the project it comes from, which CPP judges it by: what that project may read of
 * other projects and post into them, as the owner sets it in its settings (the spec's second change of 2026-12-12).
 * `openforge cpp dataset` (workspace spec cpp-cli.md, the Jobs family) reads and adds to CPP's datasets under
 * `/pacer/v1/datasets`, through the same token and headers. `openforge cpp cloud` (workspace spec
 * claude-cloud-sessions.md) drives Claude Code's cloud sessions under CPP's `/pacer/v1/cloud`, the same way.
 */

/** The service's inspection routes: the token opens these and no other. */
export const PREFIX = "/api/experimental/pacer/inspect/"

/** The variables the shell tool gives every command. */
export const URL_VARIABLE = "OPENFORGE_CPP_URL"
export const TOKEN_VARIABLE = "OPENFORGE_CPP_TOKEN"

/** CPP's answer to pass on, or the service's own refusal in CPP's shape (`{error: {type, message}}`). */
export interface Answer {
  readonly status: number
  readonly contentType: string
  /** The next page's cursor of a text answer (`X-Pacer-Next`). */
  readonly next?: string
  /** The verdict feed's largest id of the project (`X-Feed-Head`). */
  readonly head?: string
  readonly body: string
}

export interface Interface {
  /** {@link URL_VARIABLE} and {@link TOKEN_VARIABLE}; none when the service has no address of its own. */
  readonly env: () => Readonly<Record<string, string>>
  /** Whether `token` is this start's. */
  readonly accepts: (token: string) => boolean
  /**
   * One read under CPP's `/pacer/v1/inspect/` (`path` with its query), with the key and `headers` naming the project
   * the call comes from; CPP's answer unchanged.
   */
  readonly relay: (path: string, headers?: Readonly<Record<string, string>>) => Effect.Effect<Answer>
  /**
   * One call of the standing rules' routes under CPP's `/pacer/v1/inspect/` (`openforge cpp rule`): their list, or with
   * `write` a post, edit or end, sent once, with `headers` naming the project the call comes from, which CPP also names
   * as the rule's origin. CPP's answer unchanged.
   */
  readonly rules: (
    path: string,
    write?: PacerHttp.Write,
    headers?: Readonly<Record<string, string>>,
  ) => Effect.Effect<Answer>
  /**
   * One write of the tasks' and goals' routes under CPP's `/pacer/v1/inspect/` (`openforge cpp task` and `goal`): a
   * filing, an edit, a note or a drop, sent once, with `headers` naming the project the call comes from, which CPP also
   * names as the author's. CPP's answer unchanged.
   */
  readonly posts: (
    path: string,
    write: PacerHttp.Write,
    headers?: Readonly<Record<string, string>>,
  ) => Effect.Effect<Answer>
  /**
   * One call of CPP's datasets under `/pacer/v1/datasets` (`openforge cpp dataset`; `path` after it, with its query): a
   * read, or with `write` an item added or an import, sent once, with `headers` naming the project the call comes from,
   * which CPP judges a write by and names as its writer. CPP's answer unchanged.
   */
  readonly datasets: (
    path: string,
    write?: PacerHttp.Write,
    headers?: Readonly<Record<string, string>>,
  ) => Effect.Effect<Answer>
  /**
   * One call of CPP's Claude cloud sessions under `/pacer/v1/cloud/` (`openforge cpp cloud`; `path` after it, with its
   * query): a read, or with `write` a start, a message or a change, sent once, with `headers` naming the project and
   * chat the call comes from, which CPP records with it. CPP's answer unchanged.
   */
  readonly cloud: (
    path: string,
    write?: PacerHttp.Write,
    headers?: Readonly<Record<string, string>>,
  ) => Effect.Effect<Answer>
  /**
   * One call of CPP's admin switch under `/pacer/v1/admin` (`openforge cpp admin`, workspace spec admin-switch.md;
   * `path` from `admin`, with its query): whether the chat holds admin, or with `write` a change of the owner's
   * settings, sent once, with `headers` naming the project, role and chat it comes from, which CPP holds admin by.
   */
  readonly admin: (
    path: string,
    write?: PacerHttp.Write,
    headers?: Readonly<Record<string, string>>,
  ) => Effect.Effect<Answer>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerInspect") {}

export interface Options {
  /** The service's own address, once it listens. */
  readonly url?: () => string | undefined
}

export const NO_CPP = "openforge has no CLIProxyPacer set up: openforge auth login cliproxypacer."
export const NO_INSPECTION = "This CLIProxyPacer has no inspection yet."
export const NO_RULES = "This CLIProxyPacer has no standing rules yet."
export const NO_POSTS = "This CLIProxyPacer takes no tasks or goals from other projects yet."
export const NO_DATASETS = "This CLIProxyPacer has no datasets for agents yet."
/** The CLIProxyPacer release that brings cloud sessions. */
export const CLOUD_SINCE = "next-14"
export const NO_CLOUD = `This CLIProxyPacer has no Claude cloud sessions yet: they need CLIProxyPacer ${CLOUD_SINCE} or later.`
export const NO_ADMIN = "This CLIProxyPacer has no admin switch yet."

/** What a route needs of CPP's capabilities, and the refusal of a CPP without it. */
const NEEDS = {
  inspect: { type: "no_inspection", message: NO_INSPECTION },
  rules: { type: "no_rules", message: NO_RULES },
  posts: { type: "no_posts", message: NO_POSTS },
  datasets: { type: "no_datasets", message: NO_DATASETS },
  cloud: { type: "no_cloud", message: NO_CLOUD },
  admin: { type: "no_admin", message: NO_ADMIN },
} as const

/** Where each kind of call goes under CPP's client API. */
const BASE: Record<keyof typeof NEEDS, string> = {
  inspect: "/pacer/v1/inspect/",
  rules: "/pacer/v1/inspect/",
  posts: "/pacer/v1/inspect/",
  datasets: "/pacer/v1/",
  cloud: "/pacer/v1/cloud/",
  admin: "/pacer/v1/",
}

export const layer = (options: Options = {}) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const http = yield* PacerHttp.Service
      const endpoints = yield* PacerEndpoint.Service
      const models = yield* PacerModels.Service
      const token = randomBytes(32)
      const said = token.toString("base64url")

      const relay = Effect.fn("PacerInspect.relay")(function* (
        path: string,
        needs: keyof typeof NEEDS,
        write?: PacerHttp.Write,
        headers?: Readonly<Record<string, string>>,
      ) {
        const catalog = yield* models.get()
        // A CPP whose capabilities say memory and not inspection (or not rules, or not posts) is one from before it;
        // unknown capabilities, or none of memory (CPP's memory off: CPP says so itself), go on to CPP.
        const memory = catalog?.pacer?.memory
        // Cloud sessions and the admin switch are not memory's: a CPP without them answers 404 to the route itself (see
        // `withoutCloud` and `withoutAdmin`).
        const named = needs === "cloud" || needs === "admin" ? undefined : needs
        if (catalog?.pacer === null || (memory && named && !memory[named]))
          return refused(404, NEEDS[needs].type, NEEDS[needs].message)
        return yield* http
          .relay(`${BASE[needs]}${path}`, { failover: true, timeout: "30 seconds", headers }, write)
          .pipe(
            Effect.map(
              (answer): Answer => ({
                status: answer.status,
                contentType: answer.headers["content-type"] ?? "application/json",
                ...(answer.headers["x-pacer-next"] ? { next: answer.headers["x-pacer-next"] } : {}),
                ...(answer.headers["x-feed-head"] ? { head: answer.headers["x-feed-head"] } : {}),
                body: answer.body,
              }),
            ),
            Effect.map((answer) =>
              needs === "cloud" && withoutCloud(answer) ? refused(404, "no_cloud", NO_CLOUD) : answer,
            ),
            Effect.map((answer) =>
              needs === "admin" && withoutAdmin(answer) ? refused(404, "no_admin", NO_ADMIN) : answer,
            ),
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (error._tag === "PacerHttp.NotSetUp") return refused(503, "not_set_up", NO_CPP)
                const at = yield* endpoints.get()
                return refused(
                  502,
                  "unreachable",
                  `CLIProxyPacer can't be reached at ${at?.origin ?? "its address"} now: ${reasonOf(error)}.`,
                )
              }),
            ),
          )
      })

      return Service.of({
        env: (): Readonly<Record<string, string>> => {
          const url = options.url?.()
          return url ? { [URL_VARIABLE]: url, [TOKEN_VARIABLE]: said } : {}
        },
        accepts: (given) => {
          const bytes = Buffer.from(given, "base64url")
          return given === bytes.toString("base64url") && bytes.length === token.length && timingSafeEqual(bytes, token)
        },
        relay: (path, headers) => relay(path, "inspect", undefined, headers),
        rules: (path, write, headers) => relay(path, "rules", write, headers),
        posts: (path, write, headers) => relay(path, "posts", write, headers),
        datasets: (path, write, headers) => relay(path, "datasets", write, headers),
        cloud: (path, write, headers) => relay(path, "cloud", write, headers),
        admin: (path, write, headers) => relay(path, "admin", write, headers),
      })
    }),
  )

export function configured(options: Options = {}) {
  return makeGlobalNode({
    service: Service,
    layer: layer(options),
    deps: [PacerHttp.node, PacerEndpoint.node, PacerModels.node],
  })
}

export const node = configured()

/** The 404 kinds CPP's cloud routes give; any other 404 is of a CPP that has no such routes. */
const CLOUD_404 = new Set(["unknown_account", "unknown_session"])
const decodeKind = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ type: Schema.String }) })),
)

/** Whether `answer` is a CPP's 404 for a cloud route it doesn't have. */
function withoutCloud(answer: Answer) {
  if (answer.status !== 404) return false
  const said = decodeKind(answer.body)
  return said._tag === "None" || !CLOUD_404.has(said.value.error.type)
}

/** Whether `answer` is a CPP's 404 for the admin routes it doesn't have: one without an error of CPP's own. */
function withoutAdmin(answer: Answer) {
  return answer.status === 404 && decodeKind(answer.body)._tag === "None"
}

function refused(status: number, type: string, message: string): Answer {
  return { status, contentType: "application/json", body: JSON.stringify({ error: { type, message } }) }
}

function reasonOf(error: PacerHttp.Error) {
  const reason = "reason" in error ? error.reason : error.message
  return reason.replace(/\.$/, "")
}
