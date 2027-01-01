import { PacerModels } from "@opencode/core/pacer/models"
import { Effect } from "effect"

// A stand-in for CLIProxyPacer and the models behind it that offers everything openforge asks for, whether production
// offers it or not: what sleeps behind an offer runs here too. What openforge asks for is read from openforge itself, and
// a route this has no answer for is kept in `unanswered`, so a new offer or route can't go by unseen.

type Json = Record<string, unknown>

/** The names `PacerModels` looks for in capabilities' `memory`, each offered; those with a value of their own keep it. */
export const offers = () => {
  const asked = new Set<string>()
  const values: Json = {
    version: 1,
    entry_characters: 800,
    query_characters: 2000,
    search_limit: 20,
    embedding: null,
  }
  const memory = new Proxy(values, {
    get: (target, key) => {
      if (typeof key !== "string") return undefined
      asked.add(key)
      return key in target ? target[key] : true
    },
    has: () => true,
    getOwnPropertyDescriptor: (target, key) =>
      Object.getOwnPropertyDescriptor(target, key) ?? {
        configurable: true,
        enumerable: true,
        value: true,
      },
  })
  PacerModels.pacerOf({ memory })
  return Object.fromEntries([...asked].map((name) => [name, name in values ? values[name] : true]))
}

/** The tools a model calls here, each with what it is called with. */
const CALLS = { read: { path: "notes.txt" }, recall: { query: "floors" } }

/** What a chat is told where there is something to tell. */
const QUESTIONS = "Your questions the person has not answered yet:\n1. Which wood?"

export interface Asked {
  readonly messages: ReadonlyArray<{
    readonly role: string
    readonly content?: unknown
  }>
}

export const startCpp = Effect.acquireRelease(
  Effect.sync(() => {
    const encoder = new TextEncoder()
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
    const state = {
      /** Whether it has memory at all, with all that goes with it. */
      offering: false,
      /** Whether it has something to tell a chat; without it a search for what was told last finds nothing. */
      telling: false,
      /** The chat's news a claim answers, until they are told. */
      news: new Array<Json>(),
      /** The chat they are for, as CLIProxyPacer names it. */
      named: undefined as { readonly session: string; readonly chat: string } | undefined,
      /** The routes asked for that this has no answer for. */
      unanswered: new Set<string>(),
      /** What the models were asked. */
      asked: new Array<Asked>(),
      /** Every route asked for. */
      routes: new Set<string>(),
      /** How many tools a turn calls, one a step, before it answers. */
      tools: 0,
      /** The tool it calls. */
      tool: "read" as keyof typeof CALLS,
    }
    const memory = offers()
    const task = {
      id: "t1",
      title: "Floors",
      state: "active",
      at: 1,
      worker: null,
    }

    /** The model's answer: a tool's call while the turn has some left, else a few words; a summary when asked for one. */
    const answer = (body: Asked) => {
      state.asked.push(body)
      const summary = JSON.stringify(body.messages.at(-1)?.content ?? "").includes("## Objective")
      const calls = !summary && state.tools > 0
      if (calls) state.tools--
      const block = calls
        ? {
            type: "tool_use",
            id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`,
            name: state.tool,
            input: {},
          }
        : { type: "text", text: "" }
      const deltas = calls
        ? [
            {
              type: "input_json_delta",
              partial_json: JSON.stringify(CALLS[state.tool]),
            },
          ]
        : (summary ? ["## Objective\n- Lay the floors\n", "\n## Next\n- Sand them"] : ["The floors ", "are done."]).map(
            (text) => ({ type: "text_delta", text }),
          )
      const usage = {
        input_tokens: 100,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }
      const events = [
        {
          type: "message_start",
          message: {
            ...{
              id: `msg_${crypto.randomUUID()}`,
              type: "message",
              role: "assistant",
              model: "chat",
              content: [],
            },
            ...{ stop_reason: null, stop_sequence: null, usage },
          },
        },
        { type: "content_block_start", index: 0, content_block: block },
        ...deltas.map((delta) => ({
          type: "content_block_delta",
          index: 0,
          delta,
        })),
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: {
            stop_reason: calls ? "tool_use" : "end_turn",
            stop_sequence: null,
          },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      ]
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      })
    }

    const stream = () => {
      const own: { controller?: ReadableStreamDefaultController<Uint8Array> } = {}
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            own.controller = controller
            streams.add(controller)
            controller.enqueue(encoder.encode(":open\n\n"))
          },
          cancel: () => void (own.controller && streams.delete(own.controller)),
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    }

    const ofMemory = (method: string, rest: string): Json | undefined => {
      const place = { task: "t1", subtask: null }
      const told = (text: string) => (state.telling ? text : null)
      if (rest === "start")
        return {
          text: told("Memory: nothing yet.") ?? "",
          recall: null,
          entries: [],
          said: [],
          place,
        }
      if (rest === "prompt")
        return state.telling
          ? {
              recall: "r1",
              entries: [{ id: "m1" }],
              text: "Near it: m1.",
              memory: "Near it: m1.",
              told: null,
            }
          : { recall: null, entries: [], text: null, memory: null, told: null }
      if (rest === "chat") return { place, check: told("Your task: Floors."), next: null }
      if (rest === "questions" && method === "GET")
        return {
          open: 0,
          unread: 0,
          newest: null,
          items: [],
          text: told(QUESTIONS) ?? "",
        }
      if (rest === "questions") return { open: 0, unread: 0, newest: null, unknown: [] }
      if (rest === "owed") return { owed: [] }
      if (rest === "orders") return { text: null }
      if (rest === "files") return { notice: null }
      if (rest === "tasks/t1") return { task, changes: [], subtasks: [] }
      if (rest === "tasks/t1/ended") return { text: null }
      if (rest.startsWith("recalls/"))
        return {
          recall: {
            id: "r1",
            kind: "prompt",
            query: "q",
            entries: [],
            meaning: true,
            at: 1,
            after: null,
            labels: [],
          },
        }
      return undefined
    }

    const route = (
      method: string,
      path: string,
      body: unknown,
    ): Response | Json | ReadonlyArray<unknown> | undefined => {
      if (path === "/healthz") return {}
      if (path === "/v1/models")
        return {
          data: [{ id: "chat", owned_by: "anthropic", context_length: 200_000 }],
        }
      if (path === "/v1/messages") return answer(body as Asked)
      if (path === "/pacer/v1/capabilities")
        return {
          pacer: {
            compact_tokens: ["auto", "before-cold"],
            web_tools: { tools: "/pacer/v1/tools" },
            ...(state.offering ? { memory } : {}),
            freeze_prompt: true,
            tools: {},
            redaction: { env: true },
          },
          providers: [{ provider: "claude", login: "oauth", accounts: 1 }],
          models: [
            {
              id: "chat",
              routes: [
                {
                  provider: "claude",
                  login: "oauth",
                  accounts: 1,
                  context_length: 200_000,
                  max_output: 32_000,
                },
              ],
            },
          ],
        }
      if (path === "/pacer/v1/models") return { models: [], manual: [], settings: [] }
      if (path === "/pacer/v1/state") return { meters: [], sessions: { items: [] }, live: {} }
      if (path === "/pacer/v1/meters") return []
      if (path === "/pacer/v1/stream") return stream()
      // One that connects later than a notice went out has the news from this list.
      if (path === "/pacer/v1/news")
        return { sessions: state.named && state.news.length > 0 ? [state.named] : [], quiet: [] }
      if (path === "/pacer/v1/tools")
        return {
          version: "1",
          tools: {
            claude: state.offering
              ? [
                  {
                    name: "recall",
                    description: "Finds what memory holds",
                    input_schema: { type: "object", properties: { query: { type: "string" } } },
                  },
                ]
              : [],
            responses: [],
            chat: [],
          },
          meta: { recall: { title: "Recall", permission: "recall", subject: [], read_only: true } },
        }
      if (path === "/pacer/v1/tools/recall")
        return {
          text: "m1: oak",
          data: {},
          error: null,
          metadata: { project: "p1", recall: "r2", entries: ["m1"] },
        }
      if (path === "/pacer/v1/redaction/env") return new Response(null, { status: 204 })
      if (path === "/pacer/v1/monitor/requests") return { items: [], next: null }
      if (path === "/pacer/v1/attention" || path === "/pacer/v1/reviews") return { items: [] }
      if (path === "/pacer/v1/reviews/held") return { on: false, count: 0, items: [] }
      if (path === "/pacer/v1/chats/calls" || path === "/pacer/v1/chats/idle") return {}
      if (path === "/pacer/v1/memory/texts") return { unavailable: "Memory is away.", refused: "No task." }
      if (path === "/pacer/v1/settings") return { items: [] }
      const session = path.match(/^\/pacer\/v1\/sessions(?:\/([^/]+)(?:\/(.+))?)?$/)
      if (session) {
        if (session[1] === undefined) return { items: [] }
        if (session[2] === undefined) return { id: session[1] }
        if (session[2] === "events") return {}
        if (session[2] === "news") return { items: state.news }
        if (session[2] === "news/told") return { told: state.news.splice(0).length }
      }
      const kept = path.match(/^\/pacer\/v1\/memory\/[^/]+\/(.+)$/)
      return kept ? ofMemory(method, kept[1]!) : undefined
    }

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url)
        const text = request.method === "GET" ? "" : await request.text()
        const named = `${request.method} ${pathname.replace(/(sessions|memory|recalls)\/[^/]+/g, "$1/…")}`
        state.routes.add(named)
        const answer = route(request.method, pathname, text ? JSON.parse(text) : undefined)
        if (answer instanceof Response) return answer
        if (answer !== undefined) return Response.json(answer)
        state.unanswered.add(named)
        return Response.json({ error: { type: "not_found", message: named } }, { status: 404 })
      },
    })
    return {
      state,
      server,
      url: `http://127.0.0.1:${server.port}/v1`,
      /** Sends a notice on the change stream. */
      tell: (event: string, data: unknown) => {
        for (const each of streams) each.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      },
    }
  }),
  (cpp) => Effect.promise(() => cpp.server.stop(true)),
)
