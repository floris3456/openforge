import path from "node:path"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { catalogOf } from "../../core/test/memory/fixture"
import { ServerFetch } from "../src/fetch"

// A question of a chat's, from the person's answer to it in place to what the model and CLIProxyPacer get (the
// workspace's `docs/specs/questions.md`), against a stand-in for both.

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Headers
  readonly body?: any
}
const KEY = ["questions", "test", "key"].join("-")

const entry = (id: string, kind: string, at: number) => ({
  id,
  kind,
  headline: `About ${id}`,
  text: `What ${id} says.`,
  basis: "Said in chat.",
  by: { person: "Main", role: "planner", chat: "ses_planner" },
  at,
})

const setup = Effect.fnUntraced(function* (options: {
  readonly offered: boolean
  readonly replies?: boolean
  /** Keeps its store in a file, `store`. */
  readonly stored?: boolean
}) {
  const seen: Seen[] = []
  const state = { own: "", reply: ["Well."] }
  const cpp = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const url = new URL(request.url)
          const sent = request.method === "POST" ? await request.json() : undefined
          seen.push({ method: request.method, path: url.pathname + url.search, headers: request.headers, body: sent })
          if (url.pathname.endsWith("/questions") && request.method === "GET")
            return Response.json({
              open: 2,
              unread: 1,
              newest: 5_000,
              ...(url.searchParams.has("chat") ? { text: state.own } : {}),
              items: url.searchParams.has("chat")
                ? []
                : [
                    {
                      id: "a.1",
                      source: "reply",
                      project: { id: "p", name: "Shop" },
                      chat: { id: "ses_other", session: "3f", title: "Floors" },
                      at: 5_000,
                      read: null,
                      line: "Which wood?",
                      text: "Which wood?\n\nOak or ash.",
                      message: null,
                    },
                    {
                      id: "t.1.2",
                      source: "review",
                      project: { id: "p", name: "Shop" },
                      at: 4_000,
                      read: 4_500,
                      line: "Keep it?",
                      text: "Keep it?",
                      options: ["Yes", "No"],
                      task: { id: "7rm9fa7ctm35", title: "Clips" },
                      step: null,
                      round: 1,
                      item: 2,
                    },
                  ],
            })
          if (url.pathname.endsWith("/replies")) {
            const asked = (id: number, text: string, more: object) => ({
              ...{ id, at: 9_000 - id, chat: "ses_other", session: "3f", chat_title: "Floors", for: "person", text },
              ...{ tag: null, message: null, agent: null, depth: 0, step: null, ...more },
            })
            return Response.json({
              replies: [
                asked(1, "[person: question] Which wood?\n\nOak or ash.", {
                  tag: "question",
                  message: "msg_asked",
                  question: { id: "a.1", state: "dismissed", read: 4_000 },
                }),
                asked(2, "[person: decision] Which doors?", {
                  tag: "question",
                  question: { id: "a.2", state: "answered", answered_by: "chat", read: null },
                }),
                asked(3, "Oak it is.\n[answered: 1]", { for: null, chat: "3f2a", chat_title: null }),
              ],
              total: Number(url.searchParams.get("offset") ?? 0) + 3 + (url.searchParams.has("q") ? 0 : 1),
              limit: 50,
              offset: 0,
              searched: "list",
            })
          }
          if (url.pathname.endsWith("/rules"))
            return Response.json({
              rules: [{ id: "r1", title: "No squeaks", text: "Screw every board.", author: "the lead", at: 1_000 }],
            })
          if (url.pathname.endsWith("/recall"))
            return Response.json({ entries: [entry("m1", "verified", 3_000), entry("d1", "decision", 2_000)] })
          if (url.pathname.endsWith("/entries"))
            return Response.json(
              url.searchParams.get("kind") === "decision"
                ? { entries: [entry("d2", "decision", 4_000), entry("d1", "decision", 500)], next: "more" }
                : url.searchParams.has("cursor")
                  ? { entries: [entry("m1", "verified", 3_000), entry("d1", "decision", 2_000)], next: null }
                  : { entries: [entry("d2", "decision", 4_000)], next: "older" },
            )
          if (url.pathname.endsWith("/questions"))
            return Response.json({ open: 1, unread: 0, newest: null, unknown: ["gone"] })
          if (!url.pathname.endsWith("/chat/completions"))
            return Response.json({ error: { type: "not_found" } }, { status: 404 })
          const chunk = (delta: object, finish: string | null = null) =>
            `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
          return new Response(
            `${state.reply.map((content) => chunk({ role: "assistant", content })).join("")}${chunk({}, "stop")}data: [DONE]\n\n`,
            {
              headers: { "content-type": "text/event-stream" },
            },
          )
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const directory = (yield* tmpdirScoped()).path
  yield* Effect.promise(() => initRepo(directory))
  const store = options.stored ? path.join((yield* tmpdirScoped()).path, "store.db") : ":memory:"
  const endpoint = PacerEndpoint.resolve({ baseURL: `http://127.0.0.1:${cpp.port}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, {
    questions: options.offered,
    projectReplies: options.replies ?? options.offered,
    inspect: true,
    tools: false,
    prompt: false,
  })
  const { handler } = yield* ServerFetch.makeWithContext(
    {
      app: { version: "test" },
      database: { path: store },
      fs: { filewatcher: false },
      models: { fetch: false },
      config: {
        content: JSON.stringify({
          providers: {
            cliproxypacer: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { apiKey: KEY, baseURL: `http://127.0.0.1:${cpp.port}/v1` },
              models: { chat: { capabilities: { tools: true, input: ["text"], output: ["text"] } } },
            },
          },
        }),
      },
    },
    {
      overrides: [
        PacerEndpoint.node.replace(
          makeGlobalNode({
            service: PacerEndpoint.Service,
            layer: Layer.succeed(
              PacerEndpoint.Service,
              PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.make(endpoint) }),
            ),
            deps: [],
          }),
        ),
        PacerModels.node.replace(
          makeGlobalNode({
            service: PacerModels.Service,
            layer: Layer.succeed(
              PacerModels.Service,
              PacerModels.Service.of({
                get: () => Effect.succeed(catalog),
                changes: () => Stream.empty,
                refresh: () => Effect.void,
              }),
            ),
            deps: [],
          }),
        ),
      ],
    },
  )
  const send = (method: string, route: string, body?: unknown) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${route}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      const text = await response.text()
      return { status: response.status, body: text === "" ? undefined : JSON.parse(text) }
    })
  const session: string = (yield* send("POST", "/api/session", {
    location: { directory },
    model: { id: "chat", providerID: "cliproxypacer" },
  })).body.data.id
  const say = Effect.fnUntraced(function* (text: string, answers?: object, about?: object) {
    yield* send("POST", `/api/session/${session}/prompt`, {
      text,
      sender: "person",
      ...(answers && { metadata: { openforge_answers: answers } }),
      ...(about && { metadata: { openforge_about: about } }),
    })
    yield* send("POST", `/api/experimental/session/${session}/wait`)
  })
  const steps = () =>
    seen.filter((one) => one.path.endsWith("/chat/completions") && one.headers.get("x-pacer-kind") === null)
  const texts = (step: Seen | undefined): string[] =>
    (step?.body.messages ?? []).flatMap((message: { role: string; content: any }) =>
      message.role !== "user"
        ? []
        : typeof message.content === "string"
          ? [message.content]
          : message.content.map((part: { text: string }) => part.text),
    )
  /** What each reply says as a client reads it. */
  const replies = Effect.map(send("GET", `/api/session/${session}/message?limit=100&order=asc`), ({ body }) =>
    body.data.flatMap((message: { type: string; content?: { type: string; text: string }[] }) =>
      message.type === "assistant"
        ? [(message.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")]
        : [],
    ),
  )
  /** The events a client is sent, as they come. */
  const follow = Effect.gen(function* () {
    const events: string[] = []
    const feed = (yield* Effect.promise(() =>
      handler(new Request("http://opencode.local/api/event")),
    )).body!.getReader()
    void (async () => {
      const decoder = new TextDecoder()
      for (let next = await feed.read(); !next.done; next = await feed.read()) events.push(decoder.decode(next.value))
    })().catch(() => undefined)
    yield* Effect.addFinalizer(() => Effect.promise(() => feed.cancel()))
    return events
  })
  return { seen, state, store, session, send, say, steps, texts, replies, follow }
})

it.live(
  "an answer in place reaches the model under its question, and CLIProxyPacer at once and with the turn's steps",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      yield* test.say("Oak.", { question: "a.1", message: "msg_asked", line: "Which wood?" })
      const step = test.steps()[0]!
      expect(test.texts(step).join("\n")).toContain('The person\'s answer to your question "Which wood?":\nOak.')
      expect(step.headers.get("x-pacer-answers")).toBe("a.1")
      const messages = (yield* test.send("GET", `/api/session/${test.session}/message?limit=20&order=asc`)).body.data
      const of = (type: string) => messages.filter((message: { type: string }) => message.type === type)
      expect(step.headers.get("x-pacer-message")).toBe(of("assistant")[0].id)
      // The person's words stay as he sent them, with what they answer beside them.
      expect(of("user")[0]).toMatchObject({
        text: "Oak.",
        metadata: { openforge_answers: { question: "a.1", message: "msg_asked", line: "Which wood?" } },
      })
      const told = test.seen.filter((one) => one.method === "POST" && one.path.endsWith("/questions"))
      expect(told.map((one) => one.body)).toEqual([{ ids: ["a.1"], what: "answered" }])

      yield* test.say("And the doors?")
      expect(test.steps()[1]!.headers.get("x-pacer-answers")).toBeNull()
    }),
  60_000,
)

it.live(
  "a message about a reply reaches the model under that reply's line, and closes no question",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      const about = { message: "msg_floor", line: "The floor is laid in both woods" }
      yield* test.say("Take the lighter one.", undefined, about)
      const step = test.steps()[0]!
      expect(test.texts(step).join("\n")).toContain(
        'The person writes about your reply "The floor is laid in both woods":\nTake the lighter one.',
      )
      expect(step.headers.get("x-pacer-answers")).toBeNull()
      const messages = (yield* test.send("GET", `/api/session/${test.session}/message?limit=20&order=asc`)).body.data
      expect(messages.find((message: { type: string }) => message.type === "user")).toMatchObject({
        text: "Take the lighter one.",
        metadata: { openforge_about: about },
      })
      expect(test.seen.filter((one) => one.method === "POST" && one.path.endsWith("/questions"))).toEqual([])
    }),
  60_000,
)

const LIST = "Your questions still open to the person.\n1. 29 Dec 14:05 UTC: Which wood?"

it.live(
  "a turn starts with the chat's open questions, told again only once they changed",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      const listed = () => test.texts(test.steps().at(-1)).filter((text) => text.includes("Your questions"))
      yield* test.say("one")
      expect(listed()).toEqual([])
      test.state.own = LIST
      yield* test.say("two", { question: "b.2", line: "Which roof?" })
      expect(listed()).toHaveLength(1)
      expect(listed()[0]).toContain(LIST)
      const read = test.seen.findLast((one) => one.method === "GET" && one.path.includes("/questions?chat="))!
      expect(read.path).toContain(`chat=${test.session}`)
      expect([read.headers.get("x-pacer-sender"), read.headers.get("x-pacer-answers")]).toEqual(["person", "b.2"])
      yield* test.say("three")
      expect(listed()).toHaveLength(1)
      test.state.own = `${LIST}\n2. 29 Dec 15:05 UTC: Which doors?`
      yield* test.say("four")
      expect(listed()).toHaveLength(2)
    }),
  60_000,
)

it.live(
  "a long chat's turn looks for its list of open questions only since its latest compaction",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true, stored: true })
      yield* test.say("one")
      // Thousands of notices before a compaction, none of which can be read as JSON: a statement that looks into one of
      // them fails, and with it what the turn does.
      yield* Effect.sync(() => {
        const db = new Database(test.store)
        db.run("pragma busy_timeout = 5000")
        db.run(
          `with recursive n(i) as (select 1 union all select i + 1 from n where i < 5000)
          insert into session_message (id, session_id, type, seq, time_created, time_updated, data)
          select 'msg_old_' || i, ?, 'synthetic', -1 - i, 1, 1, '{' from n`,
          [test.session],
        )
        db.run(
          `insert into session_message (id, session_id, type, seq, time_created, time_updated, data)
          values ('msg_old_compaction', ?, 'compaction', -1, 1, 1, ?)`,
          [
            test.session,
            JSON.stringify({ status: "completed", reason: "auto", summary: "## Objective\n- Floors", time: { created: 1 } }),
          ],
        )
        db.close()
      })
      test.state.own = LIST
      test.state.reply = ["Oak it is.\n[answered: 1]"]
      yield* test.say("two")
      expect(test.texts(test.steps().at(-1)).filter((text) => text.includes("Your questions"))).toHaveLength(1)
      const newest = (yield* test.send("GET", `/api/session/${test.session}/message?limit=3&order=desc`)).body.data
      expect(newest.find((message: { type: string }) => message.type === "assistant").content).toMatchObject([
        { type: "text", text: "Oak it is." },
      ])
      yield* test.say("three")
      expect(test.texts(test.steps().at(-1)).filter((text) => text.includes("Your questions"))).toHaveLength(1)
    }),
  60_000,
)

it.live(
  "the agent's line that a question is answered closes it, and reaches no client, not even in part",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      const events = yield* test.follow
      // In a chat that was given no list it is ordinary text.
      test.state.reply = ["Fine.\n[answered: 1]"]
      yield* test.say("one")
      expect(yield* test.replies).toEqual(["Fine.\n[answered: 1]"])

      test.state.own = LIST
      const from = events.length
      test.state.reply = ["Oak it is.\n", "[ans", "wered: 1", "]\n", "The `[answered: 2]` line stays here."]
      yield* test.say("Take oak, by the way.")
      expect((yield* test.replies).at(-1)).toBe("Oak it is.\nThe `[answered: 2]` line stays here.")
      const closed = () =>
        test.seen.filter((one) => one.method === "POST" && one.path.endsWith("/questions")).map((one) => one.body)
      expect(closed()).toEqual([{ chat: test.session, numbers: [1], what: "answered" }])
      expect(events.slice(from).join("")).toContain("Oak it is.")
      expect(events.slice(from).join("")).not.toMatch(/\[ans[^w]|\[answered: 1/)

      // At a reply's end, two at once.
      test.state.reply = ["Both, then.\n\n", "[answered: 1, 2]"]
      yield* test.say("And the green doors.")
      expect((yield* test.replies).at(-1)).toBe("Both, then.")
      expect(closed().at(-1)).toEqual({ chat: test.session, numbers: [1, 2], what: "answered" })
    }),
  60_000,
)

it.live(
  "the routes list the project's open questions and say what the person did with them",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      const route = `/api/experimental/pacer/chat/${test.session}/questions`
      const listed = yield* test.send("GET", route)
      expect(listed).toMatchObject({
        status: 200,
        body: {
          data: {
            open: 2,
            unread: 1,
            items: [
              { id: "a.1", sessionID: "ses_other", title: "Floors", line: "Which wood?" },
              {
                id: "t.1.2",
                options: ["Yes", "No"],
                review: { task: "7rm9fa7ctm35", title: "Clips", round: 1, item: 2 },
              },
            ],
          },
        },
      })
      expect(listed.body.data.items[0]).not.toHaveProperty("read")
      expect(yield* test.send("POST", route, { ids: ["a.1", "gone"], what: "dismissed" })).toEqual({
        status: 200,
        body: { data: { open: 1, unread: 0, unknown: ["gone"] } },
      })
      expect(test.seen.at(-1)).toMatchObject({ method: "POST", body: { ids: ["a.1", "gone"], what: "dismissed" } })
      expect((yield* test.send("GET", "/api/experimental/pacer/features")).body.data.questions).toBe(true)
    }),
  60_000,
)

it.live(
  "the project's decisions come with every standing rule, its memories alone, and a search finds both",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      const read = (query: string) =>
        Effect.map(
          test.send("GET", `/api/experimental/pacer/chat/${test.session}/entries?${query}`),
          ({ body }) => body.data,
        )
      const ids = (page: { items: { id: string }[] }) => page.items.map((item) => item.id)
      const decisions = yield* read("part=decisions")
      expect(ids(decisions)).toEqual(["d2", "r1", "d1"])
      expect(decisions).toMatchObject({
        next: "more",
        items: [
          {
            kind: "decision",
            headline: "About d2",
            text: "What d2 says.",
            basis: "Said in chat.",
            by: "Main (planner)",
            sessionID: "ses_planner",
          },
          { kind: "rule", headline: "No squeaks", by: "the lead" },
          {},
        ],
      })
      expect(ids(yield* read("part=decisions&cursor=more"))).toEqual(["d2", "d1"])
      // A page without a memory is read past.
      const memories = yield* read("part=memories")
      expect(ids(memories)).toEqual(["m1"])
      expect(memories).not.toHaveProperty("next")
      expect(ids(yield* read("search=oak%20floor"))).toEqual(["m1", "d1"])
      expect(test.seen.at(-1)!.path).toContain("/recall?q=oak+floor")
    }),
  60_000,
)

it.live(
  "the replies of the project's main chats come by label and by search, a question with what became of it",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      const route = `/api/experimental/pacer/chat/${test.session}/replies`
      const page = yield* test.send("GET", `${route}?label=question`)
      expect(page).toMatchObject({
        status: 200,
        body: {
          data: {
            next: "3",
            items: [
              {
                sessionID: "ses_other",
                title: "Floors",
                label: "question",
                text: "Which wood?\n\nOak or ash.",
                messageID: "msg_asked",
                question: { id: "a.1", state: "dismissed" },
              },
              { label: "question", text: "Which doors?", question: { id: "a.2", state: "answered" } },
              // What was said to openforge alone is taken out here too.
              { text: "Oak it is." },
            ],
          },
        },
      })
      expect(page.body.data.items[1]).not.toHaveProperty("messageID")
      expect(page.body.data.items[2]).not.toHaveProperty("sessionID")
      expect(page.body.data.items[2]).not.toHaveProperty("label")
      expect(test.seen.at(-1)!.path).toMatch(/\/pacer\/v1\/memory\/[^/]+\/replies\?tag=question&for=person&limit=50$/)
      yield* test.send("GET", `${route}?label=question&cursor=3`)
      expect(test.seen.at(-1)!.path).toEndWith("limit=50&offset=3")
      expect((yield* test.send("GET", `${route}?search=oak%20floor`)).body.data).not.toHaveProperty("next")
      expect(test.seen.at(-1)!.path).toEndWith("/replies?q=oak+floor&limit=50")
      expect((yield* test.send("GET", "/api/experimental/pacer/features")).body.data.replies).toBe(true)
    }),
  60_000,
)

it.live(
  "a CLIProxyPacer that gives no project's replies isn't asked for them",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true, replies: false })
      expect((yield* test.send("GET", `/api/experimental/pacer/chat/${test.session}/replies`)).status).toBe(503)
      expect(test.seen.filter((one) => one.path.includes("/replies"))).toEqual([])
    }),
  60_000,
)

it.live(
  "a CLIProxyPacer without questions is asked nothing and gets no new header; the model still sees the quote",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: false })
      yield* test.say("Oak.", { question: "a.1", line: "Which wood?" })
      const step = test.steps()[0]!
      expect(test.texts(step).join("\n")).toContain('question "Which wood?"')
      expect([step.headers.get("x-pacer-answers"), step.headers.get("x-pacer-message")]).toEqual([null, null])
      expect(test.seen.filter((one) => one.path.includes("/questions"))).toEqual([])
      expect((yield* test.send("GET", `/api/experimental/pacer/chat/${test.session}/questions`)).status).toBe(503)
    }),
  60_000,
)
