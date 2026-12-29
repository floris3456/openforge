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

const setup = Effect.fnUntraced(function* (options: { readonly offered: boolean }) {
  const seen: Seen[] = []
  const state = { text: "" }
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
              text: url.searchParams.has("chat") ? state.text : undefined,
              items: [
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
          if (url.pathname.endsWith("/questions"))
            return Response.json({ open: 1, unread: 0, newest: null, unknown: ["gone"] })
          if (!url.pathname.endsWith("/chat/completions"))
            return Response.json({ error: { type: "not_found" } }, { status: 404 })
          const chunk = (delta: object, finish: string | null = null) =>
            `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
          return new Response(`${chunk({ role: "assistant", content: "Well." })}${chunk({}, "stop")}data: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  const directory = (yield* tmpdirScoped()).path
  yield* Effect.promise(() => initRepo(directory))
  const endpoint = PacerEndpoint.resolve({ baseURL: `http://127.0.0.1:${cpp.port}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { questions: options.offered, tools: false, prompt: false })
  const { handler } = yield* ServerFetch.makeWithContext(
    {
      app: { version: "test" },
      database: { path: ":memory:" },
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
  const say = Effect.fnUntraced(function* (text: string, answers?: object) {
    yield* send("POST", `/api/session/${session}/prompt`, {
      text,
      sender: "person",
      ...(answers && { metadata: { openforge_answers: answers } }),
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
  return { seen, state, session, send, say, steps, texts }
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
  "a turn starts with the chat's open questions, told again only once they changed",
  () =>
    Effect.gen(function* () {
      const test = yield* setup({ offered: true })
      const list = "Your questions the person hasn't answered or dismissed yet.\n- 29 Dec 14:05: Which wood?"
      yield* test.say("one")
      expect(test.texts(test.steps().at(-1)).join("\n")).not.toContain("Your questions")
      test.state.text = list
      yield* test.say("two", { question: "b.2", line: "Which doors?" })
      expect(test.texts(test.steps().at(-1)).filter((text) => text.includes(list))).toHaveLength(1)
      const read = test.seen.findLast((one) => one.method === "GET" && one.path.includes("/questions?chat="))!
      expect(read.path).toContain(`chat=${test.session}`)
      expect([read.headers.get("x-pacer-sender"), read.headers.get("x-pacer-answers")]).toEqual(["person", "b.2"])
      yield* test.say("three")
      expect(test.texts(test.steps().at(-1)).filter((text) => text.includes(list))).toHaveLength(1)
      test.state.text = `${list}\n- 28 Dec 09:12: Which doors?`
      yield* test.say("four")
      expect(test.texts(test.steps().at(-1)).filter((text) => text.includes("Your questions"))).toHaveLength(2)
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
              { id: "a.1", source: "reply", chat: { id: "ses_other", title: "Floors" }, line: "Which wood?" },
              { id: "t.1.2", source: "review", options: ["Yes", "No"], task: { title: "Clips" }, round: 1, item: 2 },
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
