import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { VideoGeneration } from "@opencode/core/video-generation"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { serveRoutes } from "./routes"

/** A model that streams a few words and stops, as an OpenAI-compatible server does; it waits for what `asked` gives. */
export const fakeModel = (asked: (text: string) => unknown = () => {}) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          // What CLIProxyPacer is asked besides the model.
          if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 })
          const sent = (await request.json()) as { messages: Array<{ role: string; content?: unknown }> }
          const last = sent.messages.at(-1)
          await asked(JSON.stringify(sent.messages))
          const chunk = (delta: object, finish: string | null = null) =>
            `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
          const usage = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\n`
          if (last?.role === "user" && JSON.stringify(last.content).includes("use the tool"))
            return new Response(
              [
                chunk({
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "read", arguments: JSON.stringify({ path: "notes.txt" }) },
                    },
                  ],
                }),
                chunk({}, "tool_calls"),
                usage,
                "data: [DONE]\n\n",
              ].join(""),
              { headers: { "content-type": "text/event-stream" } },
            )
          if (last?.role === "tool") expect(JSON.stringify(last.content)).toContain("a note")
          const body = [chunk({ role: "assistant", content: "" })]
          for (let i = 0; i < 5; i++) body.push(chunk({ content: `word${i} ` }))
          body.push(chunk({}, "stop"), usage, "data: [DONE]\n\n")
          return new Response(body.join(""), { headers: { "content-type": "text/event-stream" } })
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )

/** Writes the settings of a server in `directory` whose models are the fake one's. */
export const configure = (directory: string, port: number, provider = "fake", settings: object = {}) =>
  fs.writeFile(
    path.join(directory, "opencode.json"),
    JSON.stringify({
      ...settings,
      providers: {
        [provider]: {
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { apiKey: "fake", baseURL: `http://127.0.0.1:${port}/v1` },
          models: { chat: {} },
        },
      },
    }),
  )

/** A chat of a server of its own, whose turns a fake model answers, with the store at `store`. */
export const chat = (
  store: (tmp: string) => string,
  provider = "fake",
  /** Told what the model is sent, as it comes. */
  asked?: (text: string) => unknown,
  options: {
    readonly overrides?: LayerNode.Replacements
    /** Told each of the chat's events, as a client hears it. */
    readonly heard?: (type: string) => void
    /** Follows changes of its settings, as a service does. */
    readonly watch?: boolean
    /** More of its settings, beside its models. */
    readonly settings?: object
  } = {},
) =>
  Effect.gen(function* () {
    const model = yield* fakeModel(asked)
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("turn-statements-")))
    yield* Effect.promise(() => configure(tmp.path, model.port!, provider, options.settings))
    const server = yield* serveRoutes(
      {
        database: { path: store(tmp.path) },
        config: { directory: tmp.path },
        fs: { filewatcher: options.watch === true },
        models: { fetch: false },
      },
      // It looks for running videos every 5 seconds, whatever the chats do: on a busy machine that fell into a turn.
      [VideoGeneration.node.replace(VideoGeneration.unsupportedLayer), ...(options.overrides ?? [])],
    )
    yield* server.pluginsLoaded(tmp.path)
    yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "notes.txt"), "a note\n".repeat(500)))
    const post = (route: string, body: unknown) =>
      Effect.promise(async () => {
        const response = await server.fetch(`http://opencode.local${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        expect(response.ok).toBe(true)
        return (response.status === 204 ? undefined : await response.json()) as { data: { id: string } }
      })
    // The turns end on the event feed, as a client sees them end.
    const ended = new Map<string, () => void>()
    const feed = yield* Effect.promise(() => server.fetch("http://opencode.local/api/event"))
    const reader = feed.body!.getReader()
    const decoder = new TextDecoder()
    const read = (async () => {
      let buffer = ""
      while (true) {
        const { value, done } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const data = buffer
            .slice(0, end)
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
          buffer = buffer.slice(end + 2)
          if (!data) continue
          const event = JSON.parse(data) as { type?: string; data?: { sessionID?: string } }
          if (event.type && event.data?.sessionID) options.heard?.(event.type)
          if (event.type?.startsWith("session.execution.") && event.type !== "session.execution.started")
            ended.get(event.data?.sessionID ?? "")?.()
        }
      }
    })()
    yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel().then(() => read.catch(() => {}))))

    const session = yield* post("/api/session", {
      title: "turns",
      location: { directory: tmp.path },
      model: { id: "chat", providerID: provider },
    })
    const turn = (text: string) =>
      Effect.promise(async () => {
        const done = new Promise<void>((resolve) => ended.set(session.data.id, resolve))
        await Effect.runPromise(post(`/api/session/${session.data.id}/prompt`, { text, sender: "person" }))
        const answered = performance.now()
        await done
        return { answered }
      })
    // A turn's last statements can come after its end is told: the count starts and stops once the chat has settled.
    const settled = Effect.promise(async () => {
      const response = await server.fetch(`http://opencode.local/api/experimental/session/${session.data.id}/wait`, {
        method: "POST",
      })
      expect(response.ok).toBe(true)
    })
    return { turn, settled, post, fetch: server.fetch, store: store(tmp.path), sessionID: session.data.id }
  })
