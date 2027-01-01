import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Clock, Context, Deferred, Effect, Fiber, Layer, Schema, Stream, SubscriptionRef } from "effect"
import { FetchHttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Pacer } from "@opencode/schema/pacer"
import { Provider } from "@opencode/schema/provider"
import { Push } from "@opencode/schema/push"
import type { SessionID } from "@opencode/schema/session-id"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { PacerConnection } from "@opencode/core/pacer/connection"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerEnv } from "@opencode/core/pacer/env"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerNews } from "@opencode/core/pacer/news"
import { PacerNewsWaking } from "@opencode/core/pacer/news-waking"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { PacerNotices } from "@opencode/core/pacer/notices"
import { PacerAttention } from "@opencode/core/pacer/attention"
import { PacerReviews } from "@opencode/core/pacer/reviews"
import { PacerBadges } from "@opencode/core/pacer/badges"
import { KV } from "@opencode/core/kv"
import { PhoneAttention } from "@opencode/core/attention/phone"
import { PushList } from "@opencode/core/push/list"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { PacerStatus } from "@opencode/core/pacer/status"
import { PacerWarmth } from "@opencode/core/pacer/warmth"
import { PacerWakes } from "@opencode/core/pacer/wakes"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Workspace } from "@opencode/core/workspace"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { globalProjectNode } from "../lib/project"

// A fake CPP on 127.0.0.1 port 0 that answers in CPP's shapes (crates/cpa-server/src/pacer_sessions.rs, pacer_api.rs,
// crates/cpa-pacer/src/monitor.rs) with synthetic data only: no real account, alias, ID, count or price. The connection
// runs on TestClock; the fake reads the same clock for its `Date` header and the times it records.

const it = testEffect(Layer.empty)
const encoder = new TextEncoder()

type Json = Record<string, unknown>

interface Seen {
  readonly method: string
  readonly path: string
  readonly query: URLSearchParams
  readonly body: unknown
  /** The test clock when it arrived. */
  readonly at: number
}

/** CPP's synthetic answers; a test changes them as it goes. */
interface Cpp {
  readonly origin: string
  readonly seen: Seen[]
  /** CPP's clock minus the service's, as its `Date` header says. */
  offset: number
  /** Every answer: a status other than 200 (with `Retry-After` when set), or a plain 404 of a proxy without CPP. */
  failure: { readonly status: number; readonly type?: string; readonly retryAfter?: number } | "plain" | undefined
  readonly views: Map<string, Json>
  listed: Json[]
  meters: Json[]
  rows: Json[]
  readonly prompts: Map<string, Json>
  /** Settings at the server's level and at the key's, by name; `GET|PATCH /pacer/v1/settings` list them. */
  readonly server: Json
  readonly key: Json
  /** The settings CPP's registry has: an older CPP may lack one. */
  registry: string[]
  /** What needs attention (`GET /pacer/v1/attention`); undefined: the key isn't allowed (403 `not_allowed`). */
  attention: Json[] | undefined
  /** The reviews that wait (`GET /pacer/v1/reviews`); undefined: a CPP before that route. */
  reviews: Json[] | undefined
  /** What the person holds of his reviews (`GET /pacer/v1/reviews/held`); undefined: a CPP before that route. */
  held: Json | undefined
  /**
   * The session events CPP knows, when it is a CPP before the activity events (2026-11-21), which refuses any other
   * type with 400 `invalid_request`; undefined: every type, as CPP 0502c7b3.
   */
  events: string[] | undefined
  /** The chats `GET /pacer/v1/state` lists (`sessions.items`), as `{ id, ext, descendants }`. */
  stated: Json[]
  /**
   * Blocker news by chat UUID (crates/cpa-server/src/memory/news.rs), with the client's own id of the chat when CPP
   * knows it: `GET /pacer/v1/news` lists the chats with news not told, a claim answers those, an ack marks them told.
   * A rule's news (kind `rule`) is answered only to a claim that says the chat works, and is never listed; any other
   * only to a claim that doesn't. A line that wakes nobody (a test's item with `quiet: true`, which CPP doesn't send)
   * is answered to a working chat's claim with its news, and to any other beside news that wakes.
   */
  readonly news: Map<string, { readonly chat: string | null; readonly items: Json[] }>
  readonly told: Set<string>
  /** The chats (their UUIDs) out of others' wakes: their news waits, answered to a step's claim alone, never listed. */
  readonly spent: Set<string>
  /** The list names the chats that have only quiet lines too (`quiet`); a CPP before them has no such field. */
  quietListed: boolean
  /** The claims of news answer with this status while set. */
  claimFails: number | undefined
  /** The acks answer 500 while set. */
  ackFails: boolean
  /** The stream sends nothing before the first heartbeat, so its headers come only then, as through a proxy that holds
   * them until the first bytes. */
  quiet: boolean
  /** Path prefixes whose answers wait until `release`. */
  readonly holds: Set<string>
  readonly release: () => void
  /** The requests it has yet to answer, but for those `holds` holds. */
  readonly owed: () => number
  /** View reads in flight now, and at most. */
  readonly inflight: { now: number; most: number }
  /** How long each `wake` event waits for its answer, in real ms (a CPP slow to answer). */
  wakeDelay: number
  /** How long every answer waits, in real ms (a loaded machine, where a call takes real time while the clock moves). */
  answerDelay: number
  /**
   * The digests of the .env value sets this instance holds (workspace spec env-redaction, section 3), each `PUT`
   * to `/pacer/v1/redaction/env`; in memory only, so a fresh instance holds none.
   */
  readonly sets: Set<string>
  /** Open change streams. */
  readonly streams: () => number
  readonly notice: (event: string, data: Json) => void
  readonly heartbeat: () => void
  readonly end: () => void
  /** CPP's clock now. */
  readonly time: () => number
}

const fakeCpp = (now: () => number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const controllers = new Set<ReadableStreamDefaultController<Uint8Array>>()
      const waiting: Array<() => void> = []
      let owed = 0
      const time = () => now() + cpp.offset
      const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
        Response.json(body, { status, headers: { date: new Date(time()).toUTCString(), ...headers } })
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        idleTimeout: 0,
        fetch: async (request) => {
          owed++
          using _ = { [Symbol.dispose]: () => void owed-- }
          const url = new URL(request.url)
          const path = url.pathname
          const text = request.method === "GET" ? "" : await request.text()
          cpp.seen.push({
            method: request.method,
            path,
            query: url.searchParams,
            body: text ? JSON.parse(text) : undefined,
            at: now(),
          })
          // Decided as the request arrives, answered after any hold: a slow answer says what was so when asked.
          const { failure, claimFails, ackFails } = cpp
          const view = path.match(/^\/pacer\/v1\/sessions\/([^/]+)$/)?.[1]
          const counted = failure === undefined && view !== undefined && request.method === "GET"
          if (counted) cpp.inflight.most = Math.max(cpp.inflight.most, ++cpp.inflight.now)
          if ([...cpp.holds].some((prefix) => path.startsWith(prefix))) {
            owed--
            await new Promise<void>((resolve) => waiting.push(resolve))
            owed++
          }
          if (counted) cpp.inflight.now--
          if (cpp.wakeDelay > 0 && text.includes('"type":"wake"')) await Bun.sleep(cpp.wakeDelay)
          if (cpp.answerDelay > 0) await Bun.sleep(cpp.answerDelay)
          if (failure === "plain") return new Response("404 page not found", { status: 404 })
          if (failure)
            return answer(
              { error: { type: failure.type ?? "internal", message: `synthetic ${failure.status}` } },
              failure.status,
              failure.retryAfter ? { "retry-after": String(failure.retryAfter) } : {},
            )
          return route(
            request.method,
            path,
            url.searchParams,
            text ? JSON.parse(text) : undefined,
            claimFails,
            ackFails,
          )
        },
      })
      const route = (
        method: string,
        path: string,
        query: URLSearchParams,
        body: unknown,
        claimFails: number | undefined,
        ackFails: boolean,
      ): Response => {
        if (path === "/pacer/v1/stream") {
          const opened: { controller?: ReadableStreamDefaultController<Uint8Array> } = {}
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                opened.controller = controller
                controllers.add(controller)
                // Bun's server sends a streamed answer's headers with its first bytes; CPP's sends them at once.
                if (!cpp.quiet) controller.enqueue(encoder.encode(":open\n\n"))
              },
              // The client went away.
              cancel: () => void (opened.controller && controllers.delete(opened.controller)),
            }),
            { headers: { "content-type": "text/event-stream", date: new Date(time()).toUTCString() } },
          )
        }
        if (path === "/pacer/v1/state")
          return answer({
            key: { id: 1, hint: "test", label: null },
            settings: [],
            registry: [],
            meters: cpp.meters,
            sessions: { items: cpp.stated, next: null },
            live: {},
            next: [],
          })
        if (path === "/pacer/v1/meters") return answer(cpp.meters)
        if (path === "/pacer/v1/redaction/env" && method === "PUT") {
          cpp.sets.add(String((body as Json).digest))
          return new Response(null, { status: 204 })
        }
        if (path === "/pacer/v1/attention")
          return cpp.attention
            ? answer({ items: cpp.attention })
            : answer({ error: { type: "not_allowed", message: "not allowed" } }, 403)
        if (path === "/pacer/v1/reviews" && cpp.reviews) return answer({ items: cpp.reviews })
        if (path === "/pacer/v1/reviews/held" && cpp.held) return answer(cpp.held)
        if (path === "/pacer/v1/sessions") return answer({ items: cpp.listed })
        const untold = (items: Json[]) => items.filter((item) => !cpp.told.has(String(item.id)))
        const wakes = (items: Json[]) => untold(items).some((item) => item.kind !== "rule" && item.quiet !== true)
        if (path === "/pacer/v1/news")
          return answer({
            sessions: [...cpp.news]
              .filter((entry) => !cpp.spent.has(entry[0]) && wakes(entry[1].items))
              .map((entry) => ({ session: entry[0], chat: entry[1].chat })),
            ...(cpp.quietListed
              ? {
                  quiet: [...cpp.news]
                    .filter((entry) => !wakes(entry[1].items) && untold(entry[1].items).some((item) => item.quiet))
                    .map((entry) => ({ session: entry[0], chat: entry[1].chat })),
                }
              : {}),
          })
        const news = path.match(/^\/pacer\/v1\/sessions\/([^/]+)\/news(\/told)?$/)
        if (news && method === "POST") {
          const items = cpp.news.get(news[1])?.items ?? []
          const working = (body as Json | undefined)?.working === true
          // `news: true` with `working` (`memory.news_steps`): a working chat's news, its rules' and the rest.
          const all = working && (body as Json | undefined)?.news === true
          // `agents: false` (`memory.news_held`): only the news no agent caused, which a test's item marks with
          // `agent: true`; CPP keeps that flag on its row and doesn't send it.
          const agents = (body as Json | undefined)?.agents !== false
          if (!news[2] && claimFails)
            return answer({ error: { type: "internal", message: `synthetic ${claimFails}` } }, claimFails)
          if (!news[2])
            return answer({
              items: untold(items).filter(
                (item) =>
                  (all || (item.kind === "rule") === working) &&
                  (agents || item.agent !== true) &&
                  (working || item.quiet !== true || wakes(items)) &&
                  (working || !cpp.spent.has(news[1])),
              ),
            })
          if (ackFails) return answer({ error: { type: "internal", message: "synthetic 500" } }, 500)
          const ids = ((body as Json).ids as string[]).filter((id) => untold(items).some((item) => item.id === id))
          for (const id of ids) cpp.told.add(id)
          return answer({ told: ids.length })
        }
        const events = path.match(/^\/pacer\/v1\/sessions\/([^/]+)\/events$/)?.[1]
        if (events && method === "POST") {
          const type = String((body as Json).type)
          // crates/cpa-server/src/pacer_sessions.rs, `event`, before and since 0502c7b3.
          if (cpp.events && !cpp.events.includes(type))
            return answer(
              {
                error: {
                  type: "invalid_request",
                  message: "type is closed, compacted, model_changed, reverted, agent_switched, label or tool_calls",
                },
              },
              400,
            )
          return answer({
            id: events,
            type,
            pings_stopped: !["label", "active", "inactive", "wake"].includes(type),
          })
        }
        const session = path.match(/^\/pacer\/v1\/sessions\/([^/]+)$/)?.[1]
        if (session && method === "PATCH") {
          const view = cpp.views.get(session) ?? chatView(session, time())
          const settings = { ...(view.settings as Json), ...(body as Json) }
          const effective = { ...(view.effective as Json) }
          if ("pings.enabled" in settings && settings["pings.enabled"] !== null)
            effective.pings_enabled = settings["pings.enabled"]
          if ("warming.compact_before_cold" in settings && settings["warming.compact_before_cold"] !== null)
            effective.compact_before_cold = settings["warming.compact_before_cold"]
          if ("warming.compact_cold_first" in settings && settings["warming.compact_cold_first"] !== null)
            effective.compact_cold_first = settings["warming.compact_cold_first"]
          // A write to the chat's scope stamps each setting it still holds (cpa-pacer settings.rs, `written_scope`).
          const holds = Object.values(settings).some((value) => value !== null)
          const next = { ...view, settings, effective, settings_at: holds ? time() : null }
          cpp.views.set(session, next)
          return answer(next)
        }
        if (session) {
          const view = cpp.views.get(session)
          return view ? answer(view) : answer({ error: { type: "not_found", message: "no such session" } }, 404)
        }
        if (path === "/pacer/v1/settings") {
          // A key's patch writes its own level, `null` removing one, and answers the listing after it (pacer_api
          // views.rs, `patch`); each row says what applies to the key: its own, else the server's, else the default.
          if (method === "PATCH")
            for (const [name, value] of Object.entries(body as Json)) {
              if (value === null) delete cpp.key[name]
              else cpp.key[name] = value
            }
          return answer(
            cpp.registry.map((name) => {
              // CPP's defaults: unset for the pings switch and the summaries' writer, else off.
              const fallback = name === "pings.enabled" || name === "compaction.writer" ? null : false
              const key = cpp.key[name] ?? null
              const server = cpp.server[name] ?? null
              return {
                name,
                group: "warming",
                type: "bool",
                default: fallback,
                server,
                key,
                value: key ?? server ?? fallback,
                source: key !== null ? "key" : server !== null ? "server" : "default",
              }
            }),
          )
        }
        if (path === "/pacer/v1/monitor/requests") return answer(requests(query))
        const prompt = path.match(/^\/pacer\/v1\/prompts\/([^/]+)$/)?.[1]
        if (prompt) {
          const found = cpp.prompts.get(prompt)
          // As CPP: the request's own columns, without its chat's and its account's.
          const { session_ext, subagent, account, ...request } = cpp.rows.find((item) => item.ext === prompt) ?? {}
          return found
            ? answer({ request, ...found })
            : answer({ error: { type: "not_found", message: "no prompt" } }, 404)
        }
        return answer({ error: { type: "not_found", message: "no route" } }, 404)
      }
      // Newest first, as CPP lists them.
      const requests = (query: URLSearchParams) => {
        const all = cpp.rows.toSorted((a, b) => Number(b.id) - Number(a.id))
        const one = query.get("request")
        if (one) return { usage: {}, items: all.filter((row) => row.ext === one || String(row.id) === one), next: null }
        const after = query.get("after")
        const session = query.get("session")
        const verdicts = query.get("verdict")?.split(",")
        const cursor = query.get("cursor")
        const limit = Number(query.get("limit") ?? 50)
        const picked = all.filter(
          (row) =>
            (after === null || Number(row.id) > Number(after)) &&
            (session === null || String(row.session_id) === session || String(row.root_id) === session) &&
            (verdicts === undefined || verdicts.includes(String(row.cache_verdict))) &&
            (cursor === null || Number(row.id) < Number(cursor.split(".")[1])),
        )
        const page = picked.slice(0, limit)
        const last = page.at(-1)
        return {
          usage: {},
          items: page,
          next: picked.length > limit && last ? `${last.at}.${last.id}` : null,
        }
      }
      const cpp: Cpp = {
        origin: `http://127.0.0.1:${server.port}`,
        seen: [],
        offset: 0,
        failure: undefined,
        quiet: false,
        views: new Map(),
        listed: [],
        meters: [],
        rows: [],
        prompts: new Map(),
        server: {},
        key: {},
        registry: ["pings.enabled", "warming.compact_before_cold", "warming.compact_cold_first"],
        attention: undefined,
        reviews: undefined,
        held: undefined,
        events: undefined,
        stated: [],
        news: new Map(),
        told: new Set(),
        spent: new Set(),
        quietListed: false,
        claimFails: undefined,
        ackFails: false,
        holds: new Set(),
        release: () => {
          cpp.holds.clear()
          for (const resolve of waiting.splice(0)) resolve()
        },
        owed: () => owed,
        inflight: { now: 0, most: 0 },
        wakeDelay: 0,
        answerDelay: 0,
        sets: new Set(),
        streams: () => controllers.size,
        notice: (event, data) => {
          for (const controller of controllers)
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify({ kind: event, ...data })}\n\n`))
        },
        heartbeat: () => {
          for (const controller of controllers) controller.enqueue(encoder.encode(":heartbeat\n\n"))
        },
        end: () => {
          for (const controller of controllers) controller.close()
          controllers.clear()
        },
        time,
      }
      return { cpp, server }
    }),
    (served) =>
      Effect.promise(async () => {
        served.cpp.release()
        served.cpp.end()
        await served.server.stop(true)
      }),
  ).pipe(Effect.map((served) => served.cpp))

/** A chat's view as CPP answers it, warm with pings planned. */
function chatView(uuid: string, now: number, fields: Json = {}): Json {
  return {
    id: uuid,
    session_id: 7,
    key_id: 1,
    account: "auth-a",
    provider: "prova",
    generation: 1,
    model: "model-a",
    warm: true,
    warm_until: now + 300_000,
    pings: {
      active: true,
      next_ping_at: now + 240_000,
      pings_left: 3,
      pings_sent: 0,
      interval_ms: 240_000,
      since: now,
      stopped: null,
    },
    settings: { "pings.enabled": null, "pings.duration_minutes": null, "cache.class": null, model: null },
    effective: { pings_enabled: true, compact_before_cold: false, compact_cold_first: false },
    warming: { cold: false, size_tokens: 1_000, threshold: 70_000, compact_at: null, compact_reason: null },
    next_use: { credential: "account-b", reason: "cold_move", window_values: [] },
    force_use: null,
    label: null,
    ...fields,
  }
}

function meter(now: number, fields: Json = {}): Json {
  return {
    auth_index: "auth-a",
    provider: "prova",
    label: "account-a",
    plan: "plan-a",
    windows: [
      {
        provider: "prova",
        scope: "all",
        seconds: 18_000,
        left: 62,
        reset: now + 4_800_000,
        reset_quality: "absolute",
        usage_at: now - 60_000,
        label: "5h",
        state: "current",
        not_applicable: false,
      },
    ],
    ...fields,
  }
}

function row(id: number, fields: Json = {}): Json {
  return {
    id,
    at: 1_000_000 + id,
    ext: `req-${id}`,
    key_id: 1,
    session_id: 7,
    provider: "prova",
    model: "upstream-a",
    alias: "model-a",
    kind: 0,
    status: 200,
    failed: false,
    input: 10,
    output: 5,
    reasoning: 0,
    cache_read: 100,
    cache_write_5m: 20,
    cache_write_1h: 0,
    cache_write_other: 0,
    cost_api: 1_500,
    cache_verdict: "hit",
    cache_cause: null,
    cache_shortfall: 0,
    miss_cost: null,
    changed_part: null,
    cache_base: null,
    refusal: null,
    session_ext: null,
    subagent: false,
    account: "account-a",
    ...fields,
  }
}

const catalog = (at: number, pacer = true): PacerModels.Catalog => ({
  at,
  pacer: pacer ? { compactTokens: ["auto", "before-cold"], webTools: false } : null,
  models: [],
})

/**
 * A catalog of a CPP with memory, whose memory block says it has blocker news (`memory.news`) when `news` is set,
 * gives each chat's agent's badge (`memory.badges`) when `badges` is, and answers a claim of the news no agent caused
 * (`memory.news_held`) when `held` is, and a working chat's claim with its news (`memory.news_steps`) when `steps` is.
 */
const memoryCatalog = (
  at: number,
  news: boolean,
  badges = false,
  held = false,
  steps = false,
): PacerModels.Catalog => ({
  at,
  pacer: {
    compactTokens: ["auto", "before-cold"],
    webTools: false,
    memory: {
      version: 1,
      entryCharacters: 2_000,
      queryCharacters: 500,
      searchLimit: 20,
      embedding: null,
      tasks: true,
      plans: true,
      recalls: true,
      projects: true,
      prompt: true,
      summary: true,
      tools: true,
      goals: true,
      callTimes: false,
      later: true,
      reviewItems: true,
      itemRead: false,
      stepItems: false,
      reviewOwed: false,
      orderRulings: false,
      inspect: false,
      identities: false,
      badges,
      personReview: false,
      reviewRefs: false,
      personTaskNote: false,
      questions: false,
      projectReplies: false,
      names: false,
      news,
      newsHeld: news && held,
      newsSteps: news && steps,
      rules: false,
      posts: false,
      datasets: false,
      handIn: false,
    },
  },
  models: [],
})

interface Harness {
  readonly cpp: Cpp
  /** A folder of its own, where the test's chats are. */
  readonly location: Location.Ref
  readonly connection: PacerConnection.Interface
  /** The chats' badges, which the connection gives the views and list items it reads to. */
  readonly badges: PacerBadges.Interface
  /** The cache notices the connection gives its rows to. */
  readonly notices: PacerNotices.Interface
  readonly bus: Bus.Interface
  /** Whether a phone is registered for notifications. */
  readonly phones: { registered: boolean }
  /** The reviews told as waiting, by their keys. */
  readonly reviews: string[]
  readonly sessions: Session.Interface
  /** Queues input for the chat without running it. */
  readonly enqueue: (sessionID: SessionID) => Effect.Effect<unknown>
  readonly endpoint: SubscriptionRef.SubscriptionRef<PacerEndpoint.Endpoint | undefined>
  readonly catalog: SubscriptionRef.SubscriptionRef<PacerModels.Catalog | undefined>
  /** Catalog reads asked for; while `hold` is set, each waits for it. */
  readonly refreshes: { count: number; hold?: Deferred.Deferred<void> }
  readonly execution: { readonly active: Set<SessionID>; readonly woken: SessionID[] }
  /** The top-level chats TUIs show. */
  readonly shown: Set<SessionID>
  /** The real background jobs (`Job`), which the connection counts per chat. */
  readonly jobs: Job.Interface
  /** Every `pacer.*` event published since the harness started. */
  readonly published: Array<{ readonly type: string; readonly data: unknown }>
  /** Every `Session.get` since the harness started: the session store's reads. */
  readonly lookups: { count: number }
  /** How many times the connection listed the sessions. */
  readonly lists: { count: number }
  readonly connect: (key?: string) => Effect.Effect<void>
  /** The connection's state as compaction reads it (`PacerStatus`). */
  readonly shared: PacerStatus.Interface
  /** Each chat's warmth as a step reads it (`PacerWarmth`). */
  readonly warmth: PacerWarmth.Interface
  /** The chats' .env values, over the same CPP (`PacerEnv`). */
  readonly env: PacerEnv.Interface
  /** How many times the connection told `env` its change stream opened, once that was taken in. */
  readonly opens: { count: number }
  /** The chats held with rule news, which their next step takes (`PacerNews`). */
  readonly news: PacerNews.Interface
  /** Those of them whose news would wake them. */
  readonly waking: PacerNewsWaking.Interface
  /** The store the automations are in (`PacerWakes` reads them). */
  readonly database: Database.Interface
}

/**
 * The connection over the real Bus and Session store, with CPP's endpoint and catalog in the test's hands; over
 * `server`, another install of the same key, with its own sessions.
 */
const harness = Effect.fnUntraced(function* (server?: Cpp, caps?: SubagentCaps.Interface) {
  const clock = yield* TestClock.testClockWith(Effect.succeed)
  const cpp = server ?? (yield* fakeCpp(() => clock.currentTimeMillisUnsafe()))
  const folder = yield* tmpdirScoped("opencode-pacer-connection-")
  const endpoint = yield* SubscriptionRef.make<PacerEndpoint.Endpoint | undefined>(undefined)
  const models = yield* SubscriptionRef.make<PacerModels.Catalog | undefined>(catalog(0))
  const refreshes: Harness["refreshes"] = { count: 0 }
  const lookups = { count: 0 }
  const lists = { count: 0 }
  const execution = { active: new Set<SessionID>(), woken: [] as SessionID[] }
  const endpoints = Layer.succeed(
    PacerEndpoint.Service,
    PacerEndpoint.Service.of({
      get: () => SubscriptionRef.get(endpoint),
      changes: () => SubscriptionRef.changes(endpoint),
    }),
  )
  const context = yield* Layer.build(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        KV.node,
        Job.node,
        SessionProjector.node,
        SessionStore.node,
        SessionInbox.node,
        Session.node,
      ]),
      [
        Project.node.replace(globalProjectNode),
        // Its look each minute would run for every minute a test sets its clock ahead.
        Workspace.node.replace(Workspace.configured({ pollInterval: null })),
        SessionExecution.node.replace(
          Layer.succeed(
            SessionExecution.Service,
            SessionExecution.Service.of({
              active: Effect.sync(() => new Set(execution.active)),
              isActive: (sessionID) => Effect.sync(() => execution.active.has(sessionID)),
              resume: () => Effect.void,
              wake: (sessionID) => Effect.sync(() => void execution.woken.push(sessionID)),
              poke: (sessionID) => Effect.sync(() => void execution.woken.push(sessionID)),
              interrupt: () => Effect.succeed(false),
              awaitIdle: () => Effect.void,
            }),
          ),
        ),
      ],
    ),
  )
  const bus = Context.get(context, Bus.Service)
  const sessions = Context.get(context, Session.Service)
  const published: Harness["published"] = []
  yield* bus
    .subscribe([
      Pacer.Event.StatusChanged,
      Pacer.Event.AccountsUpdated,
      Pacer.Event.LoginsReady,
      Pacer.Event.ModelsUpdated,
      Pacer.Event.ChatUpdated,
      Pacer.Event.RequestsUpdated,
      Pacer.Event.AttentionRaised,
      Pacer.Event.BadgeUpdated,
      Pacer.Event.QuestionsUpdated,
      Pacer.Event.ReviewsUpdated,
    ])
    .pipe(
      Stream.runForEach((event) => Effect.sync(() => void published.push({ type: event.type, data: event.data }))),
      Effect.forkScoped({ startImmediately: true }),
    )
  // The connection's reads of the session store are counted.
  const counted = Session.Service.of({
    ...sessions,
    get: (sessionID) =>
      Effect.suspend(() => {
        lookups.count++
        return sessions.get(sessionID)
      }),
    list: (input) =>
      Effect.suspend(() => {
        lists.count++
        return sessions.list(input)
      }),
  })
  // Over the store uncounted: its lookups are the notices', not the connection's.
  const notices = yield* PacerNotices.make.pipe(
    Effect.provideService(Bus.Service, bus),
    Effect.provideService(Session.Service, sessions),
  )
  const attention = yield* PacerAttention.make.pipe(
    Effect.provideService(Bus.Service, bus),
    Effect.provideService(KV.Service, Context.get(context, KV.Service)),
  )
  const waiting = yield* PacerReviews.make.pipe(Effect.provideService(KV.Service, Context.get(context, KV.Service)))
  const reviews: string[] = []
  yield* waiting.onWaiting((round) => Effect.sync(() => void reviews.push(round.key)))
  const phones = { registered: false }
  const shown = new Set<SessionID>()
  const shared = Context.get(yield* Layer.build(PacerStatus.layer), PacerStatus.Service)
  const warmth = Context.get(yield* Layer.build(PacerWarmth.layer), PacerWarmth.Service)
  const catalogs = Layer.succeed(
    PacerModels.Service,
    PacerModels.Service.of({
      get: () => SubscriptionRef.get(models),
      changes: () => SubscriptionRef.changes(models),
      refresh: () =>
        Effect.gen(function* () {
          refreshes.count++
          if (refreshes.hold) yield* Deferred.await(refreshes.hold)
        }),
    }),
  )
  const http = PacerHttp.layer.pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(endpoints))
  const env = Context.get(
    yield* Layer.build(PacerEnv.layer.pipe(Layer.provide(Layer.mergeAll(http, endpoints, catalogs)))),
    PacerEnv.Service,
  )
  const opens = { count: 0 }
  const badges = Context.get(
    yield* Layer.build(
      PacerBadges.layer.pipe(Layer.provide(Layer.mergeAll(http, catalogs, Layer.succeed(Bus.Service, bus)))),
    ),
    PacerBadges.Service,
  )
  const waking = Context.get(yield* Layer.build(PacerNewsWaking.layer), PacerNewsWaking.Service)
  const news = Context.get(
    yield* Layer.build(
      PacerNews.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PacerNewsWaking.Service, waking),
            http,
            endpoints,
            Layer.succeed(Bus.Service, bus),
            Layer.succeed(Database.Service, Context.get(context, Database.Service)),
          ),
        ),
      ),
    ),
    PacerNews.Service,
  )
  const database = Context.get(context, Database.Service)
  const wakes = Context.get(
    yield* Layer.build(PacerWakes.layer.pipe(Layer.provide(Layer.succeed(Database.Service, database)))),
    PacerWakes.Service,
  )
  const pacer = yield* Layer.build(
    PacerConnection.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(PacerBadges.Service, badges),
          Layer.succeed(PacerStatus.Service, shared),
          Layer.succeed(PacerWarmth.Service, warmth),
          http,
          endpoints,
          catalogs,
          Layer.succeed(PacerEnv.Service, {
            ...env,
            opened: (endpoint) => env.opened(endpoint).pipe(Effect.ensuring(Effect.sync(() => opens.count++))),
          }),
          Layer.succeed(Bus.Service, bus),
          Layer.succeed(Job.Service, Context.get(context, Job.Service)),
          Layer.succeed(Session.Service, counted),
          Layer.succeed(PacerNotices.Service, notices),
          Layer.succeed(PacerAttention.Service, attention),
          Layer.succeed(PacerReviews.Service, waiting),
          Layer.mock(PushList.Service, { hasDevices: () => Effect.sync(() => phones.registered) }),
          Layer.succeed(PacerNews.Service, news),
          Layer.succeed(PacerWakes.Service, wakes),
          caps ? Layer.succeed(SubagentCaps.Service, caps) : Layer.empty,
          Layer.mock(PhoneAttention.Service, { shown: Effect.sync(() => new Set(shown)) }),
        ),
      ),
    ),
  )
  return {
    cpp,
    location: Location.Ref.make({ directory: AbsolutePath.make(folder.path) }),
    connection: Context.get(pacer, PacerConnection.Service),
    badges,
    notices,
    bus,
    phones,
    reviews,
    sessions,
    jobs: Context.get(context, Job.Service),
    database,
    enqueue: (sessionID: SessionID) =>
      Context.get(context, SessionInbox.Service)
        .admit({
          id: SessionMessage.ID.create(),
          sessionID,
          item: { type: "user", payload: { text: "next" }, delivery: "steer" },
        })
        .pipe(Effect.orDie),
    endpoint,
    catalog: models,
    refreshes,
    execution,
    shown,
    published,
    lookups,
    lists,
    connect: (key = "test-key") =>
      SubscriptionRef.set(endpoint, PacerEndpoint.resolve({ baseURL: `${cpp.origin}/v1`, apiKey: key }, undefined)),
    shared,
    warmth,
    env,
    opens,
    news,
    waking,
  } satisfies Harness
})

/** Waits, on the real clock, until `ok` holds: the fake CPP and the database answer in real time. */
const until = Effect.fnUntraced(function* (what: string, ok: () => boolean, pause = 2) {
  const deadline = performance.now() + 5_000
  while (!ok()) {
    if (performance.now() > deadline) return yield* Effect.die(new Error(`never happened: ${what}`))
    yield* TestClock.withLive(Effect.sleep(pause))
  }
})
/**
 * Moves the test clock 100 ms at a time, letting real work run between, until `ok` holds; at most 2 virtual minutes.
 * Each step waits for the connection to be idle, so a call to CPP takes no test time however slowly it is answered.
 */
const ahead = Effect.fnUntraced(function* (h: Harness, what: string, ok: () => boolean) {
  for (let tick = 0; tick < 1_200 && !ok(); tick++) {
    yield* idle(h)
    yield* TestClock.adjust("100 millis")
    yield* TestClock.withLive(Effect.sleep("1 millis"))
  }
  if (!ok()) return yield* Effect.die(new Error(`never happened: ${what}`))
})
/**
 * Until the connection has no chat's work and no read of the wakes queued or under way (`busy`): its calls to CPP are
 * answered and taken in, so moving the test clock on runs no call's timeout out, however slowly CPP answers.
 */
const idle = (h: Harness) => until("the connection idle", () => !Effect.runSync(h.connection.busy()))
/**
 * Moves the test clock on by `ms` as the program lives it, CPP's heartbeat at every `beat` and at the end keeping the
 * stream open: in steps shorter than a call's timeout, each once the connection is idle. A call its timers start within
 * a step is answered before the next, so no jump runs a call's timeout out, however slowly CPP answers.
 */
const elapse = Effect.fnUntraced(function* (h: Harness, ms: number, beat = 20_000) {
  const step = PacerHttp.TIMEOUT_MS / 2
  for (let gone = 0; gone < ms; ) {
    yield* idle(h)
    const next = Math.min(ms, gone + step, (Math.floor(gone / beat) + 1) * beat)
    yield* TestClock.adjust(next - gone)
    gone = next
    if (gone % beat === 0 || gone === ms) yield* heartbeat(h)
  }
  yield* idle(h)
})
/**
 * Lets work already under way finish, where nothing tells its end, as before a look that nothing happened: until the fake
 * CPP owed no answer for 30 turns of the event loop in a row. The program, the fake CPP and the test share that loop, so
 * it's counted in its turns: on a busy machine 30 ms can pass in one, in which no answer got through.
 */
const settle = Effect.fnUntraced(function* (h: Harness) {
  let turns = 0
  yield* until("the fake CPP owes no answer", () => (turns = h.cpp.owed() === 0 ? turns + 1 : 0) >= 30, 1)
})

const status = (h: Harness) => Effect.runSync(h.connection.status())
const seen = (h: Harness, path: string, method = "GET") =>
  h.cpp.seen.filter((item) => item.method === method && item.path === path)
const viewPath = (sessionID: SessionID) => `/pacer/v1/sessions/${PacerSessionID.make(sessionID)}`
/** The chat as the last `pacer.chat.updated` told it. */
const toldChat = (h: Harness, sessionID: SessionID) =>
  h.published
    .flatMap((event) => (event.type === "pacer.chat.updated" ? [(event.data as { chat: Pacer.Chat }).chat] : []))
    .findLast((item) => item.sessionID === sessionID)

/** Sends CPP's heartbeat and waits until the connection heard it, which tells only once the test clock moved on. */
const heartbeat = Effect.fnUntraced(function* (h: Harness) {
  const now = yield* Clock.currentTimeMillis
  h.cpp.heartbeat()
  yield* until("the heartbeat heard", () => status(h).asOf === now)
})

/**
 * Until the connection has taken in all the fake CPP told it so far: a heartbeat sent after it is heard, and what it
 * started is done, a claim's failure noted too.
 */
const taken = Effect.fnUntraced(function* (h: Harness) {
  yield* idle(h)
  yield* TestClock.adjust("1 millis")
  yield* heartbeat(h)
  yield* idle(h)
  yield* settle(h)
})

/** Connects and waits until the pacer is on and the stream is open. */
const online = Effect.fnUntraced(function* (h: Harness) {
  yield* h.connect()
  // What needs attention and the held reviews are read once at connect, beside the stream, each from a fiber of its own:
  // a test counting the requests CPP saw takes its count only once those reads went out too. The stream open as CPP sees it is not yet open
  // as the connection does: the .env sets are handed over once it takes the stream in, and a request before that sees
  // its set handed over again (20 Dec 2026, the busy 5090: three hand-overs where the test counts two).
  yield* until(
    "the pacer is on",
    () =>
      status(h).state === "on" &&
      h.cpp.streams() === 1 &&
      h.opens.count === 1 &&
      seen(h, "/pacer/v1/attention").length === 1 &&
      seen(h, "/pacer/v1/reviews/held").length === 1,
  )
})

const cppModel = { id: Model.ID.make("model-a"), providerID: Provider.ID.make("cliproxypacer") }
const otherModel = { id: Model.ID.make("model-b"), providerID: Provider.ID.make("other") }

/** A step's start and the end of its reply. */
const step = Effect.fnUntraced(function* (h: Harness, sessionID: SessionID, model = cppModel) {
  const assistantMessageID = SessionMessage.ID.create()
  yield* h.bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID,
    agent: Agent.ID.make("build"),
    model,
    started: 0,
  })
  yield* h.bus.publish(SessionEvent.Step.Streamed, { sessionID, assistantMessageID })
  return assistantMessageID
})

/**
 * A TUI showing the chat asks for its view, as at each of its step ends: the held one at once, and one read beside
 * it when that may be out of date. Resolves with the answer once the read it started is held.
 */
const ask = Effect.fnUntraced(function* (h: Harness, sessionID: SessionID) {
  const reads = seen(h, viewPath(sessionID)).length
  const answer = yield* h.connection.chat(sessionID)
  yield* until("the read asked for", () => seen(h, viewPath(sessionID)).length > reads)
  yield* settle(h)
  return answer
})

const chat = (h: Harness, parentID?: SessionID) =>
  Effect.map(
    parentID ? h.sessions.create({ parentID }) : h.sessions.create({ location: h.location }),
    (info) => info.id,
  )

/** A chat from before this run of the service. */
const older = (h: Harness, parentID?: SessionID) =>
  chat(h, parentID).pipe(
    Effect.tap((id) =>
      h.database.db
        .update(SessionTable)
        .set({ time_created: -1 })
        .where(eq(SessionTable.id, id))
        .run()
        .pipe(Effect.orDie),
    ),
  )

/** A view's fields saying CPP gives the chat `minutes` of pings without its own settings (`effective.inherited`). */
const normalIs = (minutes: number): Json => ({
  effective: {
    pings_enabled: true,
    compact_before_cold: false,
    compact_cold_first: false,
    inherited: {
      pings_enabled: true,
      ping_duration_ms: minutes * 60_000,
      ping_interval_ms: 240_000,
      cache_class: "5m",
    },
  },
})

/** The `pings.duration_minutes` the chat's settings were patched with, in order. */
const durations = (h: Harness, sessionID: SessionID) =>
  seen(h, viewPath(sessionID), "PATCH").map((item) => (item.body as Json)["pings.duration_minutes"])

/** The chat's work told CPP (`active`, `inactive`), in order, with the test clock as each arrived. */
const signals = (h: Harness, sessionID: SessionID) =>
  seen(h, `${viewPath(sessionID)}/events`, "POST").flatMap((item) => {
    const type = (item.body as Json).type
    return type === "active" || type === "inactive" ? [{ type, at: item.at }] : []
  })
const activities = (h: Harness, sessionID: SessionID) => signals(h, sessionID).map((item) => item.type)

/** Starts a background job in the real job service, and answers what ends it. */
const background = (h: Harness, jobID: string, recovery: Job.Recovery) =>
  Effect.gen(function* () {
    const end = yield* Deferred.make<string>()
    yield* h.jobs.start({ id: jobID, type: recovery.kind, recovery, run: Deferred.await(end) })
    yield* h.jobs.background(jobID)
    return Deferred.succeed(end, "done").pipe(Effect.andThen(h.jobs.wait({ id: jobID })))
  })

/** Calls of a step of the chat: a call's start, and its end. */
const tools = (h: Harness, sessionID: SessionID, assistantMessageID: SessionMessage.ID) => ({
  call: (id: string, name: string, input: Json) =>
    Effect.gen(function* () {
      yield* h.bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id, name })
      yield* h.bus.publish(SessionEvent.Tool.Called, { sessionID, assistantMessageID, id, input, executed: false })
    }),
  done: (id: string) =>
    h.bus.publish(SessionEvent.Tool.Success, {
      sessionID,
      assistantMessageID,
      id,
      content: [{ type: "text", text: "done" }],
      executed: false,
    }),
})

describe("PacerConnection states", () => {
  it.effect("is not set up without an endpoint, and on once CPP answers", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* settle(h)
      expect(status(h)).toMatchObject({ state: "unset", refused: false })
      expect(h.cpp.seen).toEqual([])
      expect(
        yield* h.connection.update(yield* chat(h), { warming: false }).pipe(
          Effect.flip,
          Effect.map((e) => e.state),
        ),
      ).toBe("unset")

      h.cpp.meters = [meter(h.cpp.time())]
      yield* online(h)
      expect(seen(h, "/pacer/v1/state")).toHaveLength(1)
      expect(h.published.filter((event) => event.type === "pacer.status").map((event) => event.data)).toMatchObject([
        { status: { state: "on", refused: false } },
      ])
      expect(yield* h.connection.accounts()).toMatchObject({ items: [{ alias: "account-a", provider: "prova" }] })
    }),
  )

  it.effect("parks a refused key until the address or the key changes", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.failure = { status: 401, type: "unauthorized" }
      yield* h.connect()
      yield* until("refused", () => status(h).refused)
      expect(status(h)).toMatchObject({ state: "unreachable", refused: true })
      expect(status(h).message).toContain("refused the key (401)")
      const asked = h.cpp.seen.length

      for (let second = 0; second < 120; second++) yield* TestClock.adjust("1 second")
      yield* settle(h)
      expect(h.cpp.seen).toHaveLength(asked)

      h.cpp.failure = undefined
      yield* h.connect("another-key")
      yield* until("on with the new key", () => status(h).state === "on")
      expect(status(h).refused).toBe(false)
    }),
  )

  it.effect("says no pacer for a plain proxy, and connects once a catalog read finds the pacer", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.failure = "plain"
      yield* h.connect()
      yield* until("no pacer", () => status(h).state === "no-pacer")
      const asked = h.cpp.seen.length
      for (let second = 0; second < 120; second++) yield* TestClock.adjust("1 second")
      yield* settle(h)
      // No polling while there is no pacer.
      expect(h.cpp.seen).toHaveLength(asked)

      h.cpp.failure = undefined
      yield* SubscriptionRef.set(h.catalog, catalog(yield* Clock.currentTimeMillis))
      yield* until("on", () => status(h).state === "on")
    }),
  )

  it.effect("leaves no pacer for a catalog read that found the pacer while the failing try was under way", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.failure = "plain"
      h.cpp.holds.add("/pacer/v1/state")
      yield* h.connect()
      yield* until("asked", () => seen(h, "/pacer/v1/state").length === 1)
      // The pacer is back, and a catalog read finds it, before the try's plain 404 comes.
      h.cpp.failure = undefined
      yield* SubscriptionRef.set(h.catalog, catalog(yield* Clock.currentTimeMillis))
      h.cpp.release()
      yield* until("on", () => status(h).state === "on" && h.cpp.streams() === 1)
      expect(seen(h, "/pacer/v1/state")).toHaveLength(2)
      expect(h.published.filter((event) => event.type === "pacer.status").map((event) => event.data)).toMatchObject([
        { status: { state: "no-pacer" } },
        { status: { state: "on" } },
      ])
    }),
  )

  // Compaction asks CPP to write a summary only while the connection is on (spec cliproxypacer-server-summaries), and
  // reads the state through `PacerStatus`: it can't depend on the connection.
  it.effect("keeps compaction's copy of its state: unset, no pacer, on, unreachable", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const shared = () => Effect.runSync(h.shared.get())
      yield* settle(h)
      expect(shared()).toEqual(status(h))
      expect(shared().state).toBe("unset")
      h.cpp.failure = "plain"
      yield* h.connect()
      yield* until("no pacer", () => shared().state === "no-pacer")
      expect(shared()).toEqual(status(h))
      h.cpp.failure = undefined
      yield* SubscriptionRef.set(h.catalog, catalog(yield* Clock.currentTimeMillis))
      yield* until("on", () => shared().state === "on")
      expect(shared()).toEqual(status(h))
      h.cpp.failure = { status: 401, type: "unauthorized" }
      yield* h.connect("another-key")
      yield* until("unreachable", () => shared().state === "unreachable")
      expect(shared()).toEqual(status(h))
      expect(shared().refused).toBe(true)
    }),
  )

  it.effect("is unreachable while CPP's pacer store is not open (503 unavailable), and on once it is", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.failure = { status: 503, type: "unavailable" }
      yield* h.connect()
      yield* until("unreachable", () => status(h).state === "unreachable")
      expect(status(h)).toMatchObject({ state: "unreachable", refused: false })
      // Tried again after the wait, as any unreachable CPP: no catalog read has to find the pacer first.
      h.cpp.failure = undefined
      const asked = seen(h, "/pacer/v1/state").length
      yield* ahead(h, "asked again", () => seen(h, "/pacer/v1/state").length === asked + 1)
      yield* until("on", () => status(h).state === "on")
      expect(
        h.published.some((event) => (event.data as { status?: { state?: string } }).status?.state === "no-pacer"),
      ).toBe(false)
    }),
  )

  it.effect(
    "reconnects after 1 s doubling to 30 s, never before a Retry-After, and stays on through an ended stream",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)

        // The stream ends: the status stays on, and the state is read again a second later.
        h.cpp.end()
        yield* settle(h)
        expect(status(h).state).toBe("on")
        const ended = seen(h, "/pacer/v1/state").length
        yield* TestClock.adjust("999 millis")
        yield* settle(h)
        expect(seen(h, "/pacer/v1/state")).toHaveLength(ended)
        yield* TestClock.adjust("1 millis")
        yield* until("read again", () => seen(h, "/pacer/v1/state").length === ended + 1)
        yield* until("on again", () => h.cpp.streams() === 1)

        // A stream that lasts 30 s is a working connection; when it ends and CPP answers 503 from then on, the tries
        // come 1, 2, 4, 8, 16, 30 and 30 s apart, and the status turns unreachable, as of CPP's last answer.
        for (let second = 1; second <= 31; second++) {
          yield* TestClock.adjust("1 second")
          if (second % 25 === 0) yield* heartbeat(h)
        }
        yield* settle(h)
        h.cpp.failure = { status: 503 }
        const lastContact = status(h).asOf
        const endedAt = yield* Clock.currentTimeMillis
        h.cpp.end()
        yield* settle(h)
        const failing = seen(h, "/pacer/v1/state").length
        // Each wait is stepped to its last millisecond, then past it, and the try awaited on the real clock: the
        // clock never runs ahead of a try a busy machine is slow to send (0.0.137's gate: 300 ms late twice).
        const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]
        for (const [index, wait] of waits.entries()) {
          yield* TestClock.adjust(`${wait - 1} millis`)
          yield* settle(h)
          expect(seen(h, "/pacer/v1/state")).toHaveLength(failing + index)
          yield* TestClock.adjust("1 millis")
          yield* until(`try ${index + 1}`, () => seen(h, "/pacer/v1/state").length === failing + index + 1)
          yield* settle(h)
        }
        yield* until("unreachable", () => status(h).state === "unreachable")
        expect(status(h)).toMatchObject({ state: "unreachable", refused: false })
        expect(status(h).asOf).toBe(lastContact)
        const times = [
          endedAt,
          ...seen(h, "/pacer/v1/state")
            .slice(failing)
            .map((item) => item.at),
        ]
        expect(times.slice(1).map((at, index) => at - times[index])).toEqual(waits)

        // A Retry-After longer than the wait is honoured.
        h.cpp.failure = { status: 503, retryAfter: 45 }
        const count = seen(h, "/pacer/v1/state").length
        yield* ahead(h, "asked once more", () => seen(h, "/pacer/v1/state").length === count + 1)
        const before = seen(h, "/pacer/v1/state")[count].at
        yield* ahead(h, "asked again", () => seen(h, "/pacer/v1/state").length === count + 2)
        expect(seen(h, "/pacer/v1/state")[count + 1].at - before).toBeGreaterThanOrEqual(45_000)

        // CPP is back: on again.
        h.cpp.failure = undefined
        yield* ahead(h, "on again", () => status(h).state === "on")
      }),
  )

  it.effect(
    "reads the state again after its wait when CPP answers 502 with Retry-After 30, and waits the 30 s for a second 502 in a row",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        // pair_forward.rs's 502 of a failed forward: a standby's, with Retry-After: 30.
        const forward = { status: 502, type: "upstream", retryAfter: 30 }
        h.cpp.failure = forward
        // Each answer takes real time, as on a loaded machine: the waits are still measured on the test clock alone.
        h.cpp.answerDelay = 40
        yield* h.connect()
        yield* until("unreachable", () => status(h).state === "unreachable")
        const reads = () => seen(h, "/pacer/v1/state")
        /** Waits for the next read, then sets CPP's answer to the read after it. */
        const then = Effect.fnUntraced(function* (failure: Cpp["failure"]) {
          const count = reads().length
          yield* ahead(h, `read ${count + 1}`, () => reads().length === count + 1)
          h.cpp.failure = failure
        })
        // Two 502s, a 503, two 502s again, then CPP answers.
        yield* then({ status: 503 })
        yield* then(forward)
        yield* then(forward)
        yield* then(undefined)
        yield* ahead(h, "on", () => status(h).state === "on")
        const times = reads().map((item) => item.at)
        const gaps = times.slice(1).map((at, index) => at - times[index])
        expect(gaps).toHaveLength(5)
        // The waits double from 1 s; a first 502 waits only that, a second in a row its 30 s.
        ;[1_000, 30_000, 4_000, 8_000, 30_000].forEach((least, index) => {
          expect(gaps[index]).toBeGreaterThanOrEqual(least)
          expect(gaps[index]).toBeLessThan(least + 300)
        })
      }),
  )

  it.effect(
    "is on once the state answers, while it waits for the stream's headers as long as for a heartbeat, as a proxy may hold them until CPP's first bytes",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.cpp.quiet = true
        yield* h.connect()
        yield* until("the stream asked for", () => h.cpp.streams() === 1)
        // On with the state's answer, before the stream sent a byte.
        yield* until("on", () => status(h).state === "on")
        expect(h.published.filter((event) => event.type === "pacer.status").map((event) => event.data)).toMatchObject([
          { status: { state: "on" } },
        ])
        // CPP's first heartbeat comes 25 s after the stream opened; on all along.
        for (let second = 0; second < 25; second++) {
          yield* TestClock.adjust("1 second")
          expect(status(h).state).toBe("on")
        }
        yield* settle(h)
        // A notice before it is the stream's first bytes: followed as ever.
        h.cpp.notice("request", { keys: [1], at: 1 })
        yield* until("the notice heard", () => seen(h, "/pacer/v1/monitor/requests").length === 1)
        h.cpp.heartbeat()
        yield* settle(h)
        expect(status(h).state).toBe("on")
        expect(seen(h, "/pacer/v1/stream")).toHaveLength(1)
        expect(h.published.filter((event) => event.type === "pacer.status")).toHaveLength(1)
      }),
  )

  it.effect("turns unreachable when the stream never answers after the state did, and on again after", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.quiet = true
      h.cpp.holds.add("/pacer/v1/stream")
      yield* h.connect()
      yield* until("on", () => status(h).state === "on")
      // No headers for 60 s: as gone as a silent stream.
      for (let second = 0; second < 61 && status(h).state === "on"; second++) {
        yield* TestClock.adjust("1 second")
        yield* settle(h)
      }
      yield* until("unreachable", () => status(h).state === "unreachable")
      h.cpp.release()
      h.cpp.quiet = false
      yield* ahead(h, "on again", () => status(h).state === "on" && h.cpp.streams() >= 1)
    }),
  )

  it.effect("tells that the questions waiting for the person changed when CPP says so", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const told = () => h.published.filter((event) => event.type === "pacer.questions.updated").length
      // Once as it connected: the stream replays nothing.
      expect(told()).toBe(1)
      h.cpp.notice("questions", { kind: "questions", at: 1 })
      yield* until("told", () => told() === 2)
    }),
  )

  it.effect("tells that the review list is shown otherwise once its two parts are turned on or off", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const told = () => h.published.filter((event) => event.type === "pacer.reviews.updated").length
      const plain = memoryCatalog(0, false)
      const two = {
        ...plain,
        pacer: { ...plain.pacer!, memory: { ...plain.pacer!.memory!, reviewInTwo: true as const } },
      }
      yield* SubscriptionRef.set(h.catalog, plain)
      yield* settle(h)
      expect(told()).toBe(0)
      yield* SubscriptionRef.set(h.catalog, two)
      yield* until("turned on", () => told() === 1)
      yield* SubscriptionRef.set(h.catalog, { ...two, at: 1 })
      yield* settle(h)
      expect(told()).toBe(1)
      yield* SubscriptionRef.set(h.catalog, plain)
      yield* until("turned off", () => told() === 2)
    }),
  )

  it.effect("connects again when the stream is silent for 60 s", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      // `online` sees the stream open at CPP, maybe before the connection read its first bytes. The silence counts from
      // the last bytes the connection read, so the clock moves on only once it read them: a notice, whose catalog read
      // says so.
      yield* TestClock.adjust("1 second")
      const refreshes = h.refreshes.count
      h.cpp.notice("capabilities", { at: 1 })
      yield* until("the notice read", () => h.refreshes.count === refreshes + 1)
      for (let second = 0; second < 59; second++) yield* TestClock.adjust("1 second")
      yield* settle(h)
      expect(seen(h, "/pacer/v1/stream")).toHaveLength(1)
      expect(h.cpp.streams()).toBe(1)
      // Silent 60 s: the connection hangs up, and reads the state again a second later to connect again.
      yield* TestClock.adjust("1 second")
      yield* until("the silent stream closed", () => h.cpp.streams() === 0)
      const closed = yield* Clock.currentTimeMillis
      yield* ahead(h, "a second stream", () => seen(h, "/pacer/v1/stream").length === 2)
      const again = seen(h, "/pacer/v1/state")[1].at - closed
      expect(again).toBeGreaterThanOrEqual(1_000)
      expect(again).toBeLessThan(1_300)
    }),
  )

  it.effect("sends CPP nothing but the open stream for 10 idle minutes", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      // What needs attention and the held reviews are read once at connect, beside the stream (`online` waited for them).
      const asked = h.cpp.seen.map((item) => item.path)
      expect(asked.toSorted()).toEqual([
        "/pacer/v1/attention",
        "/pacer/v1/reviews/held",
        "/pacer/v1/state",
        "/pacer/v1/stream",
      ])
      for (let second = 1; second <= 600; second++) {
        yield* TestClock.adjust("1 second")
        if (second % 25 === 0) yield* heartbeat(h)
      }
      yield* settle(h)
      expect(h.cpp.seen.map((item) => item.path)).toEqual(asked)
      expect(h.cpp.streams()).toBe(1)
    }),
  )
})

describe("PacerConnection notices", () => {
  it.effect("names the chat and its parent in pacer.requests.updated after a request notice", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const child = yield* chat(h, parent)
      yield* step(h, parent)
      yield* step(h, child)
      yield* until("the subagent's parent is known", () => h.lookups.count >= 2)
      h.cpp.rows = [row(1, { session_ext: PacerSessionID.make(child), subagent: true })]
      h.published.length = 0

      h.cpp.notice("request", { keys: [1], at: 1 })
      yield* until("requests updated", () => h.published.some((event) => event.type === "pacer.requests.updated"))
      yield* settle(h)
      expect(seen(h, "/pacer/v1/monitor/requests").map((item) => item.query.toString())).toEqual([
        "limit=50&from=0&totals=0",
      ])
      expect(h.published.filter((event) => event.type === "pacer.requests.updated").map((event) => event.data)).toEqual(
        [{ sessionID: child }, { sessionID: parent }],
      )

      // The next reads take only what is new.
      h.cpp.rows = [...h.cpp.rows, row(2, { session_ext: PacerSessionID.make(parent) })]
      h.cpp.notice("request", { keys: [1], at: 2 })
      yield* until("read again", () => seen(h, "/pacer/v1/monitor/requests").length === 2)
      expect(seen(h, "/pacer/v1/monitor/requests")[1].query.get("after")).toBe("1")
    }),
  )

  it.effect(
    "tells of a chat's requests CPP recorded before its step was seen here, for the newest 200 such chats",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const parent = yield* chat(h)
        const child = yield* chat(h, parent)
        const early = yield* chat(h)
        yield* step(h, parent)
        yield* until("the parent held", () => h.lookups.count >= 1)
        // A first read, so that the next takes up to 500 new rows.
        h.cpp.notice("request", { keys: [1], at: 1 })
        yield* until("read", () => seen(h, "/pacer/v1/monitor/requests").length === 1)
        yield* settle(h)
        // The subagent's first request reached CPP before its step's start was published here; another client's 200
        // chats come after the early chat's request.
        h.cpp.rows = [
          row(1, { session_ext: PacerSessionID.make(early) }),
          ...Array.from({ length: PacerConnection.UNNAMED }, (_, index) =>
            row(2 + index, { session_ext: `another-client-${index}` }),
          ),
          row(500, { session_ext: PacerSessionID.make(child), subagent: true }),
        ]
        h.published.length = 0
        const told = () =>
          h.published.filter((event) => event.type === "pacer.requests.updated").map((event) => event.data)
        h.cpp.notice("request", { keys: [1], at: 2 })
        yield* until("read again", () => seen(h, "/pacer/v1/monitor/requests").length === 2)
        yield* idle(h)
        yield* settle(h)
        expect(seen(h, "/pacer/v1/monitor/requests")[1].query.get("limit")).toBe("500")
        expect(told()).toEqual([])

        yield* step(h, child)
        yield* until("told", () => told().length === 2)
        expect(told()).toEqual([{ sessionID: child }, { sessionID: parent }])
        // Pushed out by the newer ones.
        yield* step(h, early)
        yield* settle(h)
        expect(told()).toHaveLength(2)
      }),
  )

  it.effect("tells every chat, without a sessionID, when CPP has more new requests than one read takes", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const named = yield* chat(h)
      const missed = yield* chat(h)
      yield* step(h, named)
      yield* step(h, missed)
      yield* until("both chats held", () => h.lookups.count >= 2)
      const told = () =>
        h.published.filter((event) => event.type === "pacer.requests.updated").map((event) => event.data)

      // Fewer than one read takes: the chat is named, and only it.
      h.cpp.rows = [row(1, { session_ext: PacerSessionID.make(named) })]
      h.published.length = 0
      h.cpp.notice("request", { keys: [1], at: 1 })
      yield* until("read", () => seen(h, "/pacer/v1/monitor/requests").length === 1)
      yield* idle(h)
      yield* settle(h)
      expect(told()).toStrictEqual([{ sessionID: named }])

      // 501 new ones, one more than a read takes: the other chat's, the oldest, is past the page read.
      h.cpp.rows = [
        ...h.cpp.rows,
        row(2, { session_ext: PacerSessionID.make(missed) }),
        ...Array.from({ length: 499 }, (_, index) => row(3 + index, { session_ext: `another-client-${index}` })),
        row(502, { session_ext: PacerSessionID.make(named) }),
      ]
      h.published.length = 0
      h.cpp.notice("request", { keys: [1], at: 2 })
      yield* until("read again", () => seen(h, "/pacer/v1/monitor/requests").length === 2)
      yield* idle(h)
      yield* settle(h)
      expect(seen(h, "/pacer/v1/monitor/requests")[1].query.toString()).toBe("after=1&limit=500&from=0&totals=0")
      expect(told()).toStrictEqual([{ sessionID: named }, {}])
    }),
  )

  it.effect("merges a session notice's list into the held views", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { pings: { active: false, pings_left: 0 } }))
      yield* step(h, id)
      yield* ask(h, id)
      h.published.length = 0

      h.cpp.listed = [
        {
          id: uuid,
          session_id: 7,
          warm: true,
          warm_until: h.cpp.time() + 300_000,
          pings: chatView(uuid, h.cpp.time()).pings,
        },
      ]
      h.cpp.notice("session", { keys: [1], at: 1 })
      yield* until("merged", () => h.published.some((event) => event.type === "pacer.chat.updated"))
      expect(seen(h, "/pacer/v1/sessions").map((item) => item.query.get("limit"))).toEqual(["100"])
      const held = yield* h.connection.chat(id)
      expect(held?.pings).toMatchObject({ active: true, left: 3 })
      // One view read, asked for; the notice read only the list.
      expect(seen(h, viewPath(id))).toHaveLength(1)
    }),
  )

  // The owner, 27 Dec 2026: "CPP is just generally very slow". Each service read the list of 100 chats again at every
  // `session` notice, about once a second while any chat of its key worked (task hezvctsznnse).
  it.effect("a session notice that names its chats reads those opened here alone: none at work that no TUI shows", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const ids = [yield* chat(h), yield* chat(h), yield* chat(h), yield* chat(h), yield* chat(h)]
      for (const id of ids) {
        const uuid = PacerSessionID.make(id)
        h.cpp.views.set(uuid, chatView(uuid, h.cpp.time()))
        yield* step(h, id)
        yield* ask(h, id)
        h.execution.active.add(id)
      }
      const reads = () =>
        seen(h, "/pacer/v1/sessions").length + ids.reduce((all, id) => all + seen(h, viewPath(id)).length, 0)
      const notice = (named: SessionID[]) =>
        h.cpp.notice("session", {
          keys: [1],
          sessions: named.map((id) => ({ key: 1, session: PacerSessionID.make(id) })),
          at: 1,
        })
      const halfMinute = Effect.fnUntraced(function* () {
        const from = reads()
        for (let second = 0; second < 30; second++) {
          notice([ids[second % ids.length]!])
          yield* settle(h)
        }
        return reads() - from
      })
      expect(yield* halfMinute()).toBe(0)
      // One shown: its changes alone are read, by its view, as they come.
      h.shown.add(ids[0]!)
      expect(yield* halfMinute()).toBe(6)
      expect(seen(h, "/pacer/v1/sessions")).toHaveLength(0)
      // Another chat's end of work: what was passed over is read once, for the warmth its next step goes by.
      const [first, second] = [seen(h, viewPath(ids[1]!)).length, seen(h, viewPath(ids[2]!)).length]
      h.execution.active.delete(ids[1]!)
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: ids[1]! })
      yield* until("read at its end", () => seen(h, viewPath(ids[1]!)).length === first + 1)
      yield* settle(h)
      expect(seen(h, viewPath(ids[1]!))).toHaveLength(first + 1)
      expect(seen(h, viewPath(ids[2]!))).toHaveLength(second)
      // At rest, its pings are read as they go, shown or not; a chat never opened here isn't.
      notice([ids[1]!, yield* chat(h)])
      yield* until("read at rest", () => seen(h, viewPath(ids[1]!)).length === first + 2)
      expect(seen(h, "/pacer/v1/sessions")).toHaveLength(0)
    }),
  )

  // Agents' colours (workspace spec agent-badges, 3.3): each view and list item names its chat's agent's badge.
  it.effect("gives the badges the views and the list it reads name, reading no view for them", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* SubscriptionRef.set(h.catalog, memoryCatalog(0, false, true))
      yield* online(h)
      const id = yield* chat(h)
      const other = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      const scheme = { hue: 240, level: 1, opposite: false, background: "#00537c", subject: "#cce9ff" }
      const badged = { agent_identity: "k3m9x2v7p0qa", agent_badge: { scheme } }
      h.cpp.views.set(uuid, { ...chatView(uuid, h.cpp.time(), { pings: { active: false, pings_left: 0 } }), ...badged })
      yield* step(h, id)
      yield* ask(h, id)
      h.published.length = 0
      // The held chat last, its pings moved: its view's update comes once both items were read.
      h.cpp.listed = [
        { id: PacerSessionID.make(other), session_id: 8, agent_identity: null, agent_badge: null },
        {
          id: uuid,
          session_id: 7,
          warm: true,
          warm_until: h.cpp.time() + 300_000,
          pings: chatView(uuid, h.cpp.time()).pings,
          ...badged,
        },
      ]
      h.cpp.notice("session", { keys: [1], at: 1 })
      yield* until("merged", () => h.published.some((event) => event.type === "pacer.chat.updated"))
      expect(yield* h.badges.get([id, other])).toEqual({
        items: [
          { sessionID: id, badge: { background: "#00537c", hue: 240 } },
          { sessionID: other, badge: null },
        ],
      })
      // The view was read once, asked for; the other chat's not at all.
      expect(seen(h, viewPath(id))).toHaveLength(1)
      expect(seen(h, viewPath(other))).toHaveLength(0)
    }),
  )

  // The owner's moved chat, 2026-12-04 (spec agent-badges, section 7): CPP gives a chat its identity at its first request
  // in a project, after openforge held it as without one, and tells the key with a `session` notice.
  it.effect(
    "a chat held as without an identity takes the badge the next session notice's list names, and it is told",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* SubscriptionRef.set(h.catalog, memoryCatalog(0, false, true))
        yield* online(h)
        const id = yield* chat(h)
        const uuid = PacerSessionID.make(id)
        h.cpp.views.set(uuid, {
          ...chatView(uuid, h.cpp.time(), { pings: { active: false, pings_left: 0 } }),
          agent_identity: null,
          agent_badge: null,
        })
        yield* step(h, id)
        yield* ask(h, id)
        expect(yield* h.badges.get([id])).toEqual({ items: [{ sessionID: id, badge: null }] })
        h.published.length = 0
        const scheme = { hue: 150, level: 1, opposite: false, background: "#2f8a52", subject: "#e6ffef" }
        h.cpp.listed = [
          {
            id: uuid,
            session_id: 7,
            warm: true,
            warm_until: h.cpp.time() + 300_000,
            pings: chatView(uuid, h.cpp.time()).pings,
            agent_identity: "k3m9x2v7p0qa",
            agent_badge: { scheme },
          },
        ]
        h.cpp.notice("session", { keys: [1], at: 1 })
        yield* until("told", () => h.published.some((event) => event.type === "pacer.badge.updated"))
        const badge = { background: "#2f8a52", hue: 150 }
        expect(h.published.filter((event) => event.type === "pacer.badge.updated").map((event) => event.data)).toEqual([
          { sessionID: id, badge },
        ])
        expect(yield* h.badges.get([id])).toEqual({ items: [{ sessionID: id, badge }] })
        // The list named it: no view read for it.
        expect(seen(h, viewPath(id))).toHaveLength(1)
      }),
  )

  it.effect("a notice that names a chat without a badge has its view read for it once, at work or never opened", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* SubscriptionRef.set(h.catalog, memoryCatalog(0, false, true))
      yield* online(h)
      // One at work that no TUI shows, one a TUI only lists, and one no TUI asked about.
      const [working, listed, unasked] = [yield* chat(h), yield* chat(h), yield* chat(h)]
      const view = (id: SessionID, fields: Record<string, unknown>) => {
        const uuid = PacerSessionID.make(id)
        h.cpp.views.set(uuid, { ...chatView(uuid, h.cpp.time()), agent_identity: null, agent_badge: null, ...fields })
      }
      for (const id of [working, listed, unasked]) view(id, {})
      yield* step(h, working)
      yield* ask(h, working)
      h.execution.active.add(working)
      const held = () => h.badges.get([working, listed])
      yield* held()
      yield* until("asked about", () => seen(h, viewPath(listed)).length === 1)
      const none = [working, listed].map((sessionID) => ({ sessionID, badge: null }))
      yield* settle(h)
      expect(yield* held()).toEqual({ items: none })
      const scheme = { hue: 150, level: 1, opposite: false, background: "#2f8a52", subject: "#e6ffef" }
      for (const id of [working, listed, unasked]) view(id, { agent_identity: "k3m9x2v7p0qa", agent_badge: { scheme } })
      const from = [working, listed].map((id) => seen(h, viewPath(id)).length)
      h.published.length = 0
      const notice = () =>
        h.cpp.notice("session", {
          keys: [1],
          sessions: [working, listed, unasked].map((id) => ({ key: 1, session: PacerSessionID.make(id) })),
          at: 1,
        })
      notice()
      const told = () => h.published.filter((event) => event.type === "pacer.badge.updated")
      yield* until("both told", () => told().length === 2)
      const badge = { background: "#2f8a52", hue: 150 }
      expect(yield* held()).toEqual({ items: [working, listed].map((sessionID) => ({ sessionID, badge })) })
      // Known now: the next notice reads nothing.
      notice()
      yield* settle(h)
      expect([working, listed].map((id) => seen(h, viewPath(id)).length)).toEqual(from.map((reads) => reads + 1))
      expect(seen(h, viewPath(unasked))).toHaveLength(0)
      expect(seen(h, "/pacer/v1/sessions")).toHaveLength(0)
    }),
  )

  // Found live on 2026-11-08 (run/evidence/cpp-usage-meters/live-2): a chat switched to another model without a step
  // kept its old model's next use, and the Usage section showed that provider's accounts as where it moves.
  it.effect("drops a merged view's next use and forced move when the list names another model or account", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      const moves = {
        next_use: { credential: "auth-b", reason: "cold_move" },
        force_use: { credential: "auth-c", when: "soon" },
      }
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), moves))
      yield* step(h, id)
      yield* ask(h, id)
      expect(toldChat(h, id)).toMatchObject({
        model: "model-a",
        nextUse: { account: "auth-b" },
        forceUse: { when: "soon" },
      })
      const listed = (fields: Record<string, unknown>) => {
        h.cpp.listed = [
          {
            id: uuid,
            session_id: 7,
            warm: true,
            warm_until: h.cpp.time() + 300_000,
            pings: chatView(uuid, h.cpp.time()).pings,
            ...fields,
          },
        ]
        h.published.length = 0
        h.cpp.notice("session", { keys: [1], at: 1 })
      }
      // The same model and account: the moves stand, and nothing is read.
      listed({ model: "model-a", account: "auth-a", warm_until: h.cpp.time() + 360_000 })
      yield* until("merged", () => h.published.some((event) => event.type === "pacer.chat.updated"))
      expect(yield* h.connection.chat(id)).toMatchObject({ nextUse: { account: "auth-b" }, forceUse: { when: "soon" } })
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(1)
      // Another model: they were the old model's; the view is read again when asked.
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { model: "model-c" }))
      listed({ model: "model-c" })
      yield* until("merged", () => h.published.some((event) => event.type === "pacer.chat.updated"))
      const switched = toldChat(h, id)
      expect(switched?.model).toBe("model-c")
      expect(switched?.nextUse).toBeUndefined()
      expect(switched?.forceUse).toBeUndefined()
      yield* ask(h, id)
      expect(seen(h, viewPath(id))).toHaveLength(2)
      // Another account, the same for it.
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { model: "model-c", ...moves }))
      yield* step(h, id)
      yield* ask(h, id)
      expect(toldChat(h, id)?.nextUse).toBeDefined()
      listed({ model: "model-c", account: "auth-d" })
      yield* until("merged", () => h.published.some((event) => event.type === "pacer.chat.updated"))
      expect(toldChat(h, id)?.nextUse).toBeUndefined()
      expect(toldChat(h, id)?.forceUse).toBeUndefined()
    }),
  )

  it.effect(
    "marks a listed chat's view stale when its requests moved, read once when asked however often listed, never for an older list",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const now = h.cpp.time()
        const ids = [yield* chat(h), yield* chat(h)]
        const [first, second] = ids.map((id) => PacerSessionID.make(id))
        const planned = (uuid: string, requests: number) =>
          chatView(uuid, now, {
            requests,
            last_at: now + requests,
            warming: {
              cold: false,
              size_tokens: 80_000,
              threshold: 70_000,
              compact_at: now + 30_000,
              compact_reason: "before-cold",
            },
          })
        h.cpp.views.set(first, planned(first, 5))
        h.cpp.views.set(second, planned(second, 5))
        for (const id of ids) yield* step(h, id)
        for (const id of ids) yield* ask(h, id)
        expect(ids.every((id) => toldChat(h, id)?.compactAt !== undefined)).toBe(true)
        const listed = (uuid: string, requests: number) => ({
          id: uuid,
          session_id: 7,
          requests,
          last_at: now + requests,
          generation: 1,
          warm: true,
          warm_until: now + 300_000,
          pings: chatView(uuid, now).pings,
        })
        // CPP compacted the first chat: a request of its own, and nothing planned after it. The list can't say so.
        h.cpp.views.set(first, chatView(first, now, { requests: 6, last_at: now + 6 }))
        h.cpp.listed = [listed(first, 6), listed(second, 5)]
        h.published.length = 0
        h.cpp.notice("session", { keys: [1], at: 1 })
        yield* until("listed", () => seen(h, "/pacer/v1/sessions").length === 1)
        // Listed again before anyone asks: still nothing read.
        h.cpp.notice("session", { keys: [1], at: 2 })
        yield* until("listed twice", () => seen(h, "/pacer/v1/sessions").length === 2)
        yield* settle(h)
        expect(ids.map((id) => seen(h, viewPath(id)).length)).toEqual([1, 1])
        // Asked for, the first is answered as held, then read once, however often asked.
        expect((yield* h.connection.chat(ids[0]))?.compactAt).toBeDefined()
        yield* h.connection.chat(ids[0])
        yield* until("read again", () => seen(h, viewPath(ids[0])).length === 2)
        yield* until("told", () => toldChat(h, ids[0]) !== undefined && toldChat(h, ids[0])?.compactAt === undefined)
        yield* h.connection.chat(ids[0])
        yield* settle(h)
        expect(seen(h, viewPath(ids[0]))).toHaveLength(2)
        expect((yield* h.connection.chat(ids[0]))?.compactAt).toBeUndefined()
        // The second, listed as it was read, is neither read again nor told.
        expect((yield* h.connection.chat(ids[1]))?.compactAt).toBeDefined()
        yield* settle(h)
        expect(seen(h, viewPath(ids[1]))).toHaveLength(1)
        expect(toldChat(h, ids[1])).toBeUndefined()

        // A list read before the view held now: nothing merged, nothing read.
        h.cpp.listed = [{ ...listed(first, 4), warm: false }]
        h.published.length = 0
        h.cpp.notice("session", { keys: [1], at: 3 })
        yield* until("listed three times", () => seen(h, "/pacer/v1/sessions").length === 3)
        yield* settle(h)
        expect(h.published.filter((event) => event.type === "pacer.chat.updated")).toEqual([])
        expect(seen(h, viewPath(ids[0]))).toHaveLength(2)
        expect((yield* h.connection.chat(ids[0]))?.warm).toBe(true)
      }),
  )

  it.effect("reads a held chat's view again when asked, once CPP's list of the chats leaves it out", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const ids = [yield* chat(h), yield* chat(h)]
      const [first, second] = ids.map((id) => PacerSessionID.make(id))
      for (const uuid of [first, second]) h.cpp.views.set(uuid, chatView(uuid, h.cpp.time()))
      for (const id of ids) yield* step(h, id)
      for (const id of ids) yield* ask(h, id)

      // CPP lists only the newest chats, with no page after: the other one may have changed as any.
      h.cpp.listed = [{ id: first, session_id: 7, warm: true, warm_until: h.cpp.time() + 300_000 }]
      h.cpp.notice("session", { keys: [1], at: 1 })
      yield* until("listed", () => seen(h, "/pacer/v1/sessions").length === 1)
      yield* settle(h)
      h.cpp.views.set(second, chatView(second, h.cpp.time(), { warm: false, warm_until: null }))
      expect((yield* h.connection.chat(ids[1]))?.warm).toBe(true)
      yield* until("read again", () => seen(h, viewPath(ids[1])).length === 2)
      yield* until("told", () => toldChat(h, ids[1])?.warm === false)
      // The listed one is as listed.
      yield* h.connection.chat(ids[0])
      yield* settle(h)
      expect(seen(h, viewPath(ids[0]))).toHaveLength(1)
    }),
  )

  it.effect(
    "checks every chat CPP has on a compact notice for many, past a full list, and only the listed ones else",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const now = h.cpp.time()
        const id = yield* chat(h)
        const uuid = PacerSessionID.make(id)
        h.cpp.views.set(uuid, chatView(uuid, now))
        yield* step(h, id)
        yield* ask(h, id)
        const plan = {
          cold: false,
          size_tokens: 80_000,
          threshold: 70_000,
          compact_at: now + 30_000,
          compact_reason: "before-cold",
        }
        h.cpp.views.set(uuid, chatView(uuid, now, { warming: plan }))
        const newer = (count: number) =>
          Array.from({ length: count }, (_, index) => ({
            id: `00000000-0000-5000-8000-${String(index).padStart(12, "0")}`,
            session_id: 100 + index,
            warm: true,
          }))

        // A list of the newest chats as long as CPP lists: more are active, the oldest left out.
        h.cpp.listed = newer(PacerConnection.LISTED)
        const woken = h.execution.woken.length
        h.cpp.notice("compact", { sessions: [], many: true, at: 1 })
        yield* until("compacted", () => h.execution.woken.slice(woken).includes(id))
        expect(seen(h, viewPath(id))).toHaveLength(2)
        expect((yield* h.sessions.inbox(id)).map((item) => item.type)).toEqual(["compaction"])

        // A shorter list is every active chat: one it leaves out is not active, and not read.
        h.cpp.listed = newer(3)
        h.cpp.notice("compact", { sessions: [], many: true, at: 2 })
        yield* until("listed again", () => seen(h, "/pacer/v1/sessions").length === 2)
        yield* settle(h)
        expect(seen(h, viewPath(id))).toHaveLength(2)
      }),
  )

  it.effect(
    "checks chats this run has not seen on a compact notice for many: the listed ones, or all past a full list",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const now = h.cpp.time()
        const plan = {
          cold: false,
          size_tokens: 80_000,
          threshold: 70_000,
          compact_at: now + 30_000,
          compact_reason: "before-cold",
        }
        const [listed, left, foreign] = yield* Effect.forEach([0, 1, 2], () =>
          Effect.map(h.sessions.create({ location: h.location, model: cppModel }), (info) => info.id),
        )
        for (const id of [listed, left])
          h.cpp.views.set(PacerSessionID.make(id), chatView(PacerSessionID.make(id), now, { warming: plan }))
        yield* online(h)
        const others = Array.from({ length: PacerConnection.LISTED }, (_, index) => ({
          id: `00000000-0000-5000-8000-${String(index).padStart(12, "0")}`,
          session_id: 100 + index,
          warm: true,
        }))
        h.cpp.listed = [{ id: PacerSessionID.make(listed), session_id: 7, warm: true }, ...others.slice(0, 2)]
        h.cpp.notice("compact", { sessions: [], many: true, at: 1 })
        yield* until("the listed one compacted", () => h.execution.woken.includes(listed))
        yield* idle(h)
        expect(seen(h, viewPath(left))).toEqual([])

        h.cpp.listed = others
        for (const at of [2, 3]) {
          h.cpp.notice("compact", { sessions: [], many: true, at })
          yield* until("the one left out compacted", () => h.execution.woken.includes(left))
          yield* idle(h)
          yield* settle(h)
        }
        // The sessions were looked through for the short list and the first full one, not for the second.
        expect(h.lists.count).toBe(2)
        // One CPP doesn't know is asked for once, and never compacted.
        expect(seen(h, viewPath(foreign))).toHaveLength(1)
        expect(h.execution.woken).not.toContain(foreign)
      }),
  )

  it.effect("drops compacts at as openforge compacts the chat, at once, and reads its view again when asked", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const now = h.cpp.time()
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      const plan = { cold: false, size_tokens: 80_000, threshold: 70_000, compact_at: now + 30_000 }
      h.cpp.views.set(uuid, chatView(uuid, now, { warming: { ...plan, compact_reason: "before-cold" } }))
      yield* step(h, id)
      yield* ask(h, id)
      expect(toldChat(h, id)?.compactAt).toBeDefined()
      const compaction = (model: typeof cppModel) =>
        Effect.gen(function* () {
          yield* h.bus.publish(SessionEvent.Compaction.Started, { sessionID: id, reason: "auto" })
          yield* h.bus.publish(SessionEvent.Compaction.Ended, { sessionID: id, reason: "auto", model, text: "summary" })
        })
      const cleared = () => toldChat(h, id) !== undefined && toldChat(h, id)?.compactAt === undefined

      // Through CPP: "compacts at" goes without asking CPP, whose view is read when asked for, slow to answer.
      h.cpp.views.set(uuid, chatView(uuid, now))
      h.published.length = 0
      const reads = seen(h, viewPath(id)).length
      yield* compaction(cppModel)
      yield* until("cleared", cleared)
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(reads)
      h.cpp.holds.add(viewPath(id))
      expect((yield* h.connection.chat(id))?.compactAt).toBeUndefined()
      yield* until("read asked", () => seen(h, viewPath(id)).length === reads + 1 && h.cpp.inflight.now === 1)
      h.cpp.release()
      yield* settle(h)
      expect((yield* h.connection.chat(id))?.compactAt).toBeUndefined()

      // Through another provider: told to CPP, with "compacts at" gone at once too; read when asked for.
      h.cpp.views.set(uuid, chatView(uuid, now, { warming: { ...plan, compact_reason: "cold" } }))
      yield* step(h, id)
      yield* ask(h, id)
      expect(toldChat(h, id)?.compactAt).toBeDefined()
      h.cpp.views.set(uuid, chatView(uuid, now))
      h.published.length = 0
      const before = seen(h, viewPath(id)).length
      yield* compaction(otherModel)
      yield* until("cleared again", cleared)
      yield* until("told", () => seen(h, `${viewPath(id)}/events`, "POST").length === 1)
      expect(seen(h, `${viewPath(id)}/events`, "POST").map((item) => item.body)).toEqual([{ type: "compacted" }])
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(before)
      yield* ask(h, id)
      expect(seen(h, viewPath(id))).toHaveLength(before + 1)
      expect((yield* h.connection.chat(id))?.compactAt).toBeUndefined()
    }),
  )

  it.effect("reads the meters at most every 10 s, and asks the catalog again on prices and capabilities", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.meters = [meter(h.cpp.time())]
      yield* online(h)
      h.cpp.meters = [meter(h.cpp.time(), { label: "account-c" })]
      h.cpp.notice("reading", { at: 1 })
      const updates = () => h.published.filter((event) => event.type === "pacer.accounts.updated").length
      // Held (after the state's at connect): the 10 s rest starts now.
      yield* until("read", () => updates() === 2)
      yield* settle(h)
      expect(seen(h, "/pacer/v1/meters")).toHaveLength(1)
      for (let notice = 0; notice < 5; notice++) {
        h.cpp.notice("reading", { at: 2 })
        yield* TestClock.adjust("1 second")
        yield* taken(h)
      }
      expect(seen(h, "/pacer/v1/meters")).toHaveLength(1)
      yield* TestClock.adjust("5 seconds")
      yield* until("read once more", () => seen(h, "/pacer/v1/meters").length === 2)
      yield* TestClock.adjust("20 seconds")
      yield* settle(h)
      expect(seen(h, "/pacer/v1/meters")).toHaveLength(2)
      expect(h.published.filter((event) => event.type === "pacer.accounts.updated")).toHaveLength(2)

      const before = h.refreshes.count
      h.cpp.notice("capabilities", { at: 4 })
      yield* until("capabilities", () => h.refreshes.count === before + 1)
      h.cpp.notice("price", { at: 5 })
      yield* until("price", () => h.refreshes.count === before + 2)

      h.cpp.notice("resync", { at: 6 })
      yield* until("everything", () => seen(h, "/pacer/v1/state").length === 2 && h.refreshes.count === before + 3)
      yield* until("the requests too", () => seen(h, "/pacer/v1/monitor/requests").length === 1)
    }),
  )

  it.effect(
    "reads what needs attention at connect and on its notice, tells what is new; a key not allowed is asked again only after a capabilities notice",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const asked = () => seen(h, "/pacer/v1/attention").length
        const raised = () => h.published.filter((event) => event.type === "pacer.attention.raised")
        yield* online(h)
        yield* until("asked at connect", () => asked() === 1)
        // Refused: no notice of it reads it again, until the owner may have allowed it.
        h.cpp.notice("attention", { at: 1 })
        yield* settle(h)
        expect(asked()).toBe(1)
        h.cpp.attention = [
          {
            id: "noready:claude",
            tone: "bad",
            what: "Claude: no account ready",
            fix: "Accounts",
            page: "providers",
            params: { f: "provider:claude" },
          },
        ]
        h.cpp.notice("settings", { at: 2 })
        yield* settle(h)
        expect(asked()).toBe(1)
        // The owner turned it on for the key: CPP tells its streams `capabilities`.
        h.cpp.notice("capabilities", { at: 2 })
        yield* until("asked after capabilities", () => asked() === 2)
        yield* settle(h)
        // The first list from this CPP and key tells nothing.
        expect(raised()).toHaveLength(0)
        h.cpp.attention = [
          ...h.cpp.attention,
          { id: "store", tone: "bad", what: "The store fails to write", fix: "Storage", page: "server" },
        ]
        h.cpp.notice("attention", { at: 3 })
        yield* until("asked on its notice", () => asked() === 3)
        yield* until("told", () => raised().length === 1)
        expect(raised()[0]?.data).toMatchObject({
          title: "CLIProxyPacer",
          message: "The store fails to write",
          link: `${h.cpp.origin}/management.html#/server`,
          items: [{ id: "store", tone: "bad", what: "The store fails to write" }],
        })
      }),
  )

  it.effect("tells that the person's held reviews changed, and nothing at a notice that changed none of them", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const asked = () => seen(h, "/pacer/v1/reviews/held").length
      const told = () => h.published.filter((event) => event.type === "pacer.reviews.updated").length
      const held = (on: boolean, why?: string) => ({
        on,
        count: 1,
        items: [
          {
            project: { id: "proj_1", name: "Project" },
            task: { id: "one", title: "one" },
            since: 1,
            items: 1,
            waiting: 0,
            held: { at: 1, verdict: "pass", passed: 1, denied: 0, dismissed: 0, why: why ?? null },
          },
        ],
      })
      h.cpp.held = held(true)
      yield* online(h)
      yield* until("as it connected", () => told() === 1)
      h.cpp.notice("reviews", { at: 1 })
      yield* until("asked again", () => asked() === 2)
      yield* taken(h)
      expect(told()).toBe(1)
      h.cpp.held = held(true, "A newer round came after you answered.")
      h.cpp.notice("reviews", { at: 2 })
      yield* until("one stayed", () => told() === 2)
      h.cpp.held = held(false, "A newer round came after you answered.")
      h.cpp.notice("reviews", { at: 3 })
      yield* until("turned off", () => told() === 3)
    }),
  )

  it.effect("a CPP that holds no reviews is asked once for them and told of never", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      yield* until("asked at connect", () => seen(h, "/pacer/v1/reviews/held").length === 1)
      yield* taken(h)
      h.cpp.notice("reviews", { at: 1 })
      yield* taken(h)
      expect(seen(h, "/pacer/v1/reviews/held")).toHaveLength(1)
      expect(h.published.filter((event) => event.type === "pacer.reviews.updated")).toEqual([])
      expect(status(h).state).toBe("on")
    }),
  )

  it.effect("reads the reviews that wait only while a phone is registered, and tells each new round once", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const asked = () => seen(h, "/pacer/v1/reviews").length
      const review = (task: string) => ({
        project: { id: "proj_1", name: "Project" },
        task: { id: task, title: task },
        round: 1,
        items: 2,
        waiting: 2,
        first_item: 1,
        since: 1,
      })
      h.cpp.reviews = [review("one")]
      yield* online(h)
      h.cpp.notice("reviews", { at: 1 })
      yield* taken(h)
      expect(asked()).toBe(0)
      // The first list after a phone registers tells nothing: what waits is no news.
      h.phones.registered = true
      yield* h.bus.publish(Push.Event.Updated, {}, { global: true })
      yield* until("asked for the phone", () => asked() === 1)
      yield* taken(h)
      expect(h.reviews).toEqual([])
      h.cpp.reviews = [review("one"), review("two")]
      h.cpp.notice("reviews", { at: 2 })
      yield* until("told", () => h.reviews.length === 1)
      h.cpp.notice("reviews", { at: 3 })
      yield* until("asked again", () => asked() === 3)
      yield* taken(h)
      expect(h.reviews).toEqual(["review/two/round-1"])
    }),
  )

  it.effect("a CPP without the reviews' route is asked once and changes nothing", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.phones.registered = true
      yield* online(h)
      yield* until("asked at connect", () => seen(h, "/pacer/v1/reviews").length === 1)
      yield* taken(h)
      h.cpp.notice("reviews", { at: 1 })
      yield* taken(h)
      expect(seen(h, "/pacer/v1/reviews")).toHaveLength(1)
      expect(h.reviews).toEqual([])
      expect(status(h).state).toBe("on")
    }),
  )

  it.effect(
    "relays CPP's ready notices as pacer.logins.ready after reading the models again, merged while a read runs",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const reads = h.cpp.seen.length
        const before = h.refreshes.count
        const ready = () => h.published.filter((event) => event.type === "pacer.logins.ready")
        h.refreshes.hold = yield* Deferred.make<void>()
        h.cpp.notice("ready", { providers: ["claude"], models: ["claude-opus-5-5"], at: 1 })
        yield* until("the models read", () => h.refreshes.count === before + 1)
        yield* settle(h)
        // Told only once the catalog is read again: a server before 2026-11-19 left a resting login's model out of it.
        expect(ready()).toHaveLength(0)
        h.cpp.notice("ready", { providers: ["claude"], models: ["claude-haiku-5-5"], at: 2 })
        yield* TestClock.adjust("1 second")
        h.cpp.notice("ready", { providers: ["codex"], at: 3 })
        yield* TestClock.adjust("1 millis")
        yield* heartbeat(h)
        yield* settle(h)
        const hold = h.refreshes.hold
        h.refreshes.hold = undefined
        yield* Deferred.succeed(hold, undefined)
        yield* until("both told", () => ready().length === 2)
        expect(ready()[0]?.data).toEqual({ providers: ["claude"], models: ["claude-opus-5-5"] })
        // The two that came during the read: one more read, one event, any model as the second named none.
        expect(ready()[1]?.data).toEqual({ providers: ["claude", "codex"], models: [] })
        expect(h.refreshes.count).toBe(before + 2)
        yield* settle(h)
        expect(ready()).toHaveLength(2)
        expect(h.cpp.seen.length).toBe(reads)
      }),
  )
})

describe("PacerConnection chats", () => {
  it.effect("names the next and the forced account as the accounts do, never by an auth_index the meters name", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.meters = [meter(h.cpp.time())]
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      // CPP names a credential without a label of its own by its auth_index, which the meters may name; else by the
      // alias its meters carry.
      h.cpp.views.set(
        uuid,
        chatView(uuid, h.cpp.time(), {
          next_use: { credential: "auth-a", reason: "cold_move", window_values: [] },
          force_use: { credential: "account-b", when: "now", window_values: [] },
        }),
      )
      yield* step(h, id)
      yield* ask(h, id)
      expect(yield* h.connection.chat(id)).toMatchObject({
        account: "account-a",
        nextUse: { account: "account-a", reason: "cold_move" },
        forceUse: { account: "account-b", when: "now" },
      })
    }),
  )

  it.effect("reads a chat's view when asked after its step, beside the answer, and corrects CPP's times by Date", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* TestClock.setTime(1_800_000_000_000)
      // CPP's clock runs two minutes ahead.
      h.cpp.offset = 120_000
      h.cpp.meters = [meter(h.cpp.time())]
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      const warmUntil = h.cpp.time() + 300_000
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { warm_until: warmUntil }))

      // A step reads nothing; asked for, the chat is answered at once, as nothing is held yet, and read beside it.
      yield* step(h, id)
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(0)
      expect(yield* h.connection.chat(id)).toBeUndefined()
      yield* until("read", () => h.published.some((event) => event.type === "pacer.chat.updated"))
      expect(seen(h, viewPath(id))).toHaveLength(1)
      const held = yield* h.connection.chat(id)
      expect(held).toMatchObject({
        sessionID: id,
        account: "account-a",
        warm: true,
        nextUse: { account: "account-b", reason: "cold_move" },
        switches: { warming: true, compactBeforeCold: false },
      })
      // Every answer came at the same moment, so `Date` says CPP's clock to within its second: the middle of it.
      expect(Math.abs(held!.warmUntil! - (warmUntil - 120_000))).toBeLessThanOrEqual(500)
      expect(held!.coldAt).toBe(held!.warmUntil! + 3 * 240_000)
      // A step reads the chat's warmth from the view held, as it was read (`PacerWarmth`).
      expect(yield* h.warmth.get(id)).toEqual({
        warm: true,
        warmUntil: held!.warmUntil!,
        coldAt: held!.coldAt!,
        asOf: held!.asOf,
      })
      expect(seen(h, viewPath(id))).toHaveLength(1)
      const accounts = yield* h.connection.accounts()
      expect(accounts?.items[0].windows[0]).toMatchObject({ label: "5h", left: 62, stale: false })
      const resetsAt = h.cpp.time() - 120_000 + 4_800_000
      expect(Math.abs(accounts!.items[0].windows[0].resetsAt! - resetsAt)).toBeLessThanOrEqual(500)
    }),
  )

  it.effect(
    "narrows CPP's clock by answers in different seconds, keeps it across a reconnect, starts over on a jump",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const offset = 120_000
        // CPP's clock reads .900 of a second, two minutes ahead.
        yield* TestClock.setTime(1_800_000_000_900)
        h.cpp.offset = offset
        yield* online(h)
        // The state's and the stream's `Date`: CPP's clock minus this one lies in [offset - 900, offset + 100].
        const id = yield* chat(h)
        const uuid = PacerSessionID.make(id)
        const warmUntil = h.cpp.time() + 300_000
        h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { warm_until: warmUntil }))
        // The view's at .000 of the next second: in [offset, offset + 1000]; together, [offset, offset + 100].
        yield* TestClock.adjust("100 millis")
        yield* step(h, id)
        yield* ask(h, id)
        const shown = (yield* h.connection.chat(id))!.warmUntil!
        expect(shown).toBeGreaterThanOrEqual(warmUntil - offset - 100)
        expect(shown).toBeLessThanOrEqual(warmUntil - offset)

        // CPP's stream ends at .900; the reconnect a second later answers at .900 too, which alone would say a second
        // less. The times shown stay where they were.
        yield* TestClock.adjust("900 millis")
        h.cpp.end()
        yield* settle(h)
        yield* TestClock.adjust("1 second")
        yield* until("connected again", () => seen(h, "/pacer/v1/state").length === 2 && h.cpp.streams() === 1)
        expect((yield* h.connection.chat(id))?.warmUntil).toBe(shown)
        yield* until("read again after the reconnect", () => seen(h, viewPath(id)).length === 2)
        yield* settle(h)
        expect((yield* h.connection.chat(id))?.warmUntil).toBe(shown)

        // CPP's clock jumps a minute ahead: the next answer doesn't meet the bounds held, which start over from it.
        h.cpp.offset = offset + 60_000
        yield* step(h, id)
        yield* h.connection.chat(id)
        yield* until("read after the jump", () => seen(h, viewPath(id)).length === 3)
        yield* until("moved", () => toldChat(h, id)?.warmUntil !== shown)
        const jumped = (yield* h.connection.chat(id))!.warmUntil!
        expect(Math.abs(jumped - (warmUntil - offset - 60_000))).toBeLessThanOrEqual(1_000)
      }),
  )

  it.effect("costs a chat CPP doesn't know one lookup per event: no read, no store read", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const ids = yield* Effect.forEach(Array.from({ length: 50 }), () => chat(h))
      const lookups = h.lookups.count
      const asked = h.cpp.seen.length
      for (const id of ids) {
        const assistantMessageID = yield* step(h, id, otherModel)
        yield* h.bus.publish(SessionEvent.Tool.Input.Started, {
          sessionID: id,
          assistantMessageID,
          id: "call",
          name: "shell",
        })
        yield* h.bus.publish(SessionEvent.Tool.Called, {
          sessionID: id,
          assistantMessageID,
          id: "call",
          input: { command: "sleep 100" },
          executed: false,
        })
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
      }
      yield* settle(h)
      expect(h.cpp.seen).toHaveLength(asked)
      expect(h.lookups.count).toBe(lookups)
    }),
  )

  it.effect("tells a chat's label once, after its first step through CPP streamed, without reading its view", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      yield* h.sessions.rename({ sessionID: id, title: "A titled chat" })
      const labels = () => seen(h, `${viewPath(id)}/events`, "POST").map((item) => item.body as Json)
      const assistantMessageID = SessionMessage.ID.create()
      yield* h.bus.publish(SessionEvent.Step.Started, {
        sessionID: id,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: cppModel,
        started: 0,
      })
      // Nothing goes to CPP for it while the step's own request does.
      yield* settle(h)
      expect(labels()).toEqual([])
      yield* h.bus.publish(SessionEvent.Step.Streamed, { sessionID: id, assistantMessageID })
      yield* until("labelled", () => labels().length === 1)
      yield* step(h, id)
      yield* step(h, id)
      yield* settle(h)
      expect(labels()).toEqual([{ type: "label", label: "A titled chat" }])
      expect(seen(h, viewPath(id))).toEqual([])
    }),
  )

  it.effect("reads no view for 200 chats of 5 steps each that nobody asks for", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const ids = yield* Effect.forEach(Array.from({ length: 200 }), () => chat(h))
      for (const id of ids) h.cpp.views.set(PacerSessionID.make(id), chatView(PacerSessionID.make(id), h.cpp.time()))
      for (let round = 0; round < 5; round++) for (const id of ids) yield* step(h, id)
      yield* settle(h)
      expect(ids.reduce((sum, id) => sum + seen(h, viewPath(id)).length, 0)).toBe(0)
      expect(h.published.filter((event) => event.type === "pacer.chat.updated")).toEqual([])
    }),
  )

  it.effect("tells a new title of a chat of this run it holds no longer, as more than it holds followed", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const first = yield* chat(h)
      h.cpp.views.set(PacerSessionID.make(first), chatView(PacerSessionID.make(first), h.cpp.time()))
      yield* step(h, first)
      yield* idle(h)
      yield* Effect.forEach(Array.from({ length: PacerConnection.CHATS }), () =>
        Effect.flatMap(chat(h), (id) => step(h, id)),
      )
      const labels = () =>
        seen(h, `${viewPath(first)}/events`, "POST").filter((item) => (item.body as Json).type === "label").length
      const before = labels()
      yield* h.sessions.rename({ sessionID: first, title: "A later title" })
      yield* until("told", () => labels() === before + 1)
      expect(seen(h, viewPath(first))).toHaveLength(1)
    }),
  )

  it.effect("reads a chat a TUI asks for after each step once per step, at once, however often asked", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      const warmAt = (round: number) => h.cpp.time() + 300_000 + round * 60_000
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { warm_until: warmAt(0) }))
      yield* step(h, id)
      yield* ask(h, id)
      for (let round = 1; round <= 5; round++) {
        // The step's request moved CPP's view; the step itself reads nothing.
        h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { warm_until: warmAt(round) }))
        const before = (yield* h.connection.chat(id))!.warmUntil
        yield* step(h, id)
        yield* settle(h)
        expect(seen(h, viewPath(id))).toHaveLength(round)
        // At its step's end the TUI asks, twice here, while CPP is slow: the held view at once, and one read.
        h.cpp.holds.add(viewPath(id))
        expect((yield* h.connection.chat(id))?.warmUntil).toBe(before)
        yield* until("read", () => seen(h, viewPath(id)).length === round + 1)
        expect((yield* h.connection.chat(id))?.warmUntil).toBe(before)
        h.cpp.release()
        yield* until("the new view", () => toldChat(h, id)?.warmUntil !== before)
        yield* h.connection.chat(id)
        yield* settle(h)
        expect(seen(h, viewPath(id))).toHaveLength(round + 1)
      }
    }),
  )

  // 21 Dec 2026, booked run high-4 on the 5090: a step streamed while a read of the view was under way, and the TUI's
  // ask at its end was dropped, so the view stayed the one from before the step until the chat's next step. The ask
  // waits for the read under way and reads again once it ends, as that read's answer is older than the step.
  it.effect("reads again after a read under way when a step streamed meanwhile and the TUI asked", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { warm_until: h.cpp.time() + 300_000 }))
      yield* step(h, id)
      yield* ask(h, id)
      // A read under way, CPP slow to answer it.
      yield* step(h, id)
      h.cpp.holds.add(viewPath(id))
      yield* h.connection.chat(id)
      yield* until("the read under way", () => seen(h, viewPath(id)).length === 2)
      // Meanwhile the chat's next step moved CPP's view, and the TUI asks at its end.
      const moved = h.cpp.time() + 600_000
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { warm_until: moved }))
      yield* step(h, id)
      yield* h.connection.chat(id)
      h.cpp.holds.delete(viewPath(id))
      h.cpp.release()
      yield* until("read again once the read under way ended", () => seen(h, viewPath(id)).length === 3)
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(3)
    }),
  )

  // Spec cliproxypacer-usage-meters, section 5: a TUI showing the chat asks for its view as its first step starts, so
  // the Usage section marks the account in use.
  it.effect("reads a held view without an account again once a step of the chat starts, not one with an account", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      const started = h.bus.publish(SessionEvent.Step.Started, {
        sessionID: id,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("build"),
        model: cppModel,
        started: 0,
      })
      // CPP knows the chat, not yet routed to an account.
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { account: null }))
      expect((yield* ask(h, id))?.account).toBeUndefined()
      yield* until("the view held", () => toldChat(h, id) !== undefined)
      expect(yield* h.connection.chat(id)).toMatchObject({ sessionID: id })
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(1)
      // The step went out: CPP routed it. Asked as it starts, the view is read again.
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time()))
      yield* started
      yield* ask(h, id)
      expect(seen(h, viewPath(id))).toHaveLength(2)
      expect((yield* h.connection.chat(id))?.account).toBe("auth-a")
      // With an account held, a step's start makes it no older: asking reads nothing.
      yield* started
      yield* h.connection.chat(id)
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(2)
    }),
  )

  it.effect("keeps a view stale when the chat's step ends while its read is under way", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time()))
      yield* step(h, id)
      yield* ask(h, id)
      yield* step(h, id)
      // The read asked for is answered with what CPP held before the next step's request.
      h.cpp.holds.add(viewPath(id))
      yield* h.connection.chat(id)
      yield* until("read", () => seen(h, viewPath(id)).length === 2)
      yield* step(h, id)
      h.cpp.release()
      yield* settle(h)
      yield* h.connection.chat(id)
      yield* until("read again", () => seen(h, viewPath(id)).length === 3)
    }),
  )

  it.effect("reads the chats TUIs ask for through one queue, at most 4 at once, one read each", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const ids = yield* Effect.forEach(Array.from({ length: 200 }), () => chat(h))
      for (const id of ids) h.cpp.views.set(PacerSessionID.make(id), chatView(PacerSessionID.make(id), h.cpp.time()))
      for (const id of ids) yield* step(h, id)
      // Every view read waits, so they pile up; each chat is asked for twice more while 4 reads are in flight.
      h.cpp.holds.add("/pacer/v1/sessions/")
      for (const id of ids) yield* h.connection.chat(id)
      yield* until("4 reads in flight", () => h.cpp.inflight.now === 4)
      for (let round = 0; round < 2; round++) for (const id of ids) yield* h.connection.chat(id)
      yield* settle(h)
      expect(h.cpp.inflight.now).toBe(4)
      h.cpp.release()
      yield* until("every chat read", () => ids.every((id) => seen(h, viewPath(id)).length >= 1))
      yield* settle(h)
      expect(h.cpp.inflight.most).toBe(4)
      expect(ids.map((id) => seen(h, viewPath(id)).length)).toEqual(ids.map(() => 1))
    }),
  )

  it.effect("answers held views and accounts at once, and reads a stale view in the background", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.meters = [meter(h.cpp.time())]
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time()))
      yield* step(h, id)
      yield* ask(h, id)

      // CPP stops answering: held answers come back without waiting for it.
      h.cpp.holds.add("/pacer/v1/")
      expect((yield* h.connection.chat(id))?.sessionID).toBe(id)
      expect((yield* h.connection.accounts())?.items).toHaveLength(1)
      h.cpp.release()

      // A reading makes the view stale: still answered at once, then read again and published when it changed.
      h.cpp.meters = [meter(h.cpp.time(), { label: "account-a2" })]
      h.published.length = 0
      h.cpp.notice("reading", { at: 1 })
      yield* until("meters", () => h.published.some((event) => event.type === "pacer.accounts.updated"))
      expect(seen(h, "/pacer/v1/meters")).toHaveLength(1)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { force_use: { credential: "account-b", when: "now" } }))
      h.published.length = 0
      h.cpp.holds.add(viewPath(id))
      const reads = seen(h, viewPath(id)).length
      const held = yield* h.connection.chat(id)
      expect(held?.forceUse).toBeUndefined()
      yield* until("read in the background", () => seen(h, viewPath(id)).length === reads + 1)
      h.cpp.release()
      yield* until("published", () => h.published.some((event) => event.type === "pacer.chat.updated"))
      expect((yield* h.connection.chat(id))?.forceUse).toEqual({ account: "account-b", when: "now" })

      // A chat CPP is not known to have: undefined at once, looked up beside it, never again after a 404.
      const other = yield* chat(h)
      expect(yield* h.connection.chat(other)).toBeUndefined()
      yield* until("looked up", () => seen(h, viewPath(other)).length === 1)
      yield* settle(h)
      expect(yield* h.connection.chat(other)).toBeUndefined()
      yield* settle(h)
      expect(seen(h, viewPath(other))).toHaveLength(1)
    }),
  )

  it.effect("sets the switches on CPP and answers the view after the change", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const updated = yield* h.connection.update(id, {
        warming: false,
        compactBeforeCold: true,
        compactColdFirst: true,
      })
      expect(seen(h, viewPath(id), "PATCH").map((item) => item.body)).toEqual([
        { "pings.enabled": false, "warming.compact_before_cold": true, "warming.compact_cold_first": true },
      ])
      expect(updated.switches).toEqual({ warming: false, compactBeforeCold: true, compactColdFirst: true })
      expect(updated.size).toEqual({ tokens: 1_000, threshold: 70_000 })
      expect(h.published.filter((event) => event.type === "pacer.chat.updated")).toHaveLength(1)

      // One switch writes only its own setting.
      const off = yield* h.connection.update(id, { compactColdFirst: false })
      expect(seen(h, viewPath(id), "PATCH")[1]?.body).toEqual({ "warming.compact_cold_first": false })
      expect(off.switches).toEqual({ warming: false, compactBeforeCold: true, compactColdFirst: false })
    }),
  )

  it.effect("reads and sets the compaction asks for all chats at the key level, as they apply to the key", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      // Not set up: CPP can't answer, as for a chat's switches (the routes' 503).
      for (const call of [h.connection.settings(), h.connection.updateSettings({ compactColdFirst: true })])
        expect((yield* Effect.flip(call)).state).toBe("unset")
      expect(h.cpp.seen).toEqual([])

      h.cpp.server["warming.compact_before_cold"] = true
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time()))
      yield* ask(h, id)
      const reads = seen(h, viewPath(id)).length

      // The server's value applies until the key has its own.
      expect(yield* h.connection.settings()).toEqual({ compactColdFirst: false, compactBeforeCold: true })
      expect(seen(h, "/pacer/v1/settings")).toHaveLength(1)
      expect(yield* h.connection.updateSettings({ compactColdFirst: true })).toEqual({
        compactColdFirst: true,
        compactBeforeCold: true,
      })
      expect(yield* h.connection.updateSettings({ compactBeforeCold: false, compactColdFirst: false })).toEqual({
        compactColdFirst: false,
        compactBeforeCold: false,
      })
      // Compact-cold-first back at its default clears the key's own (below).
      expect(seen(h, "/pacer/v1/settings", "PATCH").map((item) => item.body)).toEqual([
        { "warming.compact_cold_first": true },
        { "warming.compact_before_cold": false, "warming.compact_cold_first": null },
      ])
      expect(h.cpp.key).toEqual({ "warming.compact_before_cold": false })
      // A change of nothing writes nothing: it reads. Each change read what applies without the key's first.
      expect(yield* h.connection.updateSettings({})).toEqual({ compactColdFirst: false, compactBeforeCold: false })
      expect(seen(h, "/pacer/v1/settings", "PATCH")).toHaveLength(2)
      expect(seen(h, "/pacer/v1/settings")).toHaveLength(4)

      // A chat without its own switch follows the key's: a view held from before is read again when asked for.
      yield* settle(h)
      expect(seen(h, viewPath(id))).toHaveLength(reads)
      yield* ask(h, id)
      expect(seen(h, viewPath(id))).toHaveLength(reads + 1)

      // A refused change is CPP's answer, as for a chat's switches.
      h.cpp.failure = { status: 400, type: "invalid_request" }
      const refused = yield* h.connection.updateSettings({ compactColdFirst: true }).pipe(Effect.flip)
      expect(refused.state).toBe("on")
      h.cpp.failure = undefined
    }),
  )

  it.effect("stores no key value equal to what CPP applies without one: the server's, else the default", () =>
    Effect.gen(function* () {
      // Spec cliproxypacer-cold-ask, the decision of 2026-11-07: a stored key value would hide a server default the
      // owner sets later from this key's chats for good.
      const h = yield* harness()
      h.cpp.server["warming.compact_before_cold"] = true
      yield* online(h)
      const patches = () => seen(h, "/pacer/v1/settings", "PATCH").map((item) => item.body)

      // The server's value: nothing of the key's is stored.
      expect(yield* h.connection.updateSettings({ compactBeforeCold: true })).toEqual({
        compactColdFirst: false,
        compactBeforeCold: true,
      })
      expect(h.cpp.key).toEqual({})
      // Another value is the key's own; back at the server's, it is cleared again.
      expect((yield* h.connection.updateSettings({ compactBeforeCold: false })).compactBeforeCold).toBe(false)
      expect(h.cpp.key).toEqual({ "warming.compact_before_cold": false })
      expect((yield* h.connection.updateSettings({ compactBeforeCold: true })).compactBeforeCold).toBe(true)
      expect(h.cpp.key).toEqual({})
      // Without a server value, the default.
      expect((yield* h.connection.updateSettings({ compactColdFirst: true })).compactColdFirst).toBe(true)
      expect((yield* h.connection.updateSettings({ compactColdFirst: false })).compactColdFirst).toBe(false)
      expect(h.cpp.key).toEqual({})
      expect(patches()).toEqual([
        { "warming.compact_before_cold": null },
        { "warming.compact_before_cold": false },
        { "warming.compact_before_cold": null },
        { "warming.compact_cold_first": true },
        { "warming.compact_cold_first": null },
      ])
      // So a default the owner sets on the server later reaches the key's chats.
      h.cpp.server["warming.compact_cold_first"] = true
      expect(yield* h.connection.settings()).toEqual({ compactColdFirst: true, compactBeforeCold: true })

      // A setting CPP doesn't list (an older CPP): the value itself.
      h.cpp.registry = ["pings.enabled", "warming.compact_before_cold"]
      yield* h.connection.updateSettings({ compactColdFirst: false })
      expect(patches().at(-1)).toEqual({ "warming.compact_cold_first": false })
    }),
  )

  it.effect("reads and sets who writes the summaries and whether they keep the user's messages, at the key level", () =>
    Effect.gen(function* () {
      // Spec cliproxypacer-server-summaries, section 2: CPP's `compaction.writer` (`server`, `client`, unset) and
      // `compaction.user_messages`, shown as they apply. An unset writer is CLIProxyPacer's: openforge sets each chat's
      // own `server` before its first summary.
      const h = yield* harness()
      yield* online(h)
      const patches = () => seen(h, "/pacer/v1/settings", "PATCH").map((item) => item.body)
      // An older CPP lists neither: the service can't tell.
      expect(yield* h.connection.settings()).toEqual({ compactColdFirst: false, compactBeforeCold: false })

      h.cpp.registry = [...h.cpp.registry, "compaction.writer", "compaction.user_messages"]
      expect(yield* h.connection.settings()).toEqual({
        compactColdFirst: false,
        compactBeforeCold: false,
        summaryWriter: "cliproxypacer",
        keepUserMessages: false,
      })
      expect(yield* h.connection.updateSettings({ summaryWriter: "openforge", keepUserMessages: true })).toEqual({
        compactColdFirst: false,
        compactBeforeCold: false,
        summaryWriter: "openforge",
        keepUserMessages: true,
      })
      expect(h.cpp.key).toEqual({ "compaction.writer": "client", "compaction.user_messages": true })
      // Back to what applies without the key's own (task 1's rule): unset, which is CLIProxyPacer's, and off.
      const back = yield* h.connection.updateSettings({ summaryWriter: "cliproxypacer", keepUserMessages: false })
      expect(back).toMatchObject({ summaryWriter: "cliproxypacer", keepUserMessages: false })
      expect(h.cpp.key).toEqual({})
      // With the server's writer `client`, CLIProxyPacer's is the key's own `server`.
      h.cpp.server["compaction.writer"] = "client"
      expect((yield* h.connection.settings()).summaryWriter).toBe("openforge")
      expect((yield* h.connection.updateSettings({ summaryWriter: "cliproxypacer" })).summaryWriter).toBe(
        "cliproxypacer",
      )
      expect(h.cpp.key).toEqual({ "compaction.writer": "server" })
      expect((yield* h.connection.updateSettings({ summaryWriter: "openforge" })).summaryWriter).toBe("openforge")
      expect(h.cpp.key).toEqual({})
      expect(patches()).toEqual([
        { "compaction.writer": "client", "compaction.user_messages": true },
        { "compaction.writer": null, "compaction.user_messages": null },
        { "compaction.writer": "server" },
        { "compaction.writer": null },
      ])
    }),
  )

  // The owner, 2026-11-21: "I feel like this should also be done by CPP and openforge just telling cpp 'this idle chat
  // is still active' after it's ending turn rather than it happening in openforge right?"
  it.effect(
    "tells CPP a chat is active while it waits on a foreground command or subagent or a background job of it runs, inactive once the last ends, and sets no duration",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const id = yield* chat(h)
        // CPP gives the chat 90 minutes without its own (Codex's on 2026-11-21): no wait asks for 4 hours any more.
        h.cpp.views.set(PacerSessionID.make(id), chatView(PacerSessionID.make(id), h.cpp.time(), normalIs(90)))
        const assistantMessageID = yield* step(h, id)
        const { call, done } = tools(h, id, assistantMessageID)
        const activity = () => activities(h, id)

        // A background command: once its call ended, its job is the chat's work, after its turn too.
        yield* call("server", "shell", { command: "bun run dev", background: true })
        const stopServer = yield* background(h, "sh_server", {
          kind: "shell",
          sessionID: id,
          shellID: "sh_server",
          command: "bun run dev",
        })
        yield* done("server")
        yield* until("active", () => activity().length === 1)
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
        // A foreground wait and a subagent beside it: the chat is active already.
        yield* call("sleep", "shell", { command: "sleep 600" })
        yield* call("agent", "subagent", { prompt: "look" })
        yield* done("sleep")
        yield* done("agent")
        yield* settle(h)
        expect(activity()).toEqual(["active"])
        // The command ended: its notice wakes the chat, and the end of that run ends the chat's work.
        yield* stopServer
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
        yield* until("inactive", () => activity().length === 2)

        // A foreground wait alone, ended by a run stopped while it waited: the call's end comes only at its next run.
        yield* call("long", "shell", { command: "sleep 3600" })
        yield* until("active for the wait", () => activity().length === 3)
        yield* h.bus.publish(SessionEvent.Execution.Interrupted, { sessionID: id, reason: "user" })
        yield* until("inactive after it", () => activity().length === 4)

        // A background subagent counts for its parent.
        const child = yield* chat(h, id)
        const stopChild = yield* background(h, child, {
          kind: "subagent",
          parentSessionID: id,
          childSessionID: child,
          agent: "explore",
          description: "look",
        })
        yield* call("helper", "subagent", { prompt: "look", background: true })
        yield* done("helper")
        yield* until("active for the subagent", () => activity().length === 5)
        yield* stopChild
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
        yield* until("inactive after the subagent", () => activity().length === 6)

        // An image a run started in the background counts from that run's end.
        const stopImage = yield* background(h, "img_a", {
          kind: "image",
          sessionID: id,
          path: "/synthetic/a.png",
          model: "image-a",
        })
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
        yield* until("active for the image", () => activity().length === 7)
        yield* stopImage
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
        yield* until("inactive after the image", () => activity().length === 8)
        yield* settle(h)
        expect(activity()).toEqual([
          "active",
          "inactive",
          "active",
          "inactive",
          "active",
          "inactive",
          "active",
          "inactive",
        ])
        // Neither a wait nor a job set the chat's duration.
        expect(durations(h, id)).toEqual([])
      }),
  )

  // The lead, 18 Dec 2026: a worker whose turn ended with a background landing still waiting (126 minutes) was told
  // to its lead as silent "with nothing of its own running": the end of a subagent's run closed its chat on CPP, which
  // ends its activity, though its background job ran on.
  it.effect(
    "keeps a subagent's chat open and active on CPP while a background job of it runs after its run ended",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const parent = yield* chat(h)
        const child = yield* chat(h, parent)
        yield* step(h, parent)
        const assistantMessageID = yield* step(h, child)
        yield* until("the subagent's parent is known", () => h.lookups.count >= 2)
        const { call, done } = tools(h, child, assistantMessageID)
        const events = () =>
          seen(h, `${viewPath(child)}/events`, "POST").map((item) => (item.body as Json).type as string)

        yield* call("land", "shell", { command: "bin/box land-safe.sh", background: true })
        const stop = yield* background(h, "sh_land", {
          kind: "shell",
          sessionID: child,
          shellID: "sh_land",
          command: "bin/box land-safe.sh",
        })
        yield* done("land")
        // Its run ends with the landing still waiting: active, and not closed.
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: child })
        yield* until("active", () => activities(h, child).length === 1)
        yield* settle(h)
        expect(events().filter((type) => type !== "label")).toEqual(["active"])

        // The landing ends: its notice wakes the subagent, and the end of that run closes its chat.
        yield* stop
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: child })
        yield* until("closed", () => events().includes("closed"))
        yield* settle(h)
        expect(events().filter((type) => type !== "label")).toEqual(["active", "closed"])
      }),
  )

  // Seen 18 Dec 2026 (task fxycdep83769): a subagent landing a branch for over an hour was called silent while its
  // shell ran. Past CPP's 45-minute lease its activity holds only by the renewals told after its run ended.
  /** An automation of the store that prompts `to` at `due` (`PacerWakes` reads them), or another of its kind. */
  const automation = (
    h: Harness,
    id: string,
    to: SessionID | { readonly subagent: string },
    due: number | null,
    status: "active" | "paused" | "done" = "active",
  ) =>
    h.database.db
      .insert(AutomationTable)
      .values({
        id: id as never,
        project_id: "global" as never,
        session_id: typeof to === "string" ? to : null,
        directory: "/",
        name: id,
        trigger: { type: "at", at: due ?? 0 } as never,
        tz: "UTC",
        action: { type: "prompt", prompt: "Look again.", to: typeof to === "string" ? { session: to } : to } as never,
        status,
        next_due_at: due,
        time_created: 1,
        time_updated: 1,
      })
      .run()
      .pipe(Effect.orDie)
  const wakesTold = (h: Harness, sessionID: SessionID) =>
    seen(h, `${viewPath(sessionID)}/events`, "POST").flatMap((item) => {
      const body = item.body as Json
      return body.type === "wake" ? [body.at] : []
    })
  /** The wake CPP was told for the chat, as the connection holds it. */
  const toldNow = (h: Harness, sessionID: SessionID) =>
    Effect.runSync(h.connection.wakes()).told.get(PacerSessionID.make(sessionID)) ?? null
  /** The wakes told, a wake told again at once (its answer timed out on the test clock) once. */
  const changes = (told: unknown[]) => told.filter((at, index) => index === 0 || at !== told[index - 1])

  // Seen 19 Dec 2026 (task fxycdep83769): a worker that blocked its step until a time and scheduled itself a wake for
  // it was called silent by the board watch. CPP counts a blocked step's worker with a wake ahead as watched.
  /** The fake CPP's answer to each `wake` event takes this long (real ms); 0 in the suite. */
  const WAKE_DELAY = 0

  it.effect(
    "tells CPP when its automations will next wake each chat, again when that changes, none once none is left, and all again after a reconnect",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        h.cpp.wakeDelay = WAKE_DELAY
        yield* online(h)
        yield* idle(h)
        const [worker, other] = yield* Effect.forEach([0, 1], () => chat(h))
        const now = yield* Clock.currentTimeMillis
        const due = now + 6 * 3_600_000
        // The earliest of the chat's wakes; a paused one, one that ran its last, a subagent's and a watch's none.
        yield* automation(h, "aut_first", worker, due)
        yield* automation(h, "aut_later", worker, due + 3_600_000)
        yield* automation(h, "aut_paused", worker, due - 60_000, "paused")
        yield* automation(h, "aut_ended", worker, null, "done")
        yield* automation(h, "aut_child", { subagent: "general" }, due - 60_000)
        yield* automation(h, "aut_watch", other, null)
        // Learnt: told once, and held as told.
        yield* elapse(h, PacerWakes.POLL_MS)
        expect(wakesTold(h, worker)).toEqual([due])
        expect(toldNow(h, worker)).toBe(due)
        expect(wakesTold(h, other)).toEqual([])
        // Unchanged: not told again, however many reads.
        yield* elapse(h, 3 * PacerWakes.POLL_MS)
        expect(wakesTold(h, worker)).toEqual([due])

        // The first ran its last: the next is told; then none is left, and CPP is told so.
        yield* h.database.db
          .update(AutomationTable)
          .set({ status: "done", next_due_at: null })
          .where(eq(AutomationTable.id, "aut_first" as never))
          .run()
          .pipe(Effect.orDie)
        yield* elapse(h, PacerWakes.POLL_MS)
        expect(toldNow(h, worker)).toBe(due + 3_600_000)
        yield* h.database.db
          .delete(AutomationTable)
          .where(eq(AutomationTable.id, "aut_later" as never))
          .run()
          .pipe(Effect.orDie)
        yield* elapse(h, PacerWakes.POLL_MS)
        expect(toldNow(h, worker)).toBeNull()
        expect(changes(wakesTold(h, worker))).toEqual([due, due + 3_600_000, null])

        // A CPP connected again may have restarted, its memory gone: each wake is told again at once.
        yield* automation(h, "aut_again", other, due)
        yield* elapse(h, PacerWakes.POLL_MS)
        expect(wakesTold(h, other)).toEqual([due])
        const states = seen(h, "/pacer/v1/state").length
        h.cpp.end()
        yield* ahead(
          h,
          "connected again",
          () => seen(h, "/pacer/v1/state").length === states + 1 && h.cpp.streams() === 1,
        )
        yield* idle(h)
        expect(wakesTold(h, other)).toEqual([due, due])
        expect(toldNow(h, other)).toBe(due)
        expect(changes(wakesTold(h, worker))).toEqual([due, due + 3_600_000, null])
      }),
  )

  it.effect("asks a CPP that refuses the wake events once per connection", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      h.cpp.wakeDelay = WAKE_DELAY
      // CPP before the wake events (2026-12-19).
      h.cpp.events = [
        "closed",
        "compacted",
        "model_changed",
        "reverted",
        "agent_switched",
        "label",
        "active",
        "inactive",
        "tool_calls",
      ]
      yield* online(h)
      yield* idle(h)
      const [first, second] = yield* Effect.forEach([0, 1], () => chat(h))
      const due = (yield* Clock.currentTimeMillis) + 3_600_000
      yield* automation(h, "aut_first", first, due)
      yield* automation(h, "aut_second", second, due)
      const asked = () => wakesTold(h, first).length + wakesTold(h, second).length
      yield* elapse(h, PacerWakes.POLL_MS)
      expect(asked()).toBe(1)
      expect(Effect.runSync(h.connection.wakes()).taken).toBe(false)
      yield* elapse(h, 3 * PacerWakes.POLL_MS)
      expect(asked()).toBe(1)
      const states = seen(h, "/pacer/v1/state").length
      h.cpp.end()
      yield* ahead(
        h,
        "connected again",
        () => seen(h, "/pacer/v1/state").length === states + 1 && h.cpp.streams() === 1,
      )
      yield* idle(h)
      expect(asked()).toBe(2)
      yield* elapse(h, 2 * PacerWakes.POLL_MS)
      expect(asked()).toBe(2)
    }),
  )

  it.effect("renews a subagent's activity past CPP's 45-minute lease while its shell runs after its run ended", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const child = yield* chat(h, parent)
      yield* step(h, parent)
      const assistantMessageID = yield* step(h, child)
      yield* until("the subagent's parent is known", () => h.lookups.count >= 2)
      const { call, done } = tools(h, child, assistantMessageID)
      const events = () =>
        seen(h, `${viewPath(child)}/events`, "POST").map((item) => (item.body as Json).type as string)

      yield* call("land", "shell", { command: "bin/box land-safe.sh", background: true })
      yield* background(h, "sh_land", {
        kind: "shell",
        sessionID: child,
        shellID: "sh_land",
        command: "bin/box land-safe.sh",
      })
      yield* done("land")
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: child })
      yield* until("active", () => activities(h, child).length === 1)
      const start = signals(h, child)[0].at

      // An hour and ten minutes on, the shell still running: renewed at 20, 40 and 60 minutes, never closed, so CPP's
      // lease of 45 minutes after the last never runs out.
      yield* elapse(h, 70 * 60_000)
      yield* until("renewed three times", () => activities(h, child).length === 4)
      yield* settle(h)
      expect(events().filter((type) => type !== "label")).toEqual(["active", "active", "active", "active"])
      expect(signals(h, child).map((item) => item.at - start)).toEqual(
        [0, 1, 2, 3].map((n) => n * PacerConnection.RENEW_MS),
      )
    }),
  )

  // Seen in 0.0.141's full suites (19 Dec 2026): an `active` whose answer came after its call's timeout was never told
  // again while the stream stayed up, so the chat's work ran on with nothing of it on CPP (task fxycdep83769).
  it.effect("tells a chat's activity again soon when CPP's answer to it came too late", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      const assistantMessageID = yield* step(h, id)
      const { call, done } = tools(h, id, assistantMessageID)
      h.cpp.holds.add(`${viewPath(id)}/events`)
      yield* call("server", "shell", { command: "bun run dev", background: true })
      const stop = yield* background(h, "sh_dev", {
        kind: "shell",
        sessionID: id,
        shellID: "sh_dev",
        command: "bun run dev",
      })
      yield* done("server")
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
      yield* until("asked", () => signals(h, id).length === 1)
      // Its answer is held past the call's timeout, the stream kept open.
      for (let second = 0; second < 15; second++) {
        yield* TestClock.adjust("1 second")
        yield* TestClock.withLive(Effect.sleep("2 millis"))
      }
      yield* heartbeat(h)
      h.cpp.release()
      yield* settle(h)
      expect(signals(h, id)).toHaveLength(1)
      // Told again within half a minute of its timeout, not at a renewal 20 minutes on.
      yield* elapse(h, PacerConnection.RETRY_MS)
      expect(activities(h, id)).toEqual(["active", "active"])
      yield* stop
    }),
  )

  it.effect(
    "tells a chat's activity again every 20 minutes while its work lasts, and inactive at the renewal when its job ended unseen",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const id = yield* chat(h)
        const assistantMessageID = yield* step(h, id)
        const { call, done } = tools(h, id, assistantMessageID)
        yield* call("server", "shell", { command: "bun run dev", background: true })
        const stop = yield* background(h, "sh_dev", {
          kind: "shell",
          sessionID: id,
          shellID: "sh_dev",
          command: "bun run dev",
        })
        yield* done("server")
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id })
        yield* until("active", () => signals(h, id).length === 1)
        const start = signals(h, id)[0].at

        // Not before 20 minutes, then at 20 and 40.
        yield* elapse(h, PacerConnection.RENEW_MS - 20_000)
        yield* settle(h)
        expect(signals(h, id)).toHaveLength(1)
        yield* elapse(h, 20_000)
        yield* until("renewed", () => signals(h, id).length === 2)
        yield* elapse(h, PacerConnection.RENEW_MS)
        yield* until("renewed again", () => signals(h, id).length === 3)
        // The job ends without waking the chat: the next renewal counts it out.
        yield* stop
        yield* settle(h)
        expect(signals(h, id)).toHaveLength(3)
        yield* elapse(h, PacerConnection.RENEW_MS)
        yield* until("inactive", () => signals(h, id).length === 4)
        // Nothing more once the work ended.
        yield* elapse(h, PacerConnection.RENEW_MS)
        yield* settle(h)
        expect(seen(h, "/pacer/v1/stream")).toHaveLength(1)
        expect(signals(h, id)).toEqual(
          [0, 1, 2, 3].map((renewals, index) => ({
            type: index < 3 ? "active" : "inactive",
            at: start + renewals * PacerConnection.RENEW_MS,
          })),
        )
        expect(durations(h, id)).toEqual([])
      }),
  )

  it.effect(
    "holds a wait's 4 hours or the chat's longer normal duration on a CPP that refuses the activity events, asking it once per connection",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        // CPP 7483fd09, before the activity events.
        h.cpp.events = ["closed", "compacted", "model_changed", "reverted", "agent_switched", "label", "tool_calls"]
        yield* online(h)
        const [worker, unread, read] = yield* Effect.forEach([0, 1, 2], () => chat(h))
        const view = (sessionID: SessionID, minutes: number) =>
          h.cpp.views.set(
            PacerSessionID.make(sessionID),
            chatView(PacerSessionID.make(sessionID), h.cpp.time(), normalIs(minutes)),
          )
        view(worker, 90)
        view(unread, 300)
        view(read, 300)
        const steps = yield* Effect.forEach([worker, unread, read], (sessionID) => step(h, sessionID))
        yield* ask(h, read)
        const asked = () =>
          h.cpp.seen.filter(
            (item) =>
              item.method === "POST" &&
              item.path.endsWith("/events") &&
              ["active", "inactive"].includes(String((item.body as Json).type)),
          )

        // The first wait asks for the activity, which CPP refuses: the wait holds 4 hours, as 0.0.74 did.
        const first = tools(h, worker, steps[0])
        yield* first.call("sleep", "shell", { command: "sleep 600" })
        yield* until("held", () => durations(h, worker).length === 1)
        expect(asked()).toHaveLength(1)
        // A chat whose normal duration is longer holds that, with and without its view held; CPP isn't asked again.
        const second = tools(h, unread, steps[1])
        yield* second.call("sleep", "shell", { command: "sleep 600" })
        yield* until("raised to its normal", () => durations(h, unread).length === 2)
        const third = tools(h, read, steps[2])
        yield* third.call("sleep", "shell", { command: "sleep 600" })
        yield* until("raised", () => durations(h, read).length === 1)
        // A background job holds nothing there.
        yield* first.call("server", "shell", { command: "bun run dev", background: true })
        const stop = yield* background(h, "sh_server", {
          kind: "shell",
          sessionID: worker,
          shellID: "sh_server",
          command: "bun run dev",
        })
        yield* first.done("server")
        // Each wait's end clears its duration.
        yield* first.done("sleep")
        yield* second.done("sleep")
        yield* third.done("sleep")
        yield* until(
          "cleared",
          () =>
            durations(h, worker).length === 2 && durations(h, unread).length === 3 && durations(h, read).length === 2,
        )
        yield* settle(h)
        expect(durations(h, worker)).toEqual([240, null])
        expect(durations(h, unread)).toEqual([240, 300, null])
        expect(durations(h, read)).toEqual([300, null])
        expect(asked()).toHaveLength(1)

        // A reconnect asks once more, while a wait runs: refused again, the wait's duration stays, and no loop.
        yield* first.call("again", "shell", { command: "sleep 600" })
        yield* until("held again", () => durations(h, worker).length === 3)
        const states = seen(h, "/pacer/v1/state").length
        h.cpp.end()
        yield* ahead(
          h,
          "connected again",
          () => seen(h, "/pacer/v1/state").length === states + 1 && h.cpp.streams() === 1,
        )
        yield* until("asked again", () => asked().length === 2)
        yield* elapse(h, 60_000, 25_000)
        expect(asked()).toHaveLength(2)
        expect(durations(h, worker)).toEqual([240, null, 240])
        yield* stop
      }),
  )

  it.effect(
    "clears a duration of ours from an earlier openforge when the chat's view is read, a wait or a job running or not",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const [idle, working, waited, normal, waiting, own] = yield* Effect.forEach([0, 1, 2, 3, 4, 5], () => chat(h))
        const view = (sessionID: SessionID, minutes: number) =>
          h.cpp.views.set(
            PacerSessionID.make(sessionID),
            chatView(PacerSessionID.make(sessionID), h.cpp.time(), {
              settings: { "pings.enabled": null, "pings.duration_minutes": minutes, "cache.class": null, model: null },
              ...normalIs(300),
            }),
          )
        // The hour a background job held its chat at until 2026-11-21, with and without the job still running.
        view(idle, 60)
        view(working, 60)
        // A wait's 4 hours, and a wait's longer normal duration.
        view(waited, 240)
        view(normal, 300)
        // A wait's 4 hours, the chat waiting again.
        view(waiting, 240)
        // One set on CPP's own page stays.
        view(own, 90)
        const stop = yield* background(h, "sh_dev", {
          kind: "shell",
          sessionID: working,
          shellID: "sh_dev",
          command: "bun run dev",
        })
        const all = [idle, working, waited, normal, waiting, own]
        const steps = yield* Effect.forEach(all, (sessionID) => step(h, sessionID))
        yield* tools(h, waiting, steps[4]).call("sleep", "shell", { command: "sleep 600" })
        for (const sessionID of all) yield* h.connection.chat(sessionID)
        const cleared = [idle, working, waited, normal, waiting]
        yield* until("all five cleared", () => cleared.every((sessionID) => durations(h, sessionID).length === 1))
        yield* settle(h)
        for (const sessionID of cleared) expect(durations(h, sessionID)).toEqual([null])
        expect(seen(h, viewPath(own), "PATCH")).toEqual([])
        expect(activities(h, waiting)).toEqual(["active"])
        yield* stop
      }),
  )

  it.effect(
    "tells CPP again after a restart or a reconnect which chats have work, and inactive for one whose job ended meanwhile",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const [restarted, waiting, ended] = yield* Effect.forEach([0, 1, 2], () => chat(h))
        // The service starts with a background job of a chat CPP lists, as after a restart: no event of it came here.
        const stopRestarted = yield* background(h, "sh_restarted", {
          kind: "shell",
          sessionID: restarted,
          shellID: "sh_restarted",
          command: "bun run dev",
        })
        h.cpp.stated = [{ id: 7, ext: PacerSessionID.make(restarted), descendants: [] }]
        yield* online(h)
        yield* until("active after the restart", () => activities(h, restarted).length === 1)

        // Two more chats with work: a wait, and a job that ends while CPP is away.
        const waitStep = yield* step(h, waiting)
        yield* tools(h, waiting, waitStep).call("sleep", "shell", { command: "sleep 600" })
        const endedStep = yield* step(h, ended)
        const endedTools = tools(h, ended, endedStep)
        yield* endedTools.call("server", "shell", { command: "bun run dev", background: true })
        const stopEnded = yield* background(h, "sh_ended", {
          kind: "shell",
          sessionID: ended,
          shellID: "sh_ended",
          command: "bun run dev",
        })
        yield* endedTools.done("server")
        yield* until("both active", () => activities(h, waiting).length === 1 && activities(h, ended).length === 1)

        const states = seen(h, "/pacer/v1/state").length
        h.cpp.end()
        yield* stopEnded
        yield* ahead(
          h,
          "connected again",
          () => seen(h, "/pacer/v1/state").length === states + 1 && h.cpp.streams() === 1,
        )
        yield* until(
          "told again",
          () =>
            activities(h, restarted).length === 2 &&
            activities(h, waiting).length === 2 &&
            activities(h, ended).length === 2,
        )
        yield* settle(h)
        expect(activities(h, restarted)).toEqual(["active", "active"])
        expect(activities(h, waiting)).toEqual(["active", "active"])
        expect(activities(h, ended)).toEqual(["active", "inactive"])
        yield* stopRestarted
      }),
  )

  it.effect(
    "tells CPP at once of a job that comes back or starts after the connect pass, with no step or run end of its chat",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const [restarted, moved] = yield* Effect.forEach([0, 1], () => chat(h))
        h.cpp.stated = [
          { id: 7, ext: PacerSessionID.make(restarted), descendants: [] },
          { id: 8, ext: PacerSessionID.make(moved), descendants: [] },
        ]
        // Connected and its chats counted before the restarted service takes its shell back (20 Dec 2026, 04:04 CET:
        // a shell running across 0.0.146 -> 0.0.147 came back 3 s after the service started, and its chat told no
        // `active` for 66 minutes).
        yield* online(h)
        yield* settle(h)
        expect(activities(h, restarted)).toEqual([])
        const end = yield* Deferred.make<string>()
        yield* h.jobs.start({
          id: "sh_back",
          type: "shell",
          background: true,
          recovery: { kind: "shell", sessionID: restarted, shellID: "sh_back", command: "sleep 4000" },
          run: Deferred.await(end),
        })
        yield* until("active for the job taken back", () => activities(h, restarted).length === 1)
        // A job moved to the background with no call of its chat's ending here counts at once too.
        const stopMoved = yield* background(h, "sh_moved", {
          kind: "shell",
          sessionID: moved,
          shellID: "sh_moved",
          command: "bun run dev",
        })
        yield* until("active for the job moved", () => activities(h, moved).length === 1)
        yield* settle(h)
        expect(activities(h, restarted)).toEqual(["active"])
        expect(activities(h, moved)).toEqual(["active"])
        // Its renewal goes on while the job runs.
        yield* elapse(h, PacerConnection.RENEW_MS)
        yield* until("renewed", () => activities(h, restarted).length === 2)
        yield* Deferred.succeed(end, "done")
        yield* stopMoved
      }),
  )

  // 24 Dec 2026, 00:31 CET: after 0.0.163 -> 0.0.164 the 100 newest chats reached back 0.8 minutes, and the chats that
  // had waited longer on their commands were never told of again.
  it.effect(
    "tells CPP after a restart of every chat with a running job, listed or not, and nothing of one CPP doesn't know",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const [waiting, parent, back, foreign] = yield* Effect.forEach([0, 1, 2, 3], () => older(h))
        const child = yield* older(h, parent)
        // CPP's list is full of newer chats; it has these too, but the last, whose steps went to another provider.
        h.cpp.stated = Array.from({ length: PacerConnection.LISTED }, (_, index) => ({
          id: 1_000 + index,
          ext: `00000000-0000-5000-8000-${String(index).padStart(12, "0")}`,
          descendants: [],
        }))
        for (const id of [waiting, parent, back])
          h.cpp.views.set(PacerSessionID.make(id), chatView(PacerSessionID.make(id), h.cpp.time()))
        const shell = (sessionID: SessionID, shellID: string): Job.Recovery => ({
          kind: "shell",
          sessionID,
          shellID,
          command: "sleep 4000",
        })
        // The restarted service has their jobs already; no event of these chats came here.
        const stops = [
          yield* background(h, "sh_first", shell(waiting, "sh_first")),
          yield* background(h, "sh_second", shell(waiting, "sh_second")),
          yield* background(h, child, {
            kind: "subagent",
            parentSessionID: parent,
            childSessionID: child,
            agent: "general",
            description: "long work",
          }),
          yield* background(h, "sh_foreign", shell(foreign, "sh_foreign")),
        ]
        yield* online(h)
        yield* until("both told", () => activities(h, waiting).length === 1 && activities(h, parent).length === 1)
        // One whose shell the service takes back only after the connect.
        stops.push(yield* background(h, "sh_back", shell(back, "sh_back")))
        stops.push(yield* background(h, "sh_foreign_2", shell(foreign, "sh_foreign_2")))
        yield* until("the one taken back told", () => activities(h, back).length === 1)
        yield* idle(h)
        yield* settle(h)
        expect(activities(h, waiting)).toEqual(["active"])
        expect(activities(h, parent)).toEqual(["active"])
        // Each was asked for once, however many jobs it has; the subagent's own chat has none.
        for (const id of [waiting, parent, back, foreign]) expect(seen(h, viewPath(id))).toHaveLength(1)
        expect(seen(h, viewPath(child))).toEqual([])
        expect(seen(h, `${viewPath(foreign)}/events`, "POST")).toEqual([])

        // It is renewed as any while the job runs, and ended with the last of its jobs.
        yield* elapse(h, PacerConnection.RENEW_MS)
        yield* until("renewed", () => activities(h, waiting).length === 2 && activities(h, parent).length === 2)
        yield* Effect.forEach(stops, (stop) => stop)
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: waiting })
        yield* until("ended", () => activities(h, waiting).length === 3)
        expect(activities(h, waiting)).toEqual(["active", "active", "inactive"])
        expect(seen(h, `${viewPath(foreign)}/events`, "POST")).toEqual([])
      }),
  )

  it.effect("asks again for a chat outside CPP's list when the answer came too late", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const id = yield* older(h)
      h.cpp.views.set(PacerSessionID.make(id), chatView(PacerSessionID.make(id), h.cpp.time()))
      const stop = yield* background(h, "sh_late", {
        kind: "shell",
        sessionID: id,
        shellID: "sh_late",
        command: "sleep 4000",
      })
      h.cpp.holds.add(viewPath(id))
      yield* online(h)
      yield* until("asked", () => seen(h, viewPath(id)).length === 1)
      yield* TestClock.adjust(PacerHttp.TIMEOUT_MS)
      yield* idle(h)
      expect(activities(h, id)).toEqual([])
      h.cpp.release()
      yield* elapse(h, PacerConnection.RETRY_MS)
      yield* until("told", () => activities(h, id).length === 1)
      yield* stop
    }),
  )

  // 24 Dec 2026, 00:21 CET: a worker with commands running was compacted through CPP, which ended its activity; it was
  // told again only at the next renewal, up to 20 minutes on, and that one never came: openforge restarted before it.
  it.effect(
    "tells a chat's work again at once after what ends its activity on CPP: a compaction, a change, a revert",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const [id, idler] = yield* Effect.forEach([0, 1], () => chat(h))
        const assistantMessageID = yield* step(h, id)
        yield* step(h, idler)
        const calls = tools(h, id, assistantMessageID)
        yield* calls.call("dev", "shell", { command: "bun run dev", background: true })
        const stop = yield* background(h, "sh_dev", {
          kind: "shell",
          sessionID: id,
          shellID: "sh_dev",
          command: "bun run dev",
        })
        yield* calls.done("dev")
        const events = (sessionID: SessionID) =>
          seen(h, `${viewPath(sessionID)}/events`, "POST").map((item) => (item.body as Json).type)
        yield* until("active", () => events(id).length === 1)
        const compaction = (sessionID: SessionID, model: typeof cppModel) =>
          Effect.gen(function* () {
            yield* h.bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "auto" })
            yield* h.bus.publish(SessionEvent.Compaction.Ended, { sessionID, reason: "auto", model, text: "summary" })
          })
        // One through CPP is not told: CPP saw it, and ended the activity with it.
        yield* compaction(id, cppModel)
        yield* until("told after the compaction", () => events(id).length === 2)
        yield* compaction(id, otherModel)
        yield* until("told after the one told", () => events(id).length === 4)
        yield* h.sessions.switchAgent({ sessionID: id, agent: Agent.ID.make("plan") })
        yield* until("told after another agent", () => events(id).length === 6)
        yield* h.sessions.switchModel({ sessionID: id, model: { ...cppModel, id: Model.ID.make("model-c") } })
        yield* until("told after another model", () => events(id).length === 8)
        yield* h.bus.publish(SessionEvent.RevertEvent.Staged, {
          sessionID: id,
          revert: { messageID: SessionMessage.ID.create() },
        })
        yield* until("told after a revert", () => events(id).length === 10)
        // A summary CPP answered that was of no use here, and one written ahead: CPP ended the activity at each.
        yield* h.bus.publish(SessionEvent.Compaction.Started, { sessionID: id, reason: "auto" })
        yield* h.bus.publish(SessionEvent.Compaction.Failed, {
          sessionID: id,
          reason: "auto",
          error: { type: "compaction.failed", message: "not the template" },
        })
        yield* until("told after a failed one", () => events(id).length === 11)
        const spent = (source: "compaction" | "title") =>
          h.bus.publish(SessionEvent.UsageRecorded, {
            sessionID: id,
            source,
            cost: Money.USD.zero,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          })
        yield* spent("compaction")
        yield* until("told after a summary written ahead", () => events(id).length === 12)
        yield* spent("title")
        yield* compaction(idler, cppModel)
        yield* idle(h)
        yield* settle(h)
        expect(events(id)).toEqual([
          "active",
          "active",
          ...["compacted", "agent_switched", "model_changed", "reverted"].flatMap((type) => [type, "active"]),
          "active",
          "active",
        ])
        // A chat without work has none to tell.
        expect(events(idler)).toEqual([])
        yield* stop
      }),
  )

  it.effect(
    "tells CPP the changes of a chat its list left out after a restart, and none of a chat it doesn't know",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const [renamed, remodelled, switched, reverted, compacted, deleted, foreign, through] = yield* Effect.forEach(
          Array.from({ length: 8 }),
          () => older(h),
        )
        for (const id of [renamed, remodelled, switched, reverted, compacted, deleted])
          h.cpp.views.set(PacerSessionID.make(id), chatView(PacerSessionID.make(id), h.cpp.time()))
        yield* online(h)
        const revert = { messageID: SessionMessage.ID.create() }
        yield* h.sessions.rename({ sessionID: renamed, title: "A synthetic title" })
        yield* h.sessions.switchModel({ sessionID: remodelled, model: otherModel })
        yield* h.sessions.switchAgent({ sessionID: switched, agent: Agent.ID.make("plan") })
        yield* h.bus.publish(SessionEvent.RevertEvent.Staged, { sessionID: reverted, revert })
        yield* h.bus.publish(SessionEvent.Compaction.Started, { sessionID: compacted, reason: "manual" })
        yield* h.bus.publish(SessionEvent.Compaction.Ended, {
          sessionID: compacted,
          reason: "manual",
          model: otherModel,
          text: "summary",
        })
        // One compacted through CPP is CPP's: it isn't asked for.
        yield* h.bus.publish(SessionEvent.Compaction.Started, { sessionID: through, reason: "manual" })
        yield* h.bus.publish(SessionEvent.Compaction.Ended, {
          sessionID: through,
          reason: "manual",
          model: cppModel,
          text: "summary",
        })
        yield* h.sessions.remove(deleted)
        yield* h.sessions.rename({ sessionID: foreign, title: "Another title" })
        yield* h.sessions.switchModel({ sessionID: foreign, model: otherModel })
        yield* h.sessions.switchAgent({ sessionID: foreign, agent: Agent.ID.make("plan") })
        const types = (id: SessionID) =>
          seen(h, `${viewPath(id)}/events`, "POST")
            .map((item) => (item.body as Json).type)
            .filter((type) => type !== "label" || id === renamed || id === foreign)
        yield* until("all told", () =>
          [renamed, remodelled, switched, reverted, compacted, deleted].every((id) => types(id).length === 1),
        )
        yield* idle(h)
        yield* settle(h)
        expect([renamed, remodelled, switched, reverted, compacted, deleted].map((id) => types(id))).toEqual([
          ["label"],
          ["model_changed"],
          ["agent_switched"],
          ["reverted"],
          ["compacted"],
          ["closed"],
        ])
        expect(types(foreign)).toEqual([])
        expect(seen(h, viewPath(foreign))).toHaveLength(1)
        expect(seen(h, viewPath(through))).toEqual([])
        // Its first step through CPP makes it known: its label is told then, and its next change.
        yield* step(h, foreign)
        yield* until("labelled", () => types(foreign).length === 1)
        yield* h.sessions.switchModel({ sessionID: foreign, model: cppModel })
        yield* h.sessions.switchModel({ sessionID: foreign, model: otherModel })
        yield* until("its model told", () => types(foreign).length > 1)
        yield* idle(h)
        expect(types(foreign)[0]).toBe("label")
        expect(new Set(types(foreign).slice(1))).toEqual(new Set(["model_changed"]))
      }),
  )

  it.effect("tells no inactive for a chat closed with work: CPP ends its activity with its pings", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const child = yield* chat(h, parent)
      yield* step(h, parent)
      const childStep = yield* step(h, child)
      const events = () => seen(h, `${viewPath(child)}/events`, "POST").map((item) => (item.body as Json).type)
      yield* tools(h, child, childStep).call("sleep", "shell", { command: "sleep 600" })
      yield* until("active", () => events().length === 1)
      // The subagent's run ends: its chat is closed, which ends its activity on CPP.
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: child })
      yield* until("closed", () => events().length === 2)
      // Its close answered and taken in first: one unanswered when the clock jumps is told again.
      yield* idle(h)
      for (let minute = 0; minute < 3; minute++) yield* TestClock.adjust(PacerConnection.RENEW_MS)
      yield* settle(h)
      expect(events()).toEqual(["active", "closed"])
    }),
  )

  it.effect("compacts a chat CPP asks to, unless it runs, has queued input or a staged revert", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const idle = yield* chat(h)
      const running = yield* chat(h)
      const queued = yield* chat(h)
      const reverting = yield* chat(h)
      const steps = yield* Effect.forEach([idle, running, queued, reverting], (id) => step(h, id))
      h.execution.active.add(running)
      yield* h.enqueue(queued)
      // A revert to the step's reply: Session.compact could commit it, so only the rule keeps the chat alone.
      yield* h.bus.publish(SessionEvent.RevertEvent.Staged, { sessionID: reverting, revert: { messageID: steps[3] } })
      const woken = h.execution.woken.length

      h.cpp.notice("compact", {
        sessions: [idle, running, queued, reverting].map((id) => ({ key: 1, session: PacerSessionID.make(id) })),
        at: 1,
      })
      yield* until("compacted", () => h.execution.woken.slice(woken).includes(idle))
      yield* settle(h)
      expect(h.execution.woken.slice(woken)).toEqual([idle])
      expect((yield* h.sessions.inbox(idle)).map((item) => item.type)).toEqual(["compaction"])
      expect((yield* h.sessions.inbox(running)).map((item) => item.type)).toEqual([])
    }),
  )

  it.effect("compacts a chat CPP asks to with its own model on CPP, never another provider's", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const own = yield* chat(h)
      const switched = yield* chat(h)
      const away = yield* chat(h)
      yield* Effect.forEach([own, switched, away], (id) => step(h, id))
      const later = { id: Model.ID.make("model-c"), providerID: Provider.ID.make("cliproxypacer") }
      yield* h.sessions.switchModel({ sessionID: switched, model: later })
      yield* h.sessions.switchModel({ sessionID: away, model: otherModel })
      const woken = h.execution.woken.length

      h.cpp.notice("compact", {
        sessions: [own, switched, away].map((id) => ({ key: 1, session: PacerSessionID.make(id) })),
        at: 1,
      })
      yield* until("compacted", () => h.execution.woken.slice(woken).length === 2)
      yield* settle(h)
      const payloads = (id: SessionID) =>
        Effect.map(h.sessions.inbox(id), (items) => items.map((item) => item.type === "compaction" && item.payload))
      // The model of its last answer, whose cache is warm, then the one selected since; never the compaction agent's.
      expect(yield* payloads(own)).toEqual([{ models: [cppModel] }])
      expect(yield* payloads(switched)).toEqual([
        { models: [cppModel, { ...later, variant: Model.VariantID.make("default") }] },
      ])
      expect(yield* payloads(away)).toEqual([])
      expect(h.execution.woken.slice(woken).toSorted()).toEqual([own, switched].toSorted())
    }),
  )

  it.effect("marks the held views stale on a settings notice, and reads nothing for it", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      // A key allowed to read what needs attention and to hold: a capabilities notice doesn't ask for either again.
      h.cpp.attention = []
      h.cpp.held = { on: false, count: 0, items: [] }
      yield* online(h)
      const id = yield* chat(h)
      const uuid = PacerSessionID.make(id)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time()))
      yield* step(h, id)
      yield* ask(h, id)
      const refreshes = h.refreshes.count
      const asked = h.cpp.seen.length
      h.cpp.notice("settings", { at: 1 })
      // A notice behind it, handled after it: the catalog is read for this one only.
      h.cpp.notice("capabilities", { at: 2 })
      yield* until("capabilities", () => h.refreshes.count === refreshes + 1)
      yield* settle(h)
      expect(h.refreshes.count).toBe(refreshes + 1)
      expect(h.cpp.seen).toHaveLength(asked)
      // Asked for, the held view is answered at once and read again beside it.
      expect((yield* h.connection.chat(id))?.sessionID).toBe(id)
      yield* until("read again", () => seen(h, viewPath(id)).length === 2)
    }),
  )

  it.effect(
    "marks a chat's view stale when CPP lists its settings written since, read once when asked; after its own write, the notice reads nothing",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const id = yield* chat(h)
        const uuid = PacerSessionID.make(id)
        const now = h.cpp.time()
        h.cpp.views.set(uuid, chatView(uuid, now, { requests: 5, last_at: now, settings_at: null }))
        yield* step(h, id)
        yield* ask(h, id)
        expect((yield* h.connection.chat(id))?.switches.warming).toBe(true)
        const listed = (settingsAt: number | null) => ({
          id: uuid,
          session_id: 7,
          requests: 5,
          last_at: now,
          generation: 1,
          warm: true,
          warm_until: now + 300_000,
          pings: chatView(uuid, now).pings,
          settings_at: settingsAt,
        })

        // CPP's own page turns the chat's warming off. Since CPP 2026-11-06 that is the chat's `session` notice, not
        // `settings`, and the list says when: its requests and generation are as held.
        h.cpp.views.set(
          uuid,
          chatView(uuid, now, {
            requests: 5,
            last_at: now,
            settings_at: now + 1,
            settings: { "pings.enabled": false },
            effective: { pings_enabled: false, compact_before_cold: false },
          }),
        )
        h.cpp.listed = [listed(now + 1)]
        h.published.length = 0
        h.cpp.notice("session", { keys: [1], at: 1 })
        yield* until("listed", () => seen(h, "/pacer/v1/sessions").length === 1)
        yield* settle(h)
        // The notice read only the list.
        expect(seen(h, viewPath(id))).toHaveLength(1)
        // Asked for, the held view is answered at once and read again beside it, once however often asked.
        expect((yield* h.connection.chat(id))?.switches.warming).toBe(true)
        yield* h.connection.chat(id)
        yield* until("read again", () => seen(h, viewPath(id)).length === 2)
        yield* until("told", () => toldChat(h, id)?.switches.warming === false)
        yield* h.connection.chat(id)
        yield* settle(h)
        expect(seen(h, viewPath(id))).toHaveLength(2)

        // The TUI turns it on again: the write's answer is the view, with the time CPP stamped, so the notice that
        // write sends lists nothing new and nothing is read for it.
        yield* TestClock.adjust("1 second")
        const updated = yield* h.connection.update(id, { warming: true })
        expect(updated.switches.warming).toBe(true)
        const stamped = h.cpp.views.get(uuid)?.settings_at
        expect(typeof stamped).toBe("number")
        h.cpp.listed = [listed(stamped as number)]
        h.cpp.notice("session", { keys: [1], at: 2 })
        yield* until("listed twice", () => seen(h, "/pacer/v1/sessions").length === 2)
        yield* settle(h)
        yield* h.connection.chat(id)
        yield* settle(h)
        expect(seen(h, viewPath(id))).toHaveLength(2)
        expect(seen(h, viewPath(id), "PATCH")).toHaveLength(1)
      }),
  )

  it.effect("tells CPP each chat event once per change", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const child = yield* chat(h, parent)
      yield* step(h, parent)
      yield* step(h, child)
      const events = (id: SessionID) => seen(h, `${viewPath(id)}/events`, "POST").map((item) => item.body as Json)

      yield* h.sessions.switchModel({ sessionID: parent, model: otherModel })
      yield* until("the first change told", () => events(parent).length === 1)
      // Another provider's model again: CPP already knows the chat's model is none of its own.
      yield* h.sessions.switchModel({ sessionID: parent, model: { ...otherModel, id: Model.ID.make("model-c") } })
      yield* settle(h)
      expect(events(parent)).toHaveLength(1)
      yield* h.sessions.switchModel({ sessionID: parent, model: cppModel })
      yield* h.sessions.switchAgent({ sessionID: parent, agent: Agent.ID.make("plan") })
      yield* h.sessions.rename({ sessionID: parent, title: "A synthetic title" })
      yield* until("labelled", () => events(parent).some((event) => event.type === "label"))
      // The same title again is no change.
      yield* h.bus.publish(SessionEvent.Renamed, { sessionID: parent, title: "A synthetic title" })
      const revert = () =>
        h.bus.publish(SessionEvent.RevertEvent.Staged, {
          sessionID: parent,
          revert: { messageID: SessionMessage.ID.create() },
        })
      yield* revert()
      yield* until("reverted", () => events(parent).some((event) => event.type === "reverted"))
      // The same again before the chat's next step is not told again.
      yield* revert()
      const compaction = (model: typeof cppModel) =>
        Effect.gen(function* () {
          yield* h.bus.publish(SessionEvent.Compaction.Started, { sessionID: parent, reason: "manual" })
          yield* h.bus.publish(SessionEvent.Compaction.Ended, {
            sessionID: parent,
            reason: "manual",
            model,
            text: "summary",
          })
        })
      // CPP saw a compaction that went through it; one through another provider is told.
      yield* compaction(cppModel)
      yield* settle(h)
      expect(events(parent)).toHaveLength(5)
      yield* compaction(otherModel)
      yield* until("told", () => events(parent).length === 6)
      yield* settle(h)
      expect(events(parent)).toEqual([
        { type: "model_changed", model: null },
        { type: "model_changed", model: "model-a" },
        { type: "agent_switched" },
        { type: "label", label: "A synthetic title" },
        { type: "reverted" },
        { type: "compacted" },
      ])

      // A subagent's run ending closes its chat once until its next step; a root chat's run ending closes nothing.
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: child })
      yield* until("closed", () => events(child).length === 1)
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: child })
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parent })
      yield* settle(h)
      expect(events(child)).toEqual([{ type: "closed" }])
      expect(events(parent)).toHaveLength(6)
      yield* step(h, child)
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID: child })
      yield* until("closed after its next step", () => events(child).length === 2)

      // Deleting the chat closes it.
      yield* h.sessions.remove(parent)
      yield* until("deleted", () => events(parent).length === 7)
      expect(events(parent).at(-1)).toEqual({ type: "closed" })
    }),
  )

  it.effect("tells an event told again while the one before it goes out after it, not neither", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const id = yield* chat(h)
      yield* step(h, id)
      const events = () => seen(h, `${viewPath(id)}/events`, "POST").map((item) => item.body as Json)
      yield* settle(h)
      const before = events().length
      h.cpp.holds.add(`${viewPath(id)}/events`)
      yield* h.sessions.rename({ sessionID: id, title: "First" })
      yield* until("the first label on its way", () => events().length === before + 1)
      yield* h.sessions.rename({ sessionID: id, title: "Second" })
      yield* settle(h)
      h.cpp.release()
      yield* until("the second label told", () => events().length === before + 2)
      expect(events().slice(before)).toEqual([
        { type: "label", label: "First" },
        { type: "label", label: "Second" },
      ])
    }),
  )

  // The owner, 2026-11-12: "if the image tool would be used, would I see this in cpp monitor > tools?", then "parameter
  // and values should also be monitored". CPP's answer: the `tool_calls` event of CPP 887501ea.
  it.effect(
    "tells CPP the calls of each Code Mode program of a chat through it, under their own names, once it ends",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const id = yield* chat(h)
        const assistantMessageID = yield* step(h, id)
        const events = () =>
          seen(h, `${viewPath(id)}/events`, "POST")
            .map((item) => item.body as Json)
            .filter((event) => event.type === "tool_calls")
        const program = (
          callID: string,
          toolCalls: ReadonlyArray<typeof Schema.Json.Type>,
          input: {
            readonly ends?: "success" | "failed"
            readonly name?: string
            readonly message?: SessionMessage.ID
          } = {},
        ) =>
          Effect.gen(function* () {
            const base = { sessionID: id, assistantMessageID: input.message ?? assistantMessageID, id: callID }
            yield* h.bus.publish(SessionEvent.Tool.Input.Started, { ...base, name: input.name ?? "execute" })
            yield* h.bus.publish(SessionEvent.Tool.Called, { ...base, input: { code: "return 1" }, executed: false })
            if (input.ends === "failed")
              return yield* h.bus.publish(SessionEvent.Tool.Failed, {
                ...base,
                error: { type: "tool.execution", message: "interrupted" },
                metadata: { toolCalls: [...toolCalls] },
                executed: false,
              })
            yield* h.bus.publish(SessionEvent.Tool.Success, {
              ...base,
              content: [{ type: "text", text: "1" }],
              metadata: { toolCalls: [...toolCalls] },
              executed: false,
            })
          })
        const image = {
          tool: "image",
          status: "completed",
          input: { id: 3, zoom: { x: 0, y: 0, width: 800, height: 600 } },
        }
        const fetched = { tool: "fetch", status: "error", input: { url: "https://example.com", method: "GET" } }
        const running = { tool: "openforge.models", status: "running" }

        // While the first goes out, two more end: each is told, in the order they ended.
        h.cpp.holds.add(`${viewPath(id)}/events`)
        yield* program("call_a", [image, fetched])
        yield* until("the first on its way", () => events().length === 1)
        yield* program("call_b", [running], { ends: "failed" })
        yield* program("call_c", [image])
        yield* settle(h)
        h.cpp.release()
        yield* until("all three told", () => events().length === 3)
        expect(events()).toEqual([
          { type: "tool_calls", call_id: "call_a", tool: "execute", calls: [image, fetched] },
          { type: "tool_calls", call_id: "call_b", tool: "execute", calls: [running] },
          { type: "tool_calls", call_id: "call_c", tool: "execute", calls: [image] },
        ])

        // Nothing for a program that called nothing, for another tool's rows, or for a step through another provider.
        yield* program("call_none", [])
        yield* program("call_shell", [image], { name: "shell" })
        const other = yield* step(h, id, otherModel)
        yield* program("call_other", [image], { message: other })
        yield* settle(h)
        expect(events()).toHaveLength(3)

        // At most what CPP takes in one event, the first in the order they started.
        const back = yield* step(h, id)
        const many = Array.from({ length: PacerConnection.INNER_CALLS + 1 }, (_, index) => ({
          tool: "read",
          status: "completed",
          input: { path: `file-${index}.ts` },
        }))
        yield* program("call_many", many, { message: back })
        yield* until("the many told", () => events().length === 4)
        expect(events()[3]?.calls).toEqual(many.slice(0, PacerConnection.INNER_CALLS))
      }),
  )
})

describe("PacerConnection reads", () => {
  it.effect(
    "holds the providers serving each model, and tells each change of them (spec cliproxypacer-usage-meters)",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const told = () =>
          h.published.filter((event) => event.type === "pacer.models.updated").map((event) => event.data)
        // The catalog as the connection starts: CPP's, with no models yet.
        yield* until("the first models told", () => told().length === 1)
        expect(yield* h.connection.models()).toEqual({ items: [] })
        const model = (id: string, providers?: string[]): PacerModels.Model => ({
          id,
          ...(providers ? { providers } : {}),
        })
        yield* SubscriptionRef.set(h.catalog, {
          ...catalog(1),
          models: [model("claude-opus-5-5", ["claude"]), model("gpt-6-luna", ["codex", "commandcode"]), model("plain")],
        })
        yield* until("the models told", () => told().length === 2)
        const served = {
          items: [
            { id: "claude-opus-5-5", providers: ["claude"] },
            { id: "gpt-6-luna", providers: ["codex", "commandcode"] },
            { id: "plain", providers: [] },
          ],
        }
        expect(told()[1]).toEqual({ models: served })
        expect(yield* h.connection.models()).toEqual(served)
        // A catalog read again with the same providers, prices moved: nothing told.
        yield* SubscriptionRef.set(h.catalog, {
          ...catalog(2),
          models: [model("claude-opus-5-5", ["claude"]), model("gpt-6-luna", ["codex", "commandcode"]), model("plain")],
        })
        yield* settle(h)
        expect(told()).toHaveLength(2)
        // Without the pacer: none held, nothing told.
        yield* SubscriptionRef.set(h.catalog, catalog(3, false))
        yield* settle(h)
        expect(yield* h.connection.models()).toBeUndefined()
        expect(told()).toHaveLength(2)
      }),
  )

  it.effect("lists a chat's requests with its subagents', and keeps the last 50 what-changed answers", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const child = yield* chat(h, parent)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      h.cpp.rows = [
        row(1, { session_ext: uuid }),
        row(2, { session_ext: PacerSessionID.make(child), subagent: true, session_id: 8, root_id: 7 }),
        row(3, {
          session_ext: uuid,
          cache_verdict: "miss",
          cache_cause: "prefix-changed",
          cache_base: 1,
          miss_cost: 2_000,
        }),
      ]
      h.cpp.prompts.set("req-3", {
        kept: true,
        previous: 1,
        removed: ["messages[4]"],
        rows: [
          { item: 0, path: "model", kind: "option", summary: "model = a", chars: 6, change: "same" },
          { item: 1, path: "messages[0].content", kind: "system", summary: "You are", chars: 900, change: "changed" },
          { item: 2, path: "tools[0]", kind: "tool", summary: "shell", chars: 400, change: "new" },
        ],
      })

      const page = yield* h.connection.requests(parent, { filter: "all" })
      expect(page.items.map((item) => [item.id, item.sessionID, item.subagent, item.miss])).toEqual([
        ["req-3", parent, false, true],
        ["req-2", child, true, false],
        ["req-1", parent, false, false],
      ])
      expect(page.items[0]).toMatchObject({
        model: "model-a",
        account: "account-a",
        kind: "step",
        cause: "prefix-changed",
      })
      expect(page.items[0].tokens).toEqual({ input: 10, output: 5, reasoning: 0, cacheRead: 100, cacheWrite: 20 })
      const misses = yield* h.connection.requests(parent, { filter: "misses" })
      expect(misses.items.map((item) => item.id)).toEqual(["req-3"])

      const change = yield* h.connection.prompt("req-3")
      expect(change).toMatchObject({
        request: { id: "req-3", verdict: "miss" },
        comparedWith: { id: "req-1" },
        kept: "all",
        removed: ["messages[4]"],
        unchanged: 1,
      })
      expect(change?.items.map((item) => [item.path, item.change])).toEqual([
        ["messages[0].content", "changed"],
        ["tools[0]", "new"],
      ])
      const reads = h.cpp.seen.length
      expect(yield* h.connection.prompt("req-3")).toEqual(change)
      expect(h.cpp.seen).toHaveLength(reads)

      // A request whose prompt CPP no longer holds.
      expect((yield* h.connection.prompt("req-1"))?.kept).toBe("none")
      expect(yield* h.connection.prompt("req-404")).toBeUndefined()

      // The last 50: the 51st answer read pushes the oldest out.
      h.cpp.rows = [...h.cpp.rows, ...Array.from({ length: 50 }, (_, index) => row(100 + index, { session_ext: uuid }))]
      for (let index = 0; index < 50; index++) h.cpp.prompts.set(`req-${100 + index}`, { kept: true, rows: [] })
      for (let index = 0; index < 50; index++) yield* h.connection.prompt(`req-${100 + index}`)
      const again = h.cpp.seen.length
      yield* h.connection.prompt("req-149")
      expect(h.cpp.seen).toHaveLength(again)
      yield* h.connection.prompt("req-3")
      expect(h.cpp.seen.length).toBeGreaterThan(again)
    }),
  )

  it.effect(
    "names the older request a provider's miss read, at its time: read by its number, then held; and who changed a prompt",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const parent = yield* chat(h)
        const uuid = PacerSessionID.make(parent)
        h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
        h.cpp.rows = [
          row(1, { session_ext: uuid }),
          row(2, { session_ext: uuid }),
          row(3, {
            session_ext: uuid,
            cache_verdict: "partial",
            cache_cause: "provider",
            cache_base: 2,
            cache_copy: 1,
          }),
          // A copy CPP no longer lists.
          row(4, { session_ext: uuid, cache_verdict: "miss", cache_cause: "provider", cache_copy: 404 }),
          row(5, { session_ext: uuid, cache_verdict: "miss", cache_cause: "prefix-changed", changed_by: "client" }),
          row(6, { session_ext: uuid, cache_verdict: "miss", cache_cause: "prefix-changed", changed_by: "cpp" }),
        ]
        h.cpp.prompts.set("req-3", { kept: true, previous: 2, rows: [] })
        // The reads of one request, by number or ID, in any order: those of one page go together.
        const one = () =>
          seen(h, "/pacer/v1/monitor/requests")
            .flatMap((item) => item.query.getAll("request"))
            .toSorted()

        // The misses alone: the copy, a hit, is on no page read yet, so it is read by its number.
        const misses = yield* h.connection.requests(parent, { filter: "misses" })
        expect(one()).toEqual(["1", "404"])
        const copy = misses.items.find((item) => item.id === "req-3")?.copy
        expect(copy?.id).toBe("req-1")
        expect(misses.items.find((item) => item.id === "req-4")).not.toHaveProperty("copy")
        expect(misses.items.map((item) => [item.id, item.changedBy])).toEqual([
          ["req-6", "cliproxypacer"],
          ["req-5", "openforge"],
          ["req-4", undefined],
          ["req-3", undefined],
        ])

        // Every request: the copy on the page, at the time it was held at.
        const all = yield* h.connection.requests(parent, { filter: "all" })
        expect(all.items.find((item) => item.id === "req-3")?.copy).toEqual(copy)
        expect(all.items.find((item) => item.id === "req-1")?.at).toBe(copy?.at)
        // What changed: the copy and its own row held, so the only read more is the prompt's.
        const change = yield* h.connection.prompt("req-3")
        expect(change?.request.copy).toEqual(copy)
        expect(one()).toEqual(["1", "404", "404"])
      }),
  )

  it.effect("a list kept current reads only the rows CPP stored from one it holds on, by that row's number", () =>
    Effect.gen(function* () {
      // Task 2gxea2qs4gy6: a TUI showing a busy chat read its whole first page at every new request.
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      h.cpp.rows = [1, 2, 3].map((id) => row(id, { session_ext: uuid }))
      const lists = () => seen(h, "/pacer/v1/monitor/requests").filter((item) => item.query.get("session") === "7")
      yield* h.connection.requests(parent, { filter: "all" })
      h.cpp.rows = [...h.cpp.rows, row(4, { session_ext: uuid }), row(5, { session_ext: uuid, ext: "", kind: 6 })]

      const newer = yield* h.connection.requests(parent, { filter: "all", after: "req-2" })
      expect(lists().at(-1)?.query.get("after")).toBe("1")
      expect(newer.after).toBe("req-2")
      expect(newer.items.map((item) => item.id)).toEqual(["row:5", "req-4", "req-3", "req-2"])
      // A web tool call's ID carries its row's number.
      const none = yield* h.connection.requests(parent, { filter: "misses", after: "row:5" })
      expect(lists().at(-1)?.query.get("after")).toBe("4")
      expect(none).toMatchObject({ items: [], after: "row:5" })
      // A request this service holds no row of: the first page, as without `after`.
      const first = yield* h.connection.requests(parent, { filter: "all", after: "req-unknown" })
      expect(lists().at(-1)?.query.has("after")).toBe(false)
      expect(first.after).toBeUndefined()
      expect(first.items).toHaveLength(5)
      // Task 1wp5t5zfsv93: request 6 began with request 3 and ended after them all. From it on, those above it, whose
      // verdict CPP may refine just after storing them, are read again though their numbers are lower.
      h.cpp.rows = [...h.cpp.rows, row(6, { session_ext: uuid, at: h.cpp.rows[2]!.at })]
      yield* h.connection.requests(parent, { filter: "all" })
      const above = yield* h.connection.requests(parent, { filter: "all", after: "req-6" })
      expect(lists().at(-1)?.query.get("after")).toBe("2")
      expect(above.items.map((item) => item.id)).toEqual(["req-6", "row:5", "req-4", "req-3"])
    }),
  )

  it.effect("a request's time never changes once answered, as the offset to CPP's clock narrows", () =>
    Effect.gen(function* () {
      // Found in a load run: the TUI's newest row read 09:20:42, the same request on the page read a moment later
      // 09:20:41.
      const h = yield* harness()
      const offset = 120_000
      // CPP's clock reads .900 of a second, two minutes ahead: its clock minus this one lies in
      // [offset - 900, offset + 100], the middle offset - 400.
      yield* TestClock.setTime(1_800_000_000_900)
      h.cpp.offset = offset
      yield* online(h)
      const parent = yield* chat(h)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      // By that middle, request 1 started at .200 of a second, request 2 (compared with it) five seconds later.
      const second = 1_800_000_010_000
      const cpp = (at: number) => at + offset - 400
      h.cpp.rows = [
        row(1, { session_ext: uuid, at: cpp(second + 200) }),
        row(2, { session_ext: uuid, at: cpp(second + 5_200), cache_base: 1 }),
      ]
      h.cpp.prompts.set("req-2", { kept: true, previous: 1, rows: [] })
      const first = yield* h.connection.requests(parent, { filter: "all" })
      expect(first.items.map((item) => [item.id, item.at])).toEqual([
        ["req-2", second + 5_200],
        ["req-1", second + 200],
      ])

      // A tenth of a second later CPP's answers come at .000: together [offset, offset + 100], the middle offset + 50,
      // by which the two would now start at .750 of the second before.
      yield* TestClock.adjust("100 millis")
      const change = yield* h.connection.prompt("req-2")
      h.cpp.rows = [...h.cpp.rows, row(3, { session_ext: uuid, at: cpp(second + 9_200) })]
      const again = yield* h.connection.requests(parent, { filter: "all" })
      // A request first answered now is on the narrowed offset; the two answered before keep their times, in the list
      // and in what changed, its own and the one it was compared with.
      expect(again.items.map((item) => [item.id, item.at])).toEqual([
        ["req-3", second + 9_200 - 450],
        ["req-2", second + 5_200],
        ["req-1", second + 200],
      ])
      expect(change?.request.at).toBe(second + 5_200)
      expect(change?.comparedWith).toEqual({ id: "req-1", at: second + 200 })
    }),
  )

  it.effect("a request first answered after the offset narrowed is never older than one CPP stored before it", () =>
    Effect.gen(function* () {
      // Found in two A/A load sets (workspace task rg3sgb954wcx; run/evidence/x7rvt0z4vg9z/ra-5, 50-disk-candidate, and
      // ra-10, 50-r2-candidate): the service's first page, newest first by CPP's clock, read 10:40:50 10:40:50 10:40:49
      // 10:40:49 10:40:48 10:40:49. The row at :48 was first answered after the offset to CPP's clock narrowed, the one
      // below it before, so its held time fell a second behind an older request's.
      const h = yield* harness()
      const offset = 120_000
      // As in the test above: the middle of CPP's offset is offset - 400 at first, offset + 50 once narrowed.
      yield* TestClock.setTime(1_800_000_000_900)
      h.cpp.offset = offset
      yield* online(h)
      const parent = yield* chat(h)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      const second = 1_800_000_010_000
      const cpp = (at: number) => at + offset - 400
      // Request 1 starts at .900 of a second by the first offset.
      h.cpp.rows = [row(1, { session_ext: uuid, at: cpp(second + 900) })]
      const first = yield* h.connection.requests(parent, { filter: "all" })
      expect(first.items.map((item) => [item.id, item.at])).toEqual([["req-1", second + 900]])

      // The offset narrows; request 2 started 300 ms after request 1 by CPP's clock, which the narrowed offset would put
      // at .750, a second before request 1's held time.
      yield* TestClock.adjust("100 millis")
      yield* h.connection.prompt("req-1")
      h.cpp.rows = [...h.cpp.rows, row(2, { session_ext: uuid, at: cpp(second + 1_200) })]
      const again = yield* h.connection.requests(parent, { filter: "all" })
      expect(again.items.map((item) => item.id)).toEqual(["req-2", "req-1"])
      const [newer, older] = again.items
      // Newest at the top, by the times shown too: never older than the request below it, held at its first time.
      expect(older!.at).toBe(second + 900)
      expect(newer!.at).toBeGreaterThanOrEqual(older!.at)
      expect(Math.floor(newer!.at / 1000)).toBeGreaterThanOrEqual(Math.floor(older!.at / 1000))
      // And held: read again, it stays.
      const third = yield* h.connection.requests(parent, { filter: "all" })
      expect(third.items.map((item) => [item.id, item.at])).toEqual(again.items.map((item) => [item.id, item.at]))
    }),
  )

  it.effect("holds the last ROWS rows read, with their times: one more pushes out the one read longest ago", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const offset = 120_000
      // As in the test above: the middle of CPP's offset is offset - 400 at first, offset + 50 once narrowed.
      yield* TestClock.setTime(1_800_000_000_900)
      h.cpp.offset = offset
      yield* online(h)
      const parent = yield* chat(h)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      const rows = PacerConnection.ROWS
      const second = 1_800_000_010_000
      // ROWS rows on two pages, newest first, so the newest is read first; the one before it is compared with it, and
      // row 950, the first row after the 50 newest, starts at .200 of a second.
      h.cpp.rows = Array.from({ length: rows }, (_, index) =>
        row(index + 1, {
          session_ext: uuid,
          ...(index + 1 === rows - 1 ? { cache_base: rows } : {}),
          ...(index + 1 === rows - 50 ? { at: second + 200 + offset - 400 } : {}),
        }),
      )
      const page = yield* h.connection.requests(parent, { filter: "all", limit: 500 })
      const next = yield* h.connection.requests(parent, { filter: "all", limit: 500, cursor: page.cursor })
      expect(page.items.length + next.items.length).toBe(rows)
      expect(page.items.find((item) => item.id === `req-${rows - 50}`)?.at).toBe(second + 200)
      const reads = (from: number) =>
        h.cpp.seen
          .slice(from)
          .map((item) => item.query.get("request") ?? item.path)
          .toSorted()

      // All of them held: the row it is compared with isn't read.
      let from = h.cpp.seen.length
      expect((yield* h.connection.prompt(`req-${rows - 1}`))?.comparedWith?.id).toBe(`req-${rows}`)
      expect(reads(from)).toEqual([`/pacer/v1/prompts/req-${rows - 1}`])

      // The offset narrows, and the first page is read again, as a TUI showing the chat does: its rows are the last
      // read.
      yield* TestClock.adjust("100 millis")
      yield* h.connection.requests(parent, { filter: "all" })
      h.cpp.rows = [
        ...h.cpp.rows,
        row(rows + 1, { session_ext: uuid, cache_base: rows - 50 }),
        row(rows + 2, { session_ext: uuid, cache_base: rows }),
      ]
      // One row more pushes out the row read longest ago, 950, the first after the 50 read again. 950 is read again when it is
      // needed, as new: its time on the offset now.
      from = h.cpp.seen.length
      expect((yield* h.connection.prompt(`req-${rows + 1}`))?.comparedWith).toEqual({
        id: `req-${rows - 50}`,
        at: second + 200 - 450,
      })
      expect(reads(from)).toEqual([`/pacer/v1/prompts/req-${rows + 1}`, String(rows - 50), `req-${rows + 1}`])
      from = h.cpp.seen.length
      expect((yield* h.connection.prompt(`req-${rows + 2}`))?.comparedWith?.id).toBe(`req-${rows}`)
      expect(reads(from)).toEqual([`/pacer/v1/prompts/req-${rows + 2}`, `req-${rows + 2}`])
    }),
  )

  it.effect("what changed of a listed request reads the request it is compared with beside it, in one round trip", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      const miss = { session_ext: uuid, cache_verdict: "miss", cache_cause: "prefix-changed" }
      h.cpp.rows = [
        row(1, { session_ext: uuid }),
        // Another chat's request, so on none of this chat's pages.
        row(2, { session_id: 9 }),
        row(3, { ...miss, cache_base: 1 }),
        row(5, { ...miss, cache_base: 2 }),
      ]
      h.cpp.prompts.set("req-3", { kept: true, previous: 1, rows: [] })
      h.cpp.prompts.set("req-5", { kept: true, previous: 2, rows: [] })
      yield* h.connection.requests(parent, { filter: "all" })
      const reads = (from: number) =>
        h.cpp.seen
          .slice(from)
          .map((item) => item.query.get("request") ?? item.path)
          .toSorted()

      // Its listed row names the request it is compared with: that one is read while its prompt is.
      const first = h.cpp.seen.length
      h.cpp.holds.add("/pacer/v1/prompts/")
      h.cpp.holds.add("/pacer/v1/monitor/requests")
      const fiber = yield* h.connection.prompt("req-5").pipe(Effect.forkScoped({ startImmediately: true }))
      yield* until("two reads out at once", () => h.cpp.seen.length === first + 2)
      expect(reads(first)).toEqual(["/pacer/v1/prompts/req-5", "2"])
      h.cpp.release()
      expect(yield* Fiber.join(fiber)).toMatchObject({ request: { id: "req-5" }, comparedWith: { id: "req-2" } })
      expect(h.cpp.seen).toHaveLength(first + 2)

      // The one it is compared with was listed too: not read at all.
      const second = h.cpp.seen.length
      expect(yield* h.connection.prompt("req-3")).toMatchObject({ comparedWith: { id: "req-1" } })
      expect(reads(second)).toEqual(["/pacer/v1/prompts/req-3"])
    }),
  )

  it.effect("what changed of a listed request says its verdict as CPP has it now, its chat and account as listed", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* online(h)
      const parent = yield* chat(h)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      h.cpp.rows = [row(1, { session_ext: uuid }), row(2, { session_ext: uuid, cache_verdict: null })]
      h.cpp.prompts.set("req-2", { kept: true, previous: 1, rows: [] })
      yield* h.connection.requests(parent, { filter: "all" })
      // CPP refines the verdict just after listing the request.
      h.cpp.rows = [
        row(1, { session_ext: uuid }),
        row(2, { session_ext: uuid, cache_verdict: "miss", cache_cause: "prefix-changed", cache_base: 1 }),
      ]
      expect(yield* h.connection.prompt("req-2")).toMatchObject({
        request: { id: "req-2", verdict: "miss", sessionID: parent, account: "account-a" },
        comparedWith: { id: "req-1" },
      })
    }),
  )

  // Spec cliproxypacer-step-2, section 4 and the decision of 2026-11-07: CPP records a call of its web tools as a kind
  // 6 row without a request ID (`ext` is empty), and every such row of a chat went by the same empty ID.
  /** A call of CPP's web tools, as CPP records it. */
  const webCall = (id: number, fields: Record<string, unknown> = {}) =>
    row(id, {
      ext: "",
      kind: 6,
      provider: "exa",
      model: "web_search",
      alias: "web_search",
      account: "exa-1",
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write_5m: 0,
      cost_api: 5_000_000,
      cache_verdict: null,
      ...fields,
    })

  it.effect(
    "each web tool call goes by its row, on every page and every read; none has a prompt, so none is read",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* online(h)
        const parent = yield* chat(h)
        const uuid = PacerSessionID.make(parent)
        h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
        h.cpp.rows = [
          row(1, { session_ext: uuid }),
          webCall(2, { session_ext: uuid }),
          webCall(3, { session_ext: uuid }),
          // Were CPP to compare a request with one, what changed names it as the list does.
          row(4, { session_ext: uuid, cache_verdict: "miss", cache_base: 3 }),
          webCall(5, { session_ext: uuid }),
          webCall(6, { session_ext: uuid }),
        ]
        h.cpp.prompts.set("req-4", { kept: true, previous: 3, rows: [] })

        // Two pages of three: two calls on each, every one its own.
        const first = yield* h.connection.requests(parent, { filter: "all", limit: 3 })
        const next = yield* h.connection.requests(parent, { filter: "all", limit: 3, cursor: first.cursor })
        expect([...first.items, ...next.items].map((item) => [item.id, item.kind, item.model])).toEqual([
          ["row:6", "search", "web_search"],
          ["row:5", "search", "web_search"],
          ["req-4", "step", "model-a"],
          ["row:3", "search", "web_search"],
          ["row:2", "search", "web_search"],
          ["req-1", "step", "model-a"],
        ])
        // Read again, they go by the same names.
        expect(
          (yield* h.connection.requests(parent, { filter: "all", limit: 3 })).items.map((item) => item.id),
        ).toEqual(["row:6", "row:5", "req-4"])

        // What changed of a call: none, at once, reading nothing from CPP.
        const reads = h.cpp.seen.length
        for (const id of ["row:6", "row:5", "row:3", "row:2"]) expect(yield* h.connection.prompt(id)).toBeUndefined()
        expect(h.cpp.seen).toHaveLength(reads)
        // A request with an ID reads its own, as before.
        expect(yield* h.connection.prompt("req-4")).toMatchObject({
          request: { id: "req-4", verdict: "miss" },
          comparedWith: { id: "row:3" },
          kept: "all",
        })
        expect(h.cpp.seen.slice(reads).map((item) => item.query.get("request") ?? item.path)).toEqual([
          "/pacer/v1/prompts/req-4",
        ])
      }),
  )

  it.effect("each web tool call keeps the time first answered for it, as the offset to CPP's clock narrows", () =>
    Effect.gen(function* () {
      // As in "a request's time never changes once answered" above: the middle of CPP's offset is offset - 400 at
      // first, offset + 50 once narrowed.
      const h = yield* harness()
      const offset = 120_000
      yield* TestClock.setTime(1_800_000_000_900)
      h.cpp.offset = offset
      yield* online(h)
      const parent = yield* chat(h)
      const uuid = PacerSessionID.make(parent)
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      const second = 1_800_000_010_000
      const cpp = (at: number) => at + offset - 400
      h.cpp.rows = [
        webCall(1, { session_ext: uuid, at: cpp(second + 200) }),
        webCall(2, { session_ext: uuid, at: cpp(second + 3_200) }),
        webCall(3, { session_ext: uuid, at: cpp(second + 5_200) }),
      ]
      const times = (page: Pacer.Requests) => page.items.map((item) => [item.id, item.at])
      expect(times(yield* h.connection.requests(parent, { filter: "all" }))).toEqual([
        ["row:3", second + 5_200],
        ["row:2", second + 3_200],
        ["row:1", second + 200],
      ])

      // A tenth of a second later CPP's answers narrow the offset; a call first answered then is on it, and each one
      // answered before keeps its own time.
      yield* TestClock.adjust("100 millis")
      yield* h.connection.requests(parent, { filter: "all" })
      h.cpp.rows = [...h.cpp.rows, webCall(4, { session_ext: uuid, at: cpp(second + 9_200) })]
      expect(times(yield* h.connection.requests(parent, { filter: "all" }))).toEqual([
        ["row:4", second + 9_200 - 450],
        ["row:3", second + 5_200],
        ["row:2", second + 3_200],
        ["row:1", second + 200],
      ])
    }),
  )
})

describe("PacerConnection cache notices", () => {
  // Spec cliproxypacer-cache-notices, section 1: the notices come from the rows read on CPP's `request` notices. Which
  // rows count and how they are held is tested with the notices alone (notices.test.ts).

  /** Every `pacer.notice.added` from now on, in order. */
  const listen = Effect.fnUntraced(function* (h: Harness) {
    const added: Pacer.Notice[] = []
    yield* h.bus.subscribe([Pacer.Event.NoticeAdded]).pipe(
      Stream.runForEach((event) => Effect.sync(() => void added.push(event.data.notice))),
      Effect.forkScoped({ startImmediately: true }),
    )
    return added
  })

  it.effect(
    "raises a notice for each miss or partial reuse read on a request notice, a subagent's naming its top chat",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const added = yield* listen(h)
        yield* online(h)
        const parent = yield* chat(h)
        const child = yield* chat(h, parent)
        yield* step(h, parent)
        yield* step(h, child)
        yield* until("both held", () => h.lookups.count >= 2)
        h.cpp.rows = [
          // A hit and a ping's miss raise none.
          row(1, { session_ext: PacerSessionID.make(parent) }),
          row(2, { session_ext: PacerSessionID.make(parent), kind: 1, cache_verdict: "miss" }),
          row(3, {
            session_ext: PacerSessionID.make(child),
            subagent: true,
            cache_verdict: "miss",
            cache_cause: "prefix-changed",
            changed_part: "system",
            cache_shortfall: 152_000,
          }),
          row(4, {
            session_ext: PacerSessionID.make(parent),
            kind: 3,
            cache_verdict: "partial",
            cache_cause: "provider",
            cache_shortfall: 18_000,
          }),
        ]
        h.cpp.notice("request", { keys: [1], at: 1 })
        yield* until("noticed", () => added.length === 2)
        yield* settle(h)

        // The read the connection makes anyway: none more.
        expect(seen(h, "/pacer/v1/monitor/requests").map((item) => item.query.toString())).toEqual([
          "limit=50&from=0&totals=0",
        ])
        expect(added.map((notice) => [notice.requestID, notice.sessionID, notice.rootID, notice.verdict])).toEqual([
          ["req-3", child, parent, "miss"],
          ["req-4", parent, parent, "partial"],
        ])
        // CPP's times on this clock, which CPP's `Date` (whole seconds) tells within a second; CPP's clock is this one.
        const listed = yield* h.notices.list()
        for (const notice of listed)
          expect(Math.abs(notice.at - (1_000_000 + Number(notice.requestID.slice(4))))).toBeLessThan(1_000)
        expect(listed.map((notice) => ({ ...notice, at: 0 }))).toEqual([
          {
            requestID: "req-4",
            sessionID: parent,
            rootID: parent,
            model: "model-a",
            provider: "prova",
            verdict: "partial",
            tokens: 18_000,
            cause: "Nothing sent changed; the provider didn't reuse its cache.",
            causeCode: "provider",
            at: 0,
          },
          {
            requestID: "req-3",
            sessionID: child,
            rootID: parent,
            model: "model-a",
            provider: "prova",
            verdict: "miss",
            tokens: 152_000,
            cause: "The system prompt changed since the step before.",
            causeCode: "prefix-changed",
            at: 0,
          },
        ])
      }),
  )

  it.effect("a provider's miss's notice says when the older copy it read was: read by its number when not held", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const added = yield* listen(h)
      yield* online(h)
      const id = yield* chat(h)
      yield* step(h, id)
      yield* until("held", () => h.lookups.count >= 1)
      const uuid = PacerSessionID.make(id)
      h.cpp.rows = [row(1, { session_ext: uuid })]
      h.cpp.notice("request", { keys: [1], at: 1 })
      yield* until("read", () => seen(h, "/pacer/v1/monitor/requests").length === 1)
      yield* settle(h)
      // The next notice's rows: a hit, and a miss that read the first row's prompt, which none of them is.
      h.cpp.rows = [
        ...h.cpp.rows,
        row(2, { session_ext: uuid }),
        row(3, { session_ext: uuid, cache_verdict: "miss", cache_cause: "provider", cache_copy: 1 }),
      ]
      h.cpp.notice("request", { keys: [1], at: 2 })
      yield* until("noticed", () => added.length === 1)
      yield* settle(h)

      expect(seen(h, "/pacer/v1/monitor/requests").map((item) => item.query.toString())).toEqual([
        "limit=50&from=0&totals=0",
        "after=1&limit=500&from=0&totals=0",
        "request=1&limit=1&from=0&totals=0",
      ])
      // At the time CLIProxyPacer has that request at.
      h.cpp.views.set(uuid, chatView(uuid, h.cpp.time(), { session_id: 7 }))
      const listed = yield* h.connection.requests(id, { filter: "all" })
      const copy = { id: "req-1", at: listed.items.find((item) => item.id === "req-1")!.at }
      expect(added[0]?.cause).toBe(Pacer.causeWords({ cause: "provider", copy }))
      expect(added[0]?.cause).toStartWith("The provider read an older copy of the chat, from ")
    }),
  )

  it.effect("raises a notice for a row read after a reconnect, while it is within the lifetime", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const added = yield* listen(h)
      yield* online(h)
      const id = yield* chat(h)
      yield* step(h, id)
      yield* until("held", () => h.lookups.count >= 1)
      const uuid = PacerSessionID.make(id)
      h.cpp.rows = [row(1, { session_ext: uuid, at: h.cpp.time() })]
      h.cpp.notice("request", { keys: [1], at: 1 })
      yield* until("read", () => seen(h, "/pacer/v1/monitor/requests").length === 1)

      // CPP goes away for three hours, recording a miss of the chat at the start and one a minute before it is back.
      h.cpp.failure = { status: 503 }
      h.cpp.end()
      yield* ahead(h, "unreachable", () => status(h).state === "unreachable")
      h.cpp.rows = [...h.cpp.rows, row(2, { session_ext: uuid, cache_verdict: "miss", at: h.cpp.time() })]
      yield* TestClock.adjust("3 hours")
      h.cpp.rows = [...h.cpp.rows, row(3, { session_ext: uuid, cache_verdict: "miss", at: h.cpp.time() - 60_000 })]
      h.cpp.failure = undefined
      yield* ahead(h, "on again", () => status(h).state === "on" && h.cpp.streams() === 1)

      // The rows recorded meanwhile are read at the next request notice: the one within the lifetime raises its notice.
      h.cpp.notice("request", { keys: [1], at: 2 })
      yield* until("read again", () => seen(h, "/pacer/v1/monitor/requests").length === 2)
      yield* until("noticed", () => added.length === 1)
      yield* settle(h)
      expect(seen(h, "/pacer/v1/monitor/requests")[1].query.toString()).toBe("after=1&limit=500&from=0&totals=0")
      expect(added.map((notice) => notice.requestID)).toEqual(["req-3"])
      expect((yield* h.notices.list()).map((notice) => notice.requestID)).toEqual(["req-3"])
    }),
  )

  it.effect("raises the notice of a row CPP recorded before the chat's step was seen here, once it is", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const added = yield* listen(h)
      yield* online(h)
      const early = yield* chat(h)
      h.cpp.rows = [row(1, { session_ext: PacerSessionID.make(early), cache_verdict: "miss" })]
      h.cpp.notice("request", { keys: [1], at: 1 })
      yield* until("read", () => seen(h, "/pacer/v1/monitor/requests").length === 1)
      yield* idle(h)
      yield* settle(h)
      expect(added).toEqual([])

      yield* step(h, early)
      yield* until("noticed", () => added.length === 1)
      expect(added.map((notice) => [notice.requestID, notice.sessionID])).toEqual([["req-1", early]])
    }),
  )

  it.effect(
    "raises none for rows CPP received before the service started, as the first read after a restart lists",
    () =>
      Effect.gen(function* () {
        yield* TestClock.adjust("5 hours")
        const h = yield* harness()
        const added = yield* listen(h)
        yield* online(h)
        const id = yield* chat(h)
        yield* step(h, id)
        yield* until("held", () => h.lookups.count >= 1)
        const now = h.cpp.time()
        h.cpp.rows = [
          row(1, { session_ext: PacerSessionID.make(id), cache_verdict: "miss", at: now - 600_000 }),
          row(2, { session_ext: PacerSessionID.make(id), cache_verdict: "miss", at: now + 1_000 }),
        ]
        h.cpp.notice("request", { keys: [1], at: 1 })
        yield* until("read", () => seen(h, "/pacer/v1/monitor/requests").length === 1)
        yield* until("noticed", () => added.length === 1)
        yield* settle(h)
        expect(added.map((notice) => notice.requestID)).toEqual(["req-2"])
      }),
  )
})

// Blocker news (the workspace's spec docs/specs/blocker-tasks.md, section 4.2): CPP names a chat with news on its key's
// stream, and lists them at each connect; the install holding the chat claims its news, admits what it claimed as one
// queued synthetic message (spec nested-agents, section 5), which wakes an idle chat, then acks it.
describe("PacerConnection news", () => {
  /** A news item as CPP's claim answers it (crates/cpa-server/src/memory/news.rs), with synthetic tasks. */
  const item = (id: string, fields: Json = {}): Json => ({
    id,
    kind: "through",
    task: "task-f",
    blocked: "task-b",
    summary: "Blocker task-f is through",
    text: [
      "The board's news for this chat (CLIProxyPacer, not the person):",
      `- [task-f] 'Fix it', which your [task-b] 'Build it' waits for, is in review, handed in by person-a as role-a: go on with [task-b] (task({id: "task-b", state: "active"})). (${id})`,
    ].join("\n"),
    ...fields,
  })
  const newsPath = (uuid: string) => `/pacer/v1/sessions/${uuid}/news`
  const claims = (h: Harness, uuid: string) => seen(h, newsPath(uuid), "POST")
  const acks = (h: Harness, uuid: string) =>
    seen(h, `${newsPath(uuid)}/told`, "POST").map((item) => (item.body as Json).ids)
  const notice = (h: Harness, ...chats: Array<{ session: string; chat: string | null }>) =>
    h.cpp.notice("news", { sessions: chats.map((chat) => ({ key: 1, ...chat })), at: h.cpp.time() })
  const withNews = (h: Harness) => SubscriptionRef.set(h.catalog, memoryCatalog(0, true))
  /** The ids of the chat's inbox items, in order. */
  const admitted = (h: Harness, sessionID: SessionID) =>
    Effect.map(h.sessions.inbox(sessionID), (items) => items.map((item) => String(item.id)))
  /** Waits until the installs' connects listed the chats with news, so that a test's news come after. */
  const listed = (h: Harness, installs = 1) =>
    until("the news listed", () => seen(h, "/pacer/v1/news").length === installs)

  it.effect(
    "wakes an idle chat CPP names: claims its news, admits them as one steered synthetic message, then acks",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* withNews(h)
        yield* online(h)
        yield* listed(h)
        const sessionID = yield* chat(h)
        const uuid = PacerSessionID.make(sessionID)
        h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1"), item("news-2", { kind: "denied" })] })
        // The ack waits, so the messages are seen admitted before it is answered.
        h.cpp.holds.add(`${newsPath(uuid)}/told`)

        notice(h, { session: uuid, chat: sessionID })
        yield* until("acked", () => acks(h, uuid).length === 1)
        expect(claims(h, uuid)).toHaveLength(1)
        expect(acks(h, uuid)).toEqual([["news-1", "news-2"]])
        const second = String((item("news-2") as { text: string }).text).split("\n")[1]
        expect(yield* h.sessions.inbox(sessionID)).toMatchObject([
          {
            id: expect.stringMatching(/^msg_pacer_news_[0-9a-f]{24}$/),
            type: "synthetic",
            // Steered: a chat that starts work before the message goes in has it at its next step.
            delivery: "steer",
            payload: {
              // The heading both texts share is said once.
              text: `${(item("news-1") as { text: string }).text}\n${second}`,
              description: "Blocker task-f is through; Blocker task-f is through",
              metadata: { source: "pacer.news", ids: ["news-1", "news-2"], kinds: ["through", "denied"] },
            },
          },
        ])
        expect(h.execution.woken).toContain(sessionID)
        h.cpp.release()
        yield* until("told", () => h.cpp.told.size === 2)
      }),
  )

  it.effect("reads the chats with news at each connect, finding one CPP names by its UUID alone", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withNews(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      // A subagent's news goes to its lead's chat, which CPP knows by its UUID only.
      h.cpp.news.set(uuid, { chat: null, items: [item("news-1")] })

      yield* online(h)
      yield* until("acked", () => acks(h, uuid).length === 1)
      expect(seen(h, "/pacer/v1/news")).toHaveLength(1)
      expect(yield* admitted(h, sessionID)).toEqual(["msg_pacer_news_news-1"])
      expect(h.execution.woken).toContain(sessionID)

      // An install that was away claims at its next connect what came meanwhile.
      h.cpp.end()
      h.cpp.news.set(uuid, { chat: null, items: [item("news-1"), item("news-2")] })
      yield* ahead(h, "connected again", () => seen(h, "/pacer/v1/news").length === 2 && h.cpp.streams() === 1)
      yield* until("acked again", () => acks(h, uuid).length === 2)
      expect(acks(h, uuid)).toEqual([["news-1"], ["news-2"]])
    }),
  )

  it.effect("admits a claim answered again once: its message id is made of the items'", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withNews(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1"), item("news-2")] })
      // The ack is lost: CPP keeps the item untold, and the next claim answers it again.
      h.cpp.ackFails = true
      notice(h, { session: uuid, chat: sessionID })
      yield* until("the ack tried", () => acks(h, uuid).length === 1)
      h.cpp.ackFails = false
      notice(h, { session: uuid, chat: sessionID })
      yield* until("acked", () => h.cpp.told.has("news-1"))
      expect(claims(h, uuid)).toHaveLength(2)
      expect(yield* admitted(h, sessionID)).toEqual([expect.stringMatching(/^msg_pacer_news_[0-9a-f]{24}$/)])
    }),
  )

  it.effect("leaves a chat another install holds to that install, on this machine or another", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const other = yield* harness(h.cpp)
      yield* withNews(h)
      yield* withNews(other)
      yield* online(h)
      yield* other.connect()
      yield* until("both on", () => status(other).state === "on" && h.cpp.streams() === 2)
      yield* listed(h, 2)
      const mine = yield* chat(h)
      const theirs = yield* chat(other)
      const uuids = { mine: PacerSessionID.make(mine), theirs: PacerSessionID.make(theirs) }
      h.cpp.news.set(uuids.mine, { chat: mine, items: [item("news-1")] })
      // Named by its UUID alone, which this process has computed for either install.
      h.cpp.news.set(uuids.theirs, { chat: null, items: [item("news-2")] })

      // Every install of the key hears the notice.
      notice(h, { session: uuids.mine, chat: mine }, { session: uuids.theirs, chat: null })
      yield* until("both acked", () => h.cpp.told.size === 2)
      yield* taken(h)
      expect(claims(h, uuids.mine)).toHaveLength(1)
      expect(claims(h, uuids.theirs)).toHaveLength(1)
      expect(h.execution.woken).toEqual([mine])
      expect(other.execution.woken).toEqual([theirs])
      expect(yield* admitted(h, mine)).toEqual(["msg_pacer_news_news-1"])
      expect(yield* admitted(other, theirs)).toEqual(["msg_pacer_news_news-2"])
    }),
  )

  // The workspace's task ag94hmhh608w: a chat moved to another home kept a copy here, archived, which still claimed
  // the board's news and ran steps with the moved chat's session id.
  it.effect("claims nothing for an archived chat, by its id or by its UUID alone, and wakes it never", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withNews(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      yield* h.sessions.archive(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })

      notice(h, { session: uuid, chat: sessionID })
      notice(h, { session: uuid, chat: null })
      yield* taken(h)
      expect(claims(h, uuid)).toHaveLength(0)
      expect(yield* admitted(h, sessionID)).toEqual([])
      expect(h.execution.woken).not.toContain(sessionID)

      // Taken out of the archive, it is this install's again.
      yield* h.sessions.unarchive(sessionID)
      notice(h, { session: uuid, chat: sessionID })
      yield* until("acked", () => acks(h, uuid).length === 1)
      expect(yield* admitted(h, sessionID)).toEqual(["msg_pacer_news_news-1"])
    }),
  )

  /** A subagent's caps that are full: each wake waits, told so, until the test runs it with room. */
  const full = () => {
    const waiting: SubagentCaps.Admit[] = []
    const caps = SubagentCaps.Service.of({
      reserve: () => Effect.succeed(undefined),
      release: () => Effect.void,
      wake: (_, admit) => Effect.sync(() => void waiting.push(admit)).pipe(Effect.andThen(admit(false))),
    })
    return { caps, waiting }
  }

  // The workspace's task d1nf3z10qxkw: a worker woke from a board notice past its lead's cap.
  it.effect(
    "while a chat's parent has no place for it, claims only the news no agent caused, the rest once one frees",
    () =>
      Effect.gen(function* () {
        const caps = full()
        const h = yield* harness(undefined, caps.caps)
        yield* SubscriptionRef.set(h.catalog, memoryCatalog(0, true, false, true))
        yield* online(h)
        yield* listed(h)
        const sessionID = yield* chat(h)
        const uuid = PacerSessionID.make(sessionID)
        h.cpp.news.set(uuid, {
          chat: sessionID,
          items: [item("note-1", { kind: "note", agent: true }), item("verdict-2", { kind: "verdict" })],
        })
        notice(h, { session: uuid, chat: sessionID })
        yield* until("the person's verdict acked", () => acks(h, uuid).length === 1)
        expect(claims(h, uuid).map((claim) => claim.body)).toEqual([{ agents: false }])
        expect(acks(h, uuid)).toEqual([["verdict-2"]])
        expect(yield* admitted(h, sessionID)).toEqual(["msg_pacer_news_verdict-2"])
        expect(h.execution.woken).toEqual([sessionID])

        // A place frees: the wake waiting runs with room and takes the lead's note.
        yield* caps.waiting[0]!(true)
        expect(claims(h, uuid).map((claim) => claim.body)).toEqual([{ agents: false }, {}])
        expect(acks(h, uuid)).toEqual([["verdict-2"], ["note-1"]])
        expect(yield* admitted(h, sessionID)).toEqual(["msg_pacer_news_verdict-2", "msg_pacer_news_note-1"])
      }),
  )

  it.effect("from a CPP that can't hold an agent's news, claims nothing while the parent has no place", () =>
    Effect.gen(function* () {
      const caps = full()
      const h = yield* harness(undefined, caps.caps)
      yield* withNews(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("note-1", { kind: "note", agent: true })] })
      notice(h, { session: uuid, chat: sessionID })
      yield* until("the wake held", () => caps.waiting.length === 1)
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(h.execution.woken).toEqual([])

      yield* caps.waiting[0]!(true)
      expect(acks(h, uuid)).toEqual([["note-1"]])
      expect(h.execution.woken).toEqual([sessionID])
    }),
  )

  it.effect("reads no news from a CPP without them, until its capabilities say it has them", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* SubscriptionRef.set(h.catalog, memoryCatalog(0, false))
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      yield* online(h)
      notice(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      expect(seen(h, "/pacer/v1/news")).toEqual([])
      expect(claims(h, uuid)).toEqual([])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])

      // CPP updated: its capabilities now have news, and what waits is read.
      yield* SubscriptionRef.set(h.catalog, memoryCatalog(1, true))
      yield* until("acked", () => h.cpp.told.has("news-1"))
      expect(seen(h, "/pacer/v1/news")).toHaveLength(1)
      expect(h.execution.woken).toEqual([sessionID])
    }),
  )

  // Rule news (the workspace's spec docs/specs/standing-rules.md, section 3; task rqm4g0gyr046): CPP names a chat with
  // a new, changed or ended rule as `rules`. Nothing is claimed then and nothing wakes; the chat's next step claims it
  // as a working chat's and puts it in at the chat's end as one message. What wakes keeps to its turn's end, as above.
  /** A rule's news as CPP's claim will answer it (crates/cpa-server/src/memory_tools/text.rs, `news_wake`). */
  const rule = (id: string, change: "new" | "changed" | "ended" = "new"): Json => ({
    id,
    kind: "rule",
    task: `rule-${id}`,
    blocked: null,
    summary: change === "new" ? `Rule rule-${id} is new` : `Rule rule-${id} ${change}`,
    text: [
      "The board's news for this chat (CLIProxyPacer, not the person):",
      `- ${change === "new" ? "New" : change === "changed" ? "Changed" : "Ended"} rule [rule-${id}] No big jobs, for stager (the owner, since 3 Dec): no Blender job over 30 GB. (${id})`,
    ].join("\n"),
  })
  const rules = (h: Harness, ...chats: Array<{ session: string; chat: string | null }>) =>
    h.cpp.notice("rules", { sessions: chats.map((chat) => ({ key: 1, ...chat })), at: h.cpp.time() })
  /** The chat's news put in by its steps: its line, text and metadata, in order. */
  const between = (h: Harness, sessionID: SessionID) =>
    Effect.map(h.sessions.messages({ sessionID, order: "asc" }), (messages) =>
      messages.flatMap((message) =>
        message.type === "synthetic" && message.metadata?.source === "pacer.news"
          ? [{ description: message.description, text: message.text, metadata: message.metadata }]
          : [],
      ),
    )
  const bodies = (h: Harness, uuid: string) => claims(h, uuid).map((call) => call.body)

  it.effect("holds a chat named with rule news, waking nothing; its next step puts the rules in as one message", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withNews(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [rule("news-1")] })
      rules(h, { session: uuid, chat: sessionID })
      yield* heartbeat(h)
      // A second rule while the same tool still runs: CPP names the chat again.
      h.cpp.news.set(uuid, { chat: sessionID, items: [rule("news-1"), rule("news-2", "ended")] })
      rules(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])

      // The step under way ended: the next one takes the rules in before its request.
      yield* h.news.between(sessionID)
      expect(bodies(h, uuid)).toEqual([{ working: true }])
      expect(acks(h, uuid)).toEqual([["news-1", "news-2"]])
      const second = String((rule("news-2", "ended") as { text: string }).text).split("\n")[1]
      expect(yield* between(h, sessionID)).toEqual([
        {
          description: "Board news · Rule rule-news-1 is new; Rule rule-news-2 ended",
          // The heading both texts share is said once.
          text: `${(rule("news-1") as { text: string }).text}\n${second}`,
          metadata: {
            source: "pacer.news",
            ids: ["news-1", "news-2"],
            kinds: ["rule", "rule"],
            tasks: ["rule-news-1", "rule-news-2"],
            between: true,
          },
        },
      ])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])
      // Taken: the step after it claims nothing.
      yield* h.news.between(sessionID)
      expect(claims(h, uuid)).toHaveLength(1)
    }),
  )

  // News reaches busy chats (the workspace's spec docs/specs/news-busy-chats.md, task jfgmtzk9prrs): a CPP with
  // `memory.news_steps` names a chat at work; nothing is claimed then, and its next step takes its news in with its
  // rules, at the chat's end, never queued for its turn's end.
  const withSteps = (h: Harness) => SubscriptionRef.set(h.catalog, memoryCatalog(0, true, false, false, true))

  it.effect("puts a working chat's news in at its next step, claiming nothing when CPP names it", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1", { kind: "item" }), rule("news-2")] })
      notice(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])
      // Only its being at work keeps them from waking it: a call to a subagent it waits in moves for them.
      expect(yield* h.waking.has(sessionID)).toBe(true)

      // The tool under way answered: the next step claims the news with the rules, and puts them in before its request.
      yield* h.news.between(sessionID)
      expect(yield* h.waking.has(sessionID)).toBe(false)
      expect(bodies(h, uuid)).toEqual([{ working: true, news: true }])
      expect(acks(h, uuid)).toEqual([["news-1", "news-2"]])
      expect((yield* between(h, sessionID)).map((told) => told.metadata)).toEqual([
        {
          source: "pacer.news",
          ids: ["news-1", "news-2"],
          kinds: ["item", "rule"],
          tasks: ["task-f", "rule-news-2"],
          between: true,
        },
      ])
      // Nothing waits for the turn's end, and nothing wakes the chat.
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])
      // Taken: the step after it claims nothing, and the run's end wakes nothing.
      yield* h.news.between(sessionID)
      expect(claims(h, uuid)).toHaveLength(1)
      h.execution.active.delete(sessionID)
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toHaveLength(1)
      expect(h.execution.woken).toEqual([])
    }),
  )

  // The workspace's task syzacq4r6gcz: on 23 Dec 2026 an alert waited for the hour's wakes, its chat idle when CPP named
  // it. A worker's report started the chat a minute later, and six steps went by without the alert.
  it.effect("puts news its wakes were spent for in at the first step of an idle chat's next turn, waking nothing", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      h.cpp.spent.add(uuid)
      notice(h, { session: uuid, chat: sessionID })
      yield* until("claimed", () => claims(h, uuid).length === 1)
      yield* taken(h)
      expect(bodies(h, uuid)).toEqual([{}])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])

      // Something else starts the chat.
      h.execution.active.add(sessionID)
      expect(yield* h.waking.has(sessionID)).toBe(false)
      yield* h.news.between(sessionID)
      expect(bodies(h, uuid)).toEqual([{}, { working: true, news: true }])
      expect(acks(h, uuid)).toEqual([["news-1"]])
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])
      // Taken: neither the step after it nor the run's end claims, and nothing woke the chat.
      yield* h.news.between(sessionID)
      h.execution.active.delete(sessionID)
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toHaveLength(2)
      expect(h.execution.woken).toEqual([])
    }),
  )

  it.effect("asks once more, at its next step, for an idle chat whose news was told before its claim", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      // A task answer told it: the claim finds nothing.
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      h.cpp.told.add("news-1")
      notice(h, { session: uuid, chat: sessionID })
      yield* until("claimed", () => claims(h, uuid).length === 1)
      yield* taken(h)

      h.execution.active.add(sessionID)
      yield* h.news.between(sessionID)
      expect(bodies(h, uuid)).toEqual([{}, { working: true, news: true }])
      // Nobody is marked for good: the later steps and the run's end claim nothing.
      yield* h.news.between(sessionID)
      yield* h.news.between(sessionID)
      h.execution.active.delete(sessionID)
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toHaveLength(2)
      expect(yield* between(h, sessionID)).toEqual([])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])
    }),
  )

  it.effect("asks once at each end of a run without a step for news still kept back, waking nothing", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      h.cpp.spent.add(uuid)
      notice(h, { session: uuid, chat: sessionID })
      yield* until("claimed", () => claims(h, uuid).length === 1)
      yield* taken(h)

      // Two runs that end before any step: each asks once more, is answered nothing, and leaves the chat marked.
      for (const asked of [2, 3]) {
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
        yield* until("asked again", () => claims(h, uuid).length === asked)
        yield* taken(h)
        expect(claims(h, uuid)).toHaveLength(asked)
      }
      expect(bodies(h, uuid)).toEqual([{}, {}, {}])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])

      // Still marked: its next step has the news.
      h.execution.active.add(sessionID)
      yield* h.news.between(sessionID)
      expect(bodies(h, uuid)).toEqual([{}, {}, {}, { working: true, news: true }])
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])
      expect(h.execution.woken).toEqual([])
    }),
  )

  // CPP names a chat once. The client takes a 502 and a connection that broke for the same failure (`Unreachable`).
  for (const [status, what] of [
    [500, "was answered with an error"],
    [502, "didn't reach CPP"],
  ] as const)
    it.effect(`puts an idle chat's news in at its next step when its claim ${what}, waking nothing`, () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* withSteps(h)
        yield* online(h)
        yield* listed(h)
        const sessionID = yield* chat(h)
        const uuid = PacerSessionID.make(sessionID)
        h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
        h.cpp.claimFails = status
        notice(h, { session: uuid, chat: sessionID })
        yield* until("claimed", () => claims(h, uuid).length === 1)
        yield* taken(h)

        // A run that ends before any step asks once more, and fails again: the chat stays marked.
        yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
        yield* until("asked again", () => claims(h, uuid).length === 2)
        yield* taken(h)
        expect(bodies(h, uuid)).toEqual([{}, {}])
        expect(yield* h.sessions.inbox(sessionID)).toEqual([])

        h.cpp.claimFails = undefined
        h.execution.active.add(sessionID)
        yield* h.news.between(sessionID)
        expect(bodies(h, uuid)).toEqual([{}, {}, { working: true, news: true }])
        expect(acks(h, uuid)).toEqual([["news-1"]])
        expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])
        expect(h.execution.woken).toEqual([])
      }),
    )

  it.effect("puts an agent's news in at a chat's next step while its parent has no place to wake it", () =>
    Effect.gen(function* () {
      const caps = full()
      const h = yield* harness(undefined, caps.caps)
      yield* SubscriptionRef.set(h.catalog, memoryCatalog(0, true, false, true, true))
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, {
        chat: sessionID,
        items: [item("note-1", { kind: "note", agent: true }), item("verdict-2", { kind: "verdict" })],
      })
      notice(h, { session: uuid, chat: sessionID })
      yield* until("the person's verdict acked", () => acks(h, uuid).length === 1)
      expect(yield* admitted(h, sessionID)).toEqual(["msg_pacer_news_verdict-2"])
      expect(yield* h.waking.has(sessionID)).toBe(false)

      // The verdict woke the chat: its first step has the note too.
      h.execution.active.add(sessionID)
      yield* h.news.between(sessionID)
      expect(bodies(h, uuid)).toEqual([{ agents: false }, { working: true, news: true }])
      expect(acks(h, uuid)).toEqual([["verdict-2"], ["note-1"]])
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["note-1"]])
    }),
  )

  it.effect("wakes a working chat with its news once, when its run ends before another step", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      notice(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])

      // Its last step was under way: the run ends, and the chat is woken as an idle one.
      h.execution.active.delete(sessionID)
      yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
      yield* until("acked", () => acks(h, uuid).length === 1)
      expect(bodies(h, uuid)).toEqual([{}])
      expect((yield* h.sessions.inbox(sessionID)).map((queued) => `${queued.id} ${queued.delivery}`)).toEqual([
        "msg_pacer_news_news-1 steer",
      ])
      expect(h.execution.woken).toEqual([sessionID])
      // Its next step finds nothing marked.
      yield* h.news.between(sessionID)
      expect(claims(h, uuid)).toHaveLength(1)
      expect(yield* between(h, sessionID)).toEqual([])
    }),
  )

  it.effect("keeps a working chat marked when its step's claim fails, for the next step", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      notice(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      h.cpp.failure = { status: 500 }
      yield* h.news.between(sessionID)
      h.cpp.failure = undefined
      expect(claims(h, uuid)).toHaveLength(1)
      expect(yield* between(h, sessionID)).toEqual([])
      yield* h.news.between(sessionID)
      expect(acks(h, uuid)).toEqual([["news-1"]])
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])
    }),
  )

  // The gap found building (task jfgmtzk9prrs): a plain claim answers again what a step's claim took and hasn't acked;
  // each item goes in once, whatever claim answers it.
  it.effect("admits nothing a step already put in when a later claim answers it again, and acks it", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      notice(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      // The step's ack is lost: CPP still holds news-1 untold.
      h.cpp.ackFails = true
      yield* h.news.between(sessionID)
      h.cpp.ackFails = false
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])

      // Idle now, named again with news-1 and a new one: only the new one goes in.
      h.execution.active.delete(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1"), item("news-2")] })
      notice(h, { session: uuid, chat: sessionID })
      yield* until("acked", () => h.cpp.told.has("news-1") && h.cpp.told.has("news-2"))
      expect(yield* admitted(h, sessionID)).toEqual(["msg_pacer_news_news-2"])

      // Named once more with news-1 alone (an ack lost again): nothing goes in, nothing wakes, and it is acked.
      const woken = h.execution.woken.length
      h.cpp.told.delete("news-1")
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      notice(h, { session: uuid, chat: sessionID })
      yield* until("acked again", () => h.cpp.told.has("news-1"))
      expect(yield* admitted(h, sessionID)).toEqual(["msg_pacer_news_news-2"])
      expect(h.execution.woken).toHaveLength(woken)
    }),
  )

  // Quiet lines (the workspace's task y5030vqqa60c): news that wakes nobody, as a job's line, waited for the chat's next
  // task answer or prompt, up to half an hour. CPP names the chat as `quiet`, and its next step takes them in.
  const quiet = (h: Harness, ...chats: Array<{ session: string; chat: string | null }>) =>
    h.cpp.notice("quiet", { sessions: chats.map((chat) => ({ key: 1, ...chat })), at: h.cpp.time() })
  const line = (id: string) => item(id, { kind: "job", quiet: true, summary: "Job job-1 ended" })
  const named = Effect.fnUntraced(function* (h: Harness) {
    yield* withSteps(h)
    yield* online(h)
    yield* listed(h)
    const sessionID = yield* chat(h)
    return { sessionID, uuid: PacerSessionID.make(sessionID) }
  })
  const ended = Effect.fnUntraced(function* (h: Harness, sessionID: SessionID) {
    h.execution.active.delete(sessionID)
    yield* h.bus.publish(SessionEvent.Execution.Succeeded, { sessionID })
    yield* taken(h)
  })

  it.effect("puts a quiet line in at a working chat's next step, and moves no call it waits in", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const { sessionID, uuid } = yield* named(h)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [line("news-1"), line("news-2")] })
      quiet(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(yield* h.waking.has(sessionID)).toBe(false)

      yield* h.news.between(sessionID)
      expect(bodies(h, uuid)).toEqual([{ working: true, news: true }])
      expect(acks(h, uuid)).toEqual([["news-1", "news-2"]])
      expect((yield* between(h, sessionID)).map((told) => told.metadata)).toEqual([
        {
          source: "pacer.news",
          ids: ["news-1", "news-2"],
          kinds: ["job", "job"],
          tasks: ["task-f", "task-f"],
          between: true,
        },
      ])
      // Taken: neither the step after it nor the run's end asks, and nothing wakes the chat.
      yield* h.news.between(sessionID)
      yield* ended(h, sessionID)
      expect(claims(h, uuid)).toHaveLength(1)
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])
    }),
  )

  it.effect("leaves an idle chat with a quiet line asleep, asking nothing; what starts it next brings the line", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const { sessionID, uuid } = yield* named(h)
      h.cpp.news.set(uuid, { chat: sessionID, items: [line("news-1")] })
      quiet(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])

      h.execution.active.add(sessionID)
      yield* h.news.between(sessionID)
      expect(bodies(h, uuid)).toEqual([{ working: true, news: true }])
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])
      expect(h.execution.woken).toEqual([])
    }),
  )

  it.effect("lets a chat go to sleep with a quiet line that came after its last step, for its next turn", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const { sessionID, uuid } = yield* named(h)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [line("news-1")] })
      quiet(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      yield* ended(h, sessionID)
      expect(claims(h, uuid)).toEqual([])
      expect(yield* h.sessions.inbox(sessionID)).toEqual([])
      expect(h.execution.woken).toEqual([])

      h.execution.active.add(sessionID)
      yield* h.news.between(sessionID)
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])
    }),
  )

  it.effect("reads the chats with quiet lines at each connect, asking for none of them before their next step", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withSteps(h)
      h.cpp.quietListed = true
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, { chat: null, items: [line("news-1")] })
      yield* online(h)
      yield* listed(h)
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(h.execution.woken).toEqual([])
      yield* h.news.between(sessionID)
      expect(acks(h, uuid)).toEqual([["news-1"]])

      // One that came while the stream was gone.
      h.cpp.end()
      h.cpp.news.set(uuid, { chat: null, items: [line("news-2")] })
      yield* ahead(h, "connected again", () => seen(h, "/pacer/v1/news").length === 2 && h.cpp.streams() === 1)
      yield* taken(h)
      expect(claims(h, uuid)).toHaveLength(1)
      yield* h.news.between(sessionID)
      expect(acks(h, uuid)).toEqual([["news-1"], ["news-2"]])
      expect(h.execution.woken).toEqual([])
    }),
  )

  it.effect("keeps a chat's quiet line for the step after one whose claim failed, and still wakes nothing", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const { sessionID, uuid } = yield* named(h)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [line("news-1")] })
      quiet(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      h.cpp.claimFails = 500
      yield* h.news.between(sessionID)
      h.cpp.claimFails = undefined
      expect(bodies(h, uuid)).toEqual([{ working: true, news: true }])
      expect(yield* h.waking.has(sessionID)).toBe(false)
      // The run's end doesn't take it for news that wakes.
      yield* ended(h, sessionID)
      expect(claims(h, uuid)).toHaveLength(1)
      expect(h.execution.woken).toEqual([])

      h.execution.active.add(sessionID)
      yield* h.news.between(sessionID)
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"]])
    }),
  )

  it.effect("asks once for a quiet line a task answer told first, and puts nothing in", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const { sessionID, uuid } = yield* named(h)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [line("news-1")] })
      quiet(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      h.cpp.told.add("news-1")
      yield* h.news.between(sessionID)
      yield* h.news.between(sessionID)
      expect(claims(h, uuid)).toHaveLength(1)
      expect(yield* between(h, sessionID)).toEqual([])
    }),
  )

  // What lets CPP name chats in a new way without asking which openforge it talks to.
  it.effect("takes an event it doesn't know, and an unknown field of the chats with news, for nothing", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const { sessionID, uuid } = yield* named(h)
      const known = yield* chat(h)
      const other = PacerSessionID.make(known)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1")] })
      h.cpp.news.set(other, { chat: known, items: [item("news-2")] })
      h.cpp.notice("a_later_event", { sessions: [{ key: 1, session: uuid, chat: sessionID }], at: h.cpp.time() })
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(h.execution.woken).toEqual([])
      yield* h.news.between(sessionID)
      expect(claims(h, uuid)).toEqual([])

      h.cpp.notice("news", {
        sessions: [{ key: 1, session: other, chat: known, a_later_field: true }],
        a_later_list: [{ session: uuid, chat: sessionID }],
        at: h.cpp.time(),
      })
      yield* until("acked", () => acks(h, other).length === 1)
      yield* taken(h)
      expect(claims(h, uuid)).toEqual([])
      expect(h.execution.woken).toEqual([known])
    }),
  )

  it.effect("from a CPP without news_steps, claims a working chat's news at once and steers it in", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withNews(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.execution.active.add(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [item("news-1"), rule("news-2")] })
      notice(h, { session: uuid, chat: sessionID })
      yield* until("acked", () => acks(h, uuid).length === 1)
      expect(bodies(h, uuid)).toEqual([{}])
      expect(acks(h, uuid)).toEqual([["news-1"]])
      expect((yield* h.sessions.inbox(sessionID)).map((queued) => `${queued.id} ${queued.delivery}`)).toEqual([
        "msg_pacer_news_news-1 steer",
      ])
      expect(h.execution.woken).toEqual([sessionID])
      // A `news` notice marks nothing: the chat's next step claims nothing.
      yield* h.news.between(sessionID)
      expect(claims(h, uuid)).toHaveLength(1)
      expect(yield* between(h, sessionID)).toEqual([])
    }),
  )

  it.effect("puts each rule in once, however often a claim answers it again", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* withNews(h)
      yield* online(h)
      yield* listed(h)
      const sessionID = yield* chat(h)
      const uuid = PacerSessionID.make(sessionID)
      h.cpp.news.set(uuid, { chat: sessionID, items: [rule("news-1")] })
      // The ack is lost: CPP keeps the rule untold, and the next claim answers it again.
      h.cpp.ackFails = true
      rules(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      yield* h.news.between(sessionID)
      expect(acks(h, uuid)).toEqual([["news-1"]])
      h.cpp.ackFails = false
      h.cpp.news.set(uuid, { chat: sessionID, items: [rule("news-1"), rule("news-2", "changed")] })
      rules(h, { session: uuid, chat: sessionID })
      yield* taken(h)
      yield* h.news.between(sessionID)
      expect(claims(h, uuid)).toHaveLength(2)
      // Both acked, the one already in included; only the new one goes in.
      expect(acks(h, uuid)).toEqual([["news-1"], ["news-1", "news-2"]])
      expect((yield* between(h, sessionID)).map((told) => told.metadata?.ids)).toEqual([["news-1"], ["news-2"]])
      expect(h.cpp.told).toEqual(new Set(["news-1", "news-2"]))
    }),
  )

  it.effect("holds nothing for a chat another install holds, and lists no chat for its rule news alone", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const other = yield* harness(h.cpp)
      yield* withNews(h)
      yield* withNews(other)
      yield* online(h)
      yield* other.connect()
      yield* until("both on", () => status(other).state === "on" && h.cpp.streams() === 2)
      yield* listed(h, 2)
      const theirs = yield* chat(other)
      const uuid = PacerSessionID.make(theirs)
      h.cpp.news.set(uuid, { chat: null, items: [rule("news-1")] })
      rules(h, { session: uuid, chat: null })
      yield* taken(h)
      yield* taken(other)
      // Only the install holding the chat holds it, and only its step claims.
      yield* h.news.between(theirs)
      expect(claims(h, uuid)).toEqual([])
      yield* other.news.between(theirs)
      expect(bodies(h, uuid)).toEqual([{ working: true }])
      expect(yield* between(other, theirs)).toHaveLength(1)

      // A connect lists no chat whose news is a rule alone: nothing wakes it.
      h.cpp.news.set(uuid, { chat: null, items: [rule("news-3")] })
      h.cpp.end()
      yield* ahead(h, "connected again", () => seen(h, "/pacer/v1/news").length >= 4 && h.cpp.streams() === 2)
      yield* settle(h)
      expect(claims(h, uuid)).toHaveLength(1)
      expect(h.execution.woken).toEqual([])
      expect(other.execution.woken).toEqual([])
    }),
  )
})

describe("PacerConnection and the chats' .env values", () => {
  /** A catalog of a CPP that takes the chats' .env values (workspace spec env-redaction, section 4). */
  const redacting = (at: number): PacerModels.Catalog => ({
    at,
    pacer: { compactTokens: ["auto", "before-cold"], webTools: false, redaction: { env: true } },
    models: [],
  })
  /** A model request through PacerEnv's middleware onto the instance, which refuses a digest it does not hold. */
  const request = (h: Harness, place: PacerEnv.Place) =>
    Effect.gen(function* () {
      const sent: string[] = []
      const response = yield* h.env.http(place)(HttpClientRequest.post(`${h.cpp.origin}/v1/messages`), (request) =>
        Effect.sync(() => {
          const digest = request.headers["x-pacer-env"] ?? ""
          sent.push(digest)
          return HttpClientResponse.fromWeb(
            request,
            h.cpp.sets.has(digest)
              ? Response.json({ id: "msg_1" })
              : Response.json(
                  {
                    type: "error",
                    error: { type: "invalid_request_error", code: "env_values_unknown", message: "no set" },
                  },
                  { status: 428 },
                ),
          )
        }),
      )
      return { status: response.status, sent }
    })
  const repository = Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-pacer-env-")).path
    yield* Effect.promise(() => Bun.write(`${root}/.env`, "BUILD_REF=0123456789abcdef0123456789abcdef01234567\n"))
    return { root, deep: true }
  })
  const puts = (h: Harness) => seen(h, "/pacer/v1/redaction/env", "PUT").length

  it.effect("hands a fresh instance every set it holds as the change stream opens again, before the next request", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* SubscriptionRef.set(h.catalog, redacting(0))
      const place = yield* repository
      yield* online(h)
      const first = yield* request(h, place)
      expect(first.status).toBe(200)
      const handed = puts(h)

      // CPP restarts, or the pair fails over: the serving instance holds no set, and the stream ends.
      h.cpp.sets.clear()
      h.cpp.end()
      yield* ahead(h, "the stream open again, the set handed over", () => h.cpp.streams() === 1 && puts(h) > handed)
      const next = yield* request(h, place)
      expect(next).toEqual({ status: 200, sent: [first.sent.at(-1)!] })
    }),
  )

  it.effect("hands a set over before the request that first names it, as when a .env file changed", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* SubscriptionRef.set(h.catalog, redacting(0))
      const place = yield* repository
      yield* online(h)
      expect((yield* request(h, place)).sent).toHaveLength(1)
      yield* Effect.promise(() =>
        Bun.write(`${place.root}/.env`, "BUILD_REF=fedcba9876543210fedcba9876543210fedcba98\n"),
      )
      const changed = yield* request(h, place)
      expect(changed.status).toBe(200)
      expect(changed.sent).toHaveLength(1)
      expect(puts(h)).toBe(2)
    }),
  )

  it.effect("hands nothing to a CPP without the capability as the stream opens", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const place = yield* repository
      yield* online(h)
      // Without the capability the request names no set, and CPP holds none.
      expect((yield* request(h, place)).sent).toEqual([""])
      h.cpp.end()
      yield* ahead(h, "the stream open again", () => h.cpp.streams() === 1)
      yield* settle(h)
      expect(puts(h)).toBe(0)
    }),
  )
})
