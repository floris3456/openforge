export * as PacerInspect from "./inspect.js"

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { PacerEndpoint } from "./endpoint.js"
import { PacerHttp } from "./http.js"
import { PacerModels } from "./models.js"
import { SessionSchema } from "../session/schema.js"

/**
 * Reading other projects on CPP from an agent's shell (workspace spec `docs/specs/cpp-inspect-cli.md`): `openforge
 * cpp` asks the service, which asks CPP with the install's client key, so the key never enters the shell. A chat's
 * command gets the service's address and a token of its own; the token opens the inspection routes alone.
 *
 * **The token says which chat calls** (workspace spec admin-switch.md, "How a chat proves who it is"): it names its
 * chat and command, signed with a secret made at each start of the service and held only in its memory, so the service
 * takes the chat from it and never from what a command says of itself. It opens the admin switch and the guard only while its
 * command runs. A command on another machine gets none: the service's address is no use there, and the token would lie readable
 * on a computer that isn't this one. No tool's result shows one ({@link hide}).
 *
 * Their writes are a standing rule posted into another project (workspace
 * spec `docs/specs/standing-rules.md`, section 6), and tasks and goals filed there (the spec's change of 2026-12-12).
 * `openforge cpp hand-in` hands a program's finished items in for review on a step of its own project (the workspace's
 * task 0g51tn4xqndv).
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

/**
 * How every command's token begins. Its parts are joined by `_`: with dots or colons CLIProxyPacer's secret redaction
 * doesn't find one that stands without its variable's name (tried on 23 Dec 2026).
 */
export const PREFIX_OF_TOKENS = "ofcpp_"
/** What a tool's result shows in a token's place. */
export const HIDDEN = "[hidden]"

/** What a chat's command gets. */
export interface Command {
  /** {@link URL_VARIABLE} and {@link TOKEN_VARIABLE}; none when the service has no address of its own. */
  readonly env: Readonly<Record<string, string>>
  /** Its command has ended, or never started: the token no longer opens the admin switch or the guard. */
  readonly ended: () => void
}

/** Whose token a call carries: its chat, and whether the command it was given to still runs. */
export interface Caller {
  readonly sessionID: SessionSchema.ID
  readonly running: boolean
}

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
  /** The variables of a new command of the chat. */
  readonly command: (sessionID: SessionSchema.ID) => Command
  /** Whose token this is; none when this start of the service gave no such token. */
  readonly caller: (token: string) => Caller | undefined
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
   * A program's hand-in under CPP's `/pacer/v1/inspect/` (`openforge cpp hand-in`): finished items on a step of the
   * project `headers` name, their files held by CPP already. Sent once; sent again, it hands nothing in twice. CPP's
   * answer unchanged.
   */
  readonly handIn: (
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
  /**
   * One call of CPP's guard under `/pacer/v1/guard` (`openforge cpp guard`, CPP's docs/pacer/GUARD.md; `path` from
   * `guard`): what costs the owner money, which CPP lets the planner alone ask for, by `headers`.
   */
  readonly guard: (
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
export const NO_HAND_IN = "This CLIProxyPacer takes no finished items from programs yet."
export const NO_DATASETS = "This CLIProxyPacer has no datasets for agents yet."
/** The CLIProxyPacer release that brings cloud sessions. */
export const CLOUD_SINCE = "next-14"
export const NO_CLOUD = `This CLIProxyPacer has no Claude cloud sessions yet: they need CLIProxyPacer ${CLOUD_SINCE} or later.`
export const NO_ADMIN = "This CLIProxyPacer has no admin switch yet."
export const NO_GUARD = "This CLIProxyPacer has no guard of what costs money yet, so nothing of it is allowed."

/** What a route needs of CPP's capabilities, and the refusal of a CPP without it. */
const NEEDS = {
  inspect: { type: "no_inspection", message: NO_INSPECTION },
  rules: { type: "no_rules", message: NO_RULES },
  posts: { type: "no_posts", message: NO_POSTS },
  handIn: { type: "no_hand_in", message: NO_HAND_IN },
  datasets: { type: "no_datasets", message: NO_DATASETS },
  cloud: { type: "no_cloud", message: NO_CLOUD },
  admin: { type: "no_admin", message: NO_ADMIN },
  guard: { type: "no_guard", message: NO_GUARD },
} as const

/** Where each kind of call goes under CPP's client API. */
const BASE: Record<keyof typeof NEEDS, string> = {
  inspect: "/pacer/v1/inspect/",
  rules: "/pacer/v1/inspect/",
  posts: "/pacer/v1/inspect/",
  handIn: "/pacer/v1/inspect/",
  datasets: "/pacer/v1/",
  cloud: "/pacer/v1/cloud/",
  admin: "/pacer/v1/",
  guard: "/pacer/v1/",
}

export const layer = (options: Options = {}) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const http = yield* PacerHttp.Service
      const endpoints = yield* PacerEndpoint.Service
      const models = yield* PacerModels.Service
      const secret = randomBytes(32)
      const sign = (named: string) => createHmac("sha256", secret).update(named).digest("base64url")
      // The commands that run now, by the number their token names.
      const running = new Set<string>()
      let commands = 0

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
        // Cloud sessions, the admin switch and the guard are not memory's: a CPP without them answers 404 to the route
        // itself (see `withoutCloud` and `withoutRoute`).
        const named = needs === "cloud" || needs === "admin" || needs === "guard" ? undefined : needs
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
              (needs === "admin" || needs === "guard") && withoutRoute(answer)
                ? refused(404, NEEDS[needs].type, NEEDS[needs].message)
                : answer,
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
        command: (sessionID): Command => {
          const url = options.url?.()
          if (!url) return { env: {}, ended: () => {} }
          const number = (commands++).toString(36)
          const named = `${sessionID}_${number}`
          running.add(number)
          return {
            env: { [URL_VARIABLE]: url, [TOKEN_VARIABLE]: `${PREFIX_OF_TOKENS}${named}_${sign(named)}` },
            ended: () => void running.delete(number),
          }
        },
        caller: (token) => {
          const [, named, sessionID, number, signature] = TOKEN.exec(token) ?? []
          if (named === undefined) return undefined
          if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(named)))) return undefined
          return { sessionID: SessionSchema.ID.make(sessionID), running: running.has(number) }
        },
        relay: (path, headers) => relay(path, "inspect", undefined, headers),
        rules: (path, write, headers) => relay(path, "rules", write, headers),
        posts: (path, write, headers) => relay(path, "posts", write, headers),
        handIn: (path, write, headers) => relay(path, "handIn", write, headers),
        datasets: (path, write, headers) => relay(path, "datasets", write, headers),
        cloud: (path, write, headers) => relay(path, "cloud", write, headers),
        admin: (path, write, headers) => relay(path, "admin", write, headers),
        guard: (path, write, headers) => relay(path, "guard", write, headers),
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

/** The token an `Authorization` header carries. */
export const bearer = (header: string | undefined) => /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1]

const TOKEN = /^ofcpp_((ses[\w-]*)_([0-9a-z]+))_([\w-]{43})$/
// Also one cut short by a preview.
const TOKENS = /ofcpp_ses[\w-]*/g

/** `value` with every command's token in its texts replaced, those of earlier starts too; itself when it has none. */
export function hide<A>(value: A): A {
  if (typeof value === "string") return (value.includes(PREFIX_OF_TOKENS) ? value.replace(TOKENS, HIDDEN) : value) as A
  if (Array.isArray(value)) {
    const items = value.map((item) => hide(item))
    return items.some((item, index) => item !== value[index]) ? (items as A) : value
  }
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value
  const fields = Object.entries(value).map(([name, field]) => [name, field, hide(field)] as const)
  return fields.some(([, field, hidden]) => field !== hidden)
    ? (Object.fromEntries(fields.map(([name, , hidden]) => [name, hidden])) as A)
    : value
}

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

/** Whether `answer` is a CPP's 404 for a route it doesn't have: one without an error of CPP's own. */
function withoutRoute(answer: Answer) {
  return answer.status === 404 && decodeKind(answer.body)._tag === "None"
}

function refused(status: number, type: string, message: string): Answer {
  return { status, contentType: "application/json", body: JSON.stringify({ error: { type, message } }) }
}

function reasonOf(error: PacerHttp.Error) {
  const reason = "reason" in error ? error.reason : error.message
  return reason.replace(/\.$/, "")
}
