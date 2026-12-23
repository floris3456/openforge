import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Automation } from "@opencode/core/automation"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { Context, Effect, Exit, Scope } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

// Who sent the message that started a chat's turn, as CLIProxyPacer is told it (`X-Pacer-Sender`; the workspace's spec
// `docs/specs/ping-patterns.md`): each way a turn starts, through the server's routes, read from the requests' headers.
// And who sent each text of a request (`X-Pacer-Senders`), found as the server finds it: by the text in the body.

interface Seen {
  readonly session: string
  readonly kind: string
  readonly sender: string | null
  readonly text: string
  /** The list as it came, and the request's user texts, each with the sender the list gives it, if any. */
  readonly list: string | null
  readonly told: ReadonlyArray<readonly [text: string, sender: string | undefined]>
}

function told(list: string | null, messages: ReadonlyArray<{ role: string; content?: unknown }>): Seen["told"] {
  const senders = new Map(
    (list?.split(", ").slice(1) ?? []).map((entry) => entry.split(":").toReversed() as [string, string]),
  )
  return messages.flatMap((message) => {
    if (message.role !== "user") return []
    const value = text(message.content)
    return [[value, senders.get(createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16))] as const]
  })
}

const text = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === "object" && part !== null && "text" in part ? part.text : "")).join(" ")
      : ""

/**
 * A model that records each request's headers. What a step does depends on the chat's latest user message: `[read]`
 * calls a tool first, `[helper]` starts a background helper, `[shell]` a background command; `[hold]` waits for
 * `release` before it answers, or calls the tool with `[read]`; `[cut]` streams a word and no more until `release`.
 */
const recordingModel = Effect.acquireRelease(
  Effect.sync(() => {
    const seen: Seen[] = []
    const holds: Array<() => void> = []
    const released = { all: false }
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 })
        const sent = (await request.json()) as {
          messages: Array<{ role: string; content?: unknown }>
        }
        const asked = sent.messages.findLastIndex((message) => message.role === "user" && marked(text(message.content)))
        const latest = asked < 0 ? "" : text(sent.messages[asked]!.content)
        const answered = sent.messages.slice(asked + 1).some((message) => message.role === "tool")
        const kind = request.headers.get("x-pacer-kind") ?? "primary"
        seen.push({
          session: request.headers.get("x-opencode-session-id") ?? "",
          kind,
          sender: request.headers.get("x-pacer-sender"),
          text: text(sent.messages.findLast((message) => message.role === "user")?.content),
          list: request.headers.get("x-pacer-senders"),
          told: told(request.headers.get("x-pacer-senders"), sent.messages),
        })
        if (kind === "primary" && latest.includes("[cut]") && !released.all)
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta: { role: "assistant", content: "word " }, finish_reason: null }] })}\n\n`,
                  ),
                )
                holds.push(() => {})
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        if (kind === "primary" && latest.includes("[hold]") && !answered && !released.all)
          await new Promise<void>((resolve) => holds.push(resolve))
        const call = kind !== "primary" || answered ? undefined : calls(latest)
        const chunk = (delta: object, finish: string | null = null) =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        const body = call
          ? [
              chunk({
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${seen.length}`,
                    type: "function",
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.input),
                    },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
            ]
          : [
              chunk({
                role: "assistant",
                content: kind === "compaction" ? "## Objective\n- summary" : "[parent: done] ok",
              }),
              chunk({}, "stop"),
            ]
        return new Response([...body, "data: [DONE]\n\n"].join(""), {
          headers: { "content-type": "text/event-stream" },
        })
      },
    })
    const release = () => {
      released.all = true
      holds.splice(0).forEach((resolve) => resolve())
    }
    return { server, seen, release }
  }),
  (model) =>
    Effect.promise(() => {
      model.release()
      return model.server.stop(true)
    }),
)

const marked = (value: string) => /\[(read|helper|shell|hold|cut|plain)\]/.test(value)

function calls(latest: string) {
  if (latest.includes("[read]")) return { name: "read", input: { filePath: "notes.txt" } }
  if (latest.includes("[helper]"))
    return {
      name: "subagent",
      input: {
        agent: "general",
        description: "help",
        prompt: "[plain] do it",
        background: true,
      },
    }
  if (latest.includes("[shell]"))
    return {
      name: "shell",
      input: {
        command: "echo finished",
        description: "echo",
        background: true,
      },
    }
  return undefined
}

const eventually = async <A>(read: () => A | undefined, what: string): Promise<A> => {
  const until = performance.now() + 20_000
  while (performance.now() < until) {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(10)
  }
  throw new Error(`timed out: ${what}`)
}

const setup = Effect.gen(function* () {
  const model = yield* recordingModel
  const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("turn-sender-")))
  yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "notes.txt"), "a note\n"))
  yield* Effect.promise(() =>
    fs.writeFile(
      path.join(tmp.path, "opencode.json"),
      JSON.stringify({
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        providers: {
          cliproxypacer: {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: {
              apiKey: "fake",
              baseURL: `http://127.0.0.1:${model.server.port}/v1`,
            },
            models: {
              chat: {
                capabilities: {
                  tools: true,
                  input: ["text"],
                  output: ["text"],
                },
              },
            },
          },
        },
      }),
    ),
  )
  return { ...model, directory: tmp.path }
})

/** A server on the test's store; a second one on the same store is openforge after a restart. */
const boot = Effect.fnUntraced(function* (test: Effect.Success<typeof setup>) {
  const server = yield* serveRoutes({
    database: { path: path.join(test.directory, "store.db") },
    config: { directory: test.directory },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  yield* server.pluginsLoaded(test.directory)
  // The chats whose reply began to stream, from the event feed.
  const streaming = new Set<string>()
  const feed = (yield* Effect.promise(() => server.fetch("http://opencode.local/api/event"))).body!.getReader()
  const reading = (async () => {
    const decoder = new TextDecoder()
    for (let item = await feed.read(); !item.done; item = await feed.read())
      for (const line of decoder.decode(item.value, { stream: true }).split("\n"))
        if (line.includes('"session.text.')) streaming.add(line.match(/"sessionID":"([^"]+)"/)?.[1] ?? "")
  })()
  yield* Effect.addFinalizer(() => Effect.promise(() => feed.cancel().then(() => reading.catch(() => {}))))
  // As the service does once it serves: schedules run, and the turns the one before left are resumed.
  yield* Effect.forkScoped(Context.get(server.context, Automation.Service).run)
  yield* Context.get(server.context, SessionRestart.Service).resumeSuspendedSessions
  const send = async (method: string, route: string, body?: unknown) => {
    const response = await server.fetch(`http://opencode.local${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const answer = await response.text()
    if (response.status >= 300) throw new Error(`${method} ${route}: ${response.status} ${answer}`)
    return answer === "" ? undefined : JSON.parse(answer)
  }
  const steps = (session: string) => test.seen.filter((item) => item.session === session && item.kind === "primary")
  return {
    send,
    steps,
    streamed: (session: string) => streaming.has(session),
    senders: (session: string) => steps(session).map((item) => item.sender),
    told: (session: string) => steps(session).map((item) => item.told),
    chat: async (): Promise<string> =>
      (
        await send("POST", "/api/session", {
          location: { directory: test.directory },
          model: { id: "chat", providerID: "cliproxypacer" },
        })
      ).data.id,
    post: (session: string, action: string, body: unknown) => send("POST", `/api/session/${session}/${action}`, body),
    idle: (session: string) => send("POST", `/api/experimental/session/${session}/wait`),
    reached: (session: string, count: number) =>
      eventually(() => (steps(session).length >= count ? true : undefined), `${count} steps of ${session}`),
  }
})

const live = (name: string, body: (test: Effect.Success<typeof setup>, server: Server) => Promise<void>) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const test = yield* setup
        const server = yield* boot(test)
        yield* Effect.promise(() => body(test, server))
      }).pipe(Effect.scoped),
    60_000,
  )
type Server = Effect.Success<ReturnType<typeof boot>>

live("a prompt's turn carries what its client said, on every step, and nothing when it said nothing", async (_, s) => {
  const session = await s.chat()
  for (const sender of ["person", "script", "agent", undefined]) {
    await s.post(session, "prompt", { text: "[read]", sender })
    await s.idle(session)
  }
  expect(s.senders(session)).toEqual(["person", "person", "script", "script", "agent", "agent", null, null])
})

live("titles carry none", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", {
    text: "[plain] name this",
    sender: "person",
  })
  await s.idle(session)
  const other = () => test.seen.filter((item) => item.kind !== "primary")
  await eventually(() => (other().length > 0 ? true : undefined), "a title request")
  expect(other().every((item) => item.sender === null)).toBe(true)
  expect(s.senders(session)).toEqual(["person"])
})

live("a slash command's turn is its sender's", async (_, s) => {
  const session = await s.chat()
  await s.post(session, "command", {
    name: "init",
    text: "[plain]",
    sender: "person",
  })
  await s.reached(session, 1)
  await s.idle(session)
  await s.post(session, "command", { name: "init", text: "[plain]" })
  await s.reached(session, 2)
  await s.idle(session)
  expect(s.senders(session)).toEqual(["person", null])
})

live("a typed /leave is the person's", async (_, s) => {
  const session = await s.chat()
  await s.send("POST", `/api/experimental/session/${session}/leave?sender=person`)
  await s.idle(session)
  await s.send("POST", `/api/experimental/session/${session}/leave`)
  await s.idle(session)
  expect(s.senders(session)).toEqual(["person", null])
})

live(
  "a synthetic message an API caller wakes a chat with is a script's; one waiting for a prompt isn't",
  async (_, s) => {
    const session = await s.chat()
    await s.post(session, "synthetic", { text: "[plain] wake" })
    await s.idle(session)
    await s.post(session, "synthetic", {
      text: "editor context",
      resume: false,
    })
    await s.post(session, "prompt", { text: "[plain]", sender: "person" })
    await s.idle(session)
    expect(s.senders(session)).toEqual(["script", "person"])
  },
)

live("messages that start a turn together are a person's when one is, and unknown when one is", async (_, s) => {
  const session = await s.chat()
  for (const senders of [
    ["agent", "person", "script"],
    ["agent", undefined, "script"],
    ["agent", "script"],
  ]) {
    for (const sender of senders)
      await s.post(session, "prompt", {
        text: "[plain]",
        sender,
        resume: false,
      })
    // A wake with nothing of its own: what waits starts the turn.
    await s.post(session, "prompt", { text: "[plain]", sender: "agent" })
    await s.idle(session)
  }
  expect(s.senders(session)).toEqual(["person", null, "script"])
})

live("a person's message during an agent's turn makes it the person's from the next step", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[hold] [read]", sender: "agent" })
  await s.reached(session, 1)
  await s.post(session, "prompt", { text: "also this", sender: "person" })
  test.release()
  await s.idle(session)
  expect(s.senders(session)).toEqual(["agent", "person"])
})

live("an agent's or a script's message during a person's turn leaves it the person's", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", {
    text: "[hold] [read]",
    sender: "person",
  })
  await s.reached(session, 1)
  await s.post(session, "prompt", { text: "a report", sender: "agent" })
  await s.post(session, "prompt", { text: "a script's", sender: "script" })
  test.release()
  await s.idle(session)
  expect(s.senders(session)).toEqual(["person", "person"])
})

live("an older client's message during an agent's turn takes the mark away", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[hold] [read]", sender: "agent" })
  await s.reached(session, 1)
  await s.post(session, "prompt", { text: "from an older client" })
  test.release()
  await s.idle(session)
  expect(s.senders(session)).toEqual(["agent", null])
})

live("a queued message starts its own turn", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[hold] [read]", sender: "person" })
  await s.reached(session, 1)
  await s.post(session, "prompt", {
    text: "[plain] then",
    sender: "agent",
    delivery: "queue",
  })
  await s.post(session, "prompt", {
    text: "[plain] last",
    sender: "person",
    delivery: "queue",
  })
  test.release()
  await s.idle(session)
  expect(s.senders(session)).toEqual(["person", "person", "agent", "person"])
})

live("a helper's chat and its report back are an agent's; a person typing in it is a person", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[helper]", sender: "person" })
  const child = await eventually(
    () => test.seen.find((item) => item.kind === "primary" && item.session !== session)?.session,
    "the helper's first step",
  )
  await s.reached(session, 3)
  await s.idle(session)
  expect(s.senders(session)[0]).toBe("person")
  expect(s.senders(session).at(-1)).toBe("agent")
  expect(s.senders(child)).toEqual(["agent"])
  await s.post(child, "prompt", { text: "[plain] and?", sender: "person" })
  await s.idle(child)
  expect(s.senders(child)).toEqual(["agent", "person"])
})

live("a finished background command wakes the chat as an agent", async (_, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[shell]", sender: "person" })
  await eventually(
    () => (s.steps(session).at(-1)?.text.includes("background-result") ? true : undefined),
    "the command's result",
  )
  await s.idle(session)
  expect(s.senders(session)[0]).toBe("person")
  expect(s.senders(session).at(-1)).toBe("agent")
})

live("a scheduled prompt is a script's", async (_, s) => {
  const session = await s.chat()
  const directory = (await s.send("GET", `/api/session/${session}`)).data.location.directory
  await s.send("POST", "/api/experimental/automation", {
    name: "nightly",
    directory,
    trigger: { type: "at", at: "in 1 second" },
    action: { type: "prompt", prompt: "[plain] check", to: { session } },
  })
  await s.reached(session, 1)
  await s.idle(session)
  expect(s.senders(session)).toEqual(["script"])
})

for (const [name, prompt, sender, steps] of [
  ["a turn resumed after a restart keeps its sender", "[hold] [read]", "person", 3],
  ["a turn cut off while it streamed keeps its sender after the restart", "[cut] go", "person", 2],
  ["a turn resumed after a restart stays unknown when nobody said", "[cut] go", undefined, 2],
] as const)
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const test = yield* setup
        const scope = yield* Scope.make()
        const before = yield* boot(test).pipe(Scope.provide(scope))
        const session = yield* Effect.promise(async () => {
          const session = await before.chat()
          await before.post(session, "prompt", { text: prompt, sender })
          await before.reached(session, 1)
          if (prompt.includes("[cut]"))
            await eventually(() => (before.streamed(session) ? true : undefined), "the first word")
          return session
        })
        yield* Scope.close(scope, Exit.void)
        test.release()
        const after = yield* boot(test)
        yield* Effect.promise(async () => {
          await after.reached(session, steps)
          await after.idle(session)
        })
        const senders = after.senders(session)
        expect(senders.length).toBeGreaterThanOrEqual(steps)
        expect(new Set(senders)).toEqual(new Set([sender ?? null]))
      }).pipe(Effect.scoped),
    60_000,
  )

live("each message sent into a person's turn keeps its own sender, on every step of it and after", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[hold] [read] mine", sender: "person" })
  await s.reached(session, 1)
  await s.post(session, "prompt", { text: "a script's", sender: "script" })
  await s.post(session, "prompt", { text: "an older client's" })
  await s.post(session, "prompt", { text: "[read] a report", sender: "agent" })
  test.release()
  await s.idle(session)
  await s.post(session, "prompt", { text: "[plain] thanks", sender: "person" })
  await s.idle(session)
  const mine = ["[hold] [read] mine", "person"] as const
  const turn = [mine, ["a script's", "script"], ["an older client's", "unknown"], ["[read] a report", "agent"]] as const
  expect(s.told(session)).toEqual([[mine], turn, turn, [...turn, ["[plain] thanks", "person"]]])
  // The turn's one sender stays as it was.
  expect(s.senders(session)).toEqual(["person", "person", "person", "person"])
})

live("the same words from a person and an agent are nobody's", async (_, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[plain] go on", sender: "person" })
  await s.idle(session)
  await s.post(session, "prompt", { text: "[plain] go on", sender: "agent" })
  await s.idle(session)
  expect(s.told(session)).toEqual([
    [["[plain] go on", "person"]],
    [
      ["[plain] go on", "unknown"],
      ["[plain] go on", "unknown"],
    ],
  ])
})

live(
  "a compaction in the middle: the summary's request and the steps after it list what they hold",
  async (test, s) => {
    const session = await s.chat()
    await s.post(session, "prompt", { text: "[plain] before", sender: "person" })
    await s.idle(session)
    await s.post(session, "prompt", { text: "[plain] a report", sender: "agent" })
    await s.idle(session)
    await s.post(session, "compact", {})
    await s.idle(session)
    const summary = test.seen.find((item) => item.session === session && item.kind === "compaction")
    expect(summary?.sender).toBeNull()
    expect(summary?.told.slice(0, 2)).toEqual([
      ["[plain] before", "person"],
      ["[plain] a report", "agent"],
    ])
    await s.post(session, "prompt", { text: "[plain] after", sender: "person" })
    await s.idle(session)
    await s.post(session, "prompt", { text: "[plain] another report", sender: "agent" })
    await s.idle(session)
    const last = s.told(session).at(-1)!
    expect(last[0]?.[0]).toContain("<conversation-checkpoint>")
    expect(last.map((item) => item[1])).toEqual(["unknown", "person", "agent"])
    expect(s.senders(session).slice(-2)).toEqual(["person", "agent"])
  },
)

live("a person's command starts his turn, but its text is not his words", async (_, s) => {
  const session = await s.chat()
  await s.post(session, "command", { name: "init", text: "[plain]", sender: "person" })
  await s.reached(session, 1)
  await s.idle(session)
  await s.send("POST", `/api/experimental/session/${session}/leave?sender=person`)
  await s.idle(session)
  expect(s.senders(session)).toEqual(["person", "person"])
  expect(
    s
      .told(session)
      .at(-1)
      ?.map((item) => item[1]),
  ).toEqual(["unknown", "unknown"])
})

live("titles list nothing", async (test, s) => {
  const session = await s.chat()
  await s.post(session, "prompt", { text: "[plain] name this", sender: "person" })
  await s.idle(session)
  const title = await eventually(() => test.seen.find((item) => item.kind === "title"), "a title request")
  expect(title.list).toBeNull()
})
