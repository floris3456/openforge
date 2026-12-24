import { describe, expect } from "bun:test"
import { createHash } from "node:crypto"
import path from "node:path"
import { compileRequest } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { CLIProxyPacerPlugin } from "@opencode/core/plugin/provider/cliproxypacer"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { BlobTable, SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { Money } from "@opencode/schema/money"
import { DateTime, Effect, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

// A running chat's next request begins with the bytes of its last one, also across an update of openforge: another byte
// anywhere in the history costs the chat its cache, and a model whose thinking hangs on what came before it that too
// (the workspace's docs/specs/frozen-prefix.md). So chats as openforge stored them up to 0.0.166 are read and sent here
// as the service does it, and their requests' bodies are held against those 0.0.166 sent (`fixtures/history-bytes/`).
//
// A failure means that every chat running at the update pays for its whole history again. What is new for a model's
// request has to tell a message stored before it from one stored after. Only a chat no release stored so may get another
// file here: HISTORY_BYTES_WRITE=1 writes what is missing, never one that is there.

const it = testEffect(PluginTestLayer)
const providerID = Provider.ID.make("cliproxypacer")
const at = 1_798_000_000_000

/** The start of a PNG, which is all that names a picture's kind; `shade` tells one from another. */
const pixel = (shade: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, shade])
const stored = pixel(7)
const hash = createHash("sha256").update(stored).digest("hex")

const CLAUDE = "claude-opus-5-6"
const GPT = "gpt-6.3-astra"
const GEMINI = "gemini-4-neon"
const PLAIN = "kimi-k5"

const catalog: PacerModels.Catalog = {
  at: 1,
  pacer: { compactTokens: ["auto"], webTools: false } as unknown as PacerModels.Pacer,
  models: [CLAUDE, GPT, GEMINI, PLAIN].map((id) => ({
    id,
    ownedBy: id === CLAUDE ? "anthropic" : "test",
    context: 400_000,
    maxOutput: 64_000,
    input: ["text", "image", "pdf"],
    output: ["text"],
    reasoning: { levels: ["low", "medium", "high"], zeroAllowed: false },
  })),
}

type Stored = Readonly<Record<string, unknown>> & {
  readonly type: SessionMessage.Type
  readonly parts?: ReadonlyArray<Readonly<Record<string, unknown>> & { readonly type: "text" | "reasoning" | "tool" }>
}

const ref = (id: string) => ({ id, providerID: "cliproxypacer" })
const time = { created: at, completed: at + 1 }
const user = (text: string, more: Readonly<Record<string, unknown>> = {}): Stored => ({
  type: "user",
  text,
  time: { created: at },
  ...more,
})
const assistant = (model: string, parts: Stored["parts"], more: Readonly<Record<string, unknown>> = {}): Stored => ({
  type: "assistant",
  agent: "build",
  model: ref(model),
  finish: "tool-calls",
  time,
  parts,
  ...more,
})
const call = (id: string, state: Readonly<Record<string, unknown>>, more: Readonly<Record<string, unknown>> = {}) => ({
  type: "tool" as const,
  id,
  name: "read",
  executed: false,
  state,
  time: { created: at, ran: at, completed: at },
  ...more,
})

/** A chat with one of everything a history holds; `native` is what each maker's model leaves on its own reasoning. */
const everything = (model: string, earlier: string, native: (name: string) => Readonly<Record<string, unknown>>) =>
  [
    user("Before the summary, so no request holds it."),
    {
      type: "compaction",
      status: "completed",
      reason: "auto",
      // As one written before the note that it is unverified.
      metadata: {
        recent: "[User]: look at the picture",
        subagents: [{ id: "ses_child", agent: "general", title: "A child", status: "running" }],
      },
      model: ref(model),
      summary: "## Objective\n- keep every byte",
      time,
    },
    user("[Image 1] what is this?", {
      files: [
        {
          data: pixel(1).toString("base64"),
          mime: "image/png",
          source: { type: "inline" },
          name: "clipboard.png",
          mention: { start: 0, end: 9, text: "[Image 1]" },
        },
      ],
      metadata: { imageLines: ["[Image 1: clipboard.png, 1x1]"] },
    }),
    assistant(earlier, [
      { type: "reasoning", text: "An earlier model's thought.", native: native("earlier") },
      { type: "text", text: "A dot." },
      call("call_failed", {
        status: "error",
        input: { path: "missing.txt" },
        error: { type: "tool.execution", message: "File not found: missing.txt" },
      }),
    ]),
    { type: "model-switched", model: ref(model), previous: ref(earlier), time: { created: at } },
    user("@shot.png and @other.png, and one on disk", {
      files: [
        {
          data: pixel(2).toString("base64"),
          mime: "image/png",
          source: { type: "inline" },
          name: "shot.png",
          mention: { start: 0, end: 9, text: "@shot.png" },
        },
        {
          uri: `media:${hash}`,
          mime: "image/png",
          source: { type: "inline" },
          name: "other.png",
          mention: { start: 14, end: 24, text: "@other.png" },
        },
        {
          data: pixel(3).toString("base64"),
          mime: "image/png",
          source: { type: "uri", uri: "file:///project/disk.png" },
          name: "disk.png",
        },
        {
          data: Buffer.from("line one\nline two\n").toString("base64"),
          mime: "text/plain",
          source: { type: "uri", uri: "file:///project/notes.txt" },
          name: "notes.txt",
        },
      ],
    }),
    assistant(model, [
      { type: "reasoning", text: "This model's thought.", native: native("own") },
      { type: "reasoning", text: "", native: native("hidden") },
      { type: "text", text: "Three pictures." },
      call("call_text", {
        status: "completed",
        input: { path: "a.txt", limit: 10 },
        content: [{ type: "text", text: "a\nb" }],
        metadata: { truncated: false },
      }),
      call("call_picture", {
        status: "completed",
        input: { path: "a.png" },
        content: [
          { type: "text", text: "Image read" },
          {
            type: "file",
            uri: `data:image/png;base64,${pixel(4).toString("base64")}`,
            mime: "image/png",
            name: "a.png",
          },
        ],
      }),
      call("call_partial", {
        status: "error",
        input: { path: "slow" },
        content: [{ type: "text", text: "what it had said" }],
        error: { type: "tool.interrupted", message: "Tool execution interrupted" },
      }),
    ]),
    { type: "system", text: "The date changed to 24 Dec 2026.", time: { created: at } },
    { type: "synthetic", text: "A command ended.", reminder: true, time: { created: at } },
    { type: "synthetic", text: "An unmarked note.", time: { created: at } },
    user("see: pasted words", { pastes: [{ start: 5, end: 17 }] }),
    // Cut in the middle: its last block goes without what the model left on it.
    assistant(
      model,
      [
        { type: "reasoning", text: "Cut later.", native: native("cut") },
        { type: "text", text: "I was say" },
      ],
      { finish: undefined, error: { type: "aborted", message: "Step interrupted" } },
    ),
    {
      type: "shell",
      shellID: "sh_1",
      command: "pwd",
      status: "exited",
      output: { output: "/project\n", cursor: 9, size: 9, truncated: false },
      time,
    },
    {
      type: "model-switched",
      model: { ...ref(model), variant: "high" },
      previous: { ...ref(model), variant: "low" },
      time: { created: at },
    },
    user("Go on."),
  ] satisfies ReadonlyArray<Stored>

/** A chat a provider compacted itself, on the model that did: its window as 0.0.166 stored it. */
const window = [
  user("Before the window."),
  {
    type: "compaction",
    status: "completed",
    reason: "auto",
    model: ref(GPT),
    summary: "",
    native: {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Kept by the provider." }],
        },
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "",
              providerMetadata: { openresponses: { itemId: "rs_window", reasoningEncryptedContent: "sealed-window" } },
            },
            { type: "text", text: "An answer in the window." },
          ],
        },
      ],
    },
    time,
  },
  user("After the window."),
] satisfies ReadonlyArray<Stored>

const signature = (name: string) => ({ signature: `signed-${name}` })
const encrypted = (name: string) => ({ itemId: `rs_${name}`, reasoningEncryptedContent: `sealed-${name}` })

const chats: ReadonlyArray<{
  readonly name: string
  readonly model: string
  /** The chat's messages carry the thinking of the maker's other models (`SessionPromptStart.Point.shares`). */
  readonly shares: boolean
  readonly messages: ReadonlyArray<Stored>
}> = [
  { name: "claude", model: CLAUDE, shares: true, messages: everything(CLAUDE, "claude-opus-5-5", signature) },
  { name: "claude-old", model: CLAUDE, shares: false, messages: everything(CLAUDE, "claude-opus-5-5", signature) },
  { name: "gpt", model: GPT, shares: true, messages: everything(GPT, "gpt-6.2-sol", encrypted) },
  {
    name: "gpt-after-claude",
    model: GPT,
    shares: true,
    messages: everything(GPT, "claude-opus-5-5", (name) => (name === "earlier" ? signature(name) : encrypted(name))),
  },
  { name: "gpt-window", model: GPT, shares: true, messages: window },
  { name: "gemini", model: GEMINI, shares: true, messages: everything(GEMINI, "gemini-3.8-flash", encrypted) },
  { name: "plain", model: PLAIN, shares: false, messages: everything(PLAIN, "kimi-k4", encrypted) },
]

/** The models CLIProxyPacer sells, as its provider makes them. */
const models = Effect.gen(function* () {
  const plugin = yield* Plugin.Service
  const endpoint = PacerEndpoint.resolve({ baseURL: "https://cpp.test/v1", apiKey: "test-key" }, undefined)!
  yield* CLIProxyPacerPlugin.effect(yield* PluginHost.make(plugin, "test")).pipe(
    Effect.provideService(
      PacerEndpoint.Service,
      PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.never }),
    ),
    Effect.provideService(
      PacerModels.Service,
      PacerModels.Service.of({
        get: () => Effect.succeed(catalog),
        changes: () => Stream.never,
        refresh: () => Effect.void,
      }),
    ),
  )
  const service = yield* Model.Service
  return (yield* service.available()).filter((model) => model.providerID === providerID)
})

const insert = Effect.fnUntraced(function* (sessionID: Session.ID, messages: ReadonlyArray<Stored>) {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: sessionID,
      directory: "/project",
      title: "t",
      version: "t",
    })
    .run()
  yield* db
    .insert(BlobTable)
    .values({ hash, mime: "image/png", bytes: stored.length, data: stored })
    .onConflictDoNothing()
    .run()
  for (const [seq, { type, parts, ...data }] of messages.entries()) {
    const id = SessionMessage.ID.make(`msg_${sessionID.slice(4)}_${String(seq).padStart(2, "0")}`)
    yield* db
      .insert(SessionMessageTable)
      .values({
        id,
        session_id: sessionID,
        type,
        seq,
        time_created: at + seq,
        data: { ...data, ...(parts ? { content: [] } : {}) } as never,
      })
      .run()
    for (const [ordinal, part] of (parts ?? []).entries())
      yield* db
        .insert(SessionPartTable)
        .values({
          message_id: id,
          session_id: sessionID,
          ordinal,
          type: part.type,
          call_id: part.type === "tool" ? String((part as { readonly id?: unknown }).id) : null,
          data: part as never,
        })
        .run()
  }
  return db
})

const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})

/** The body of the request a chat's next step sends. */
const body = Effect.fnUntraced(function* (chat: (typeof chats)[number]) {
  const info = (yield* models).find((model) => String(model.id) === chat.model)
  if (!info) return yield* Effect.die(new Error(`CLIProxyPacer sells no ${chat.model}`))
  const model = SessionRunnerModel.resolved(yield* ModelResolver.fromCatalogModel(info), {
    capabilities: info.capabilities,
    cost: info.cost,
    limit: info.limit,
  })
  const sessionID = Session.ID.make(`ses_${chat.name.replaceAll("-", "_")}`)
  const db = yield* insert(sessionID, chat.messages)
  const messages = yield* SessionHistory.load(db, sessionID, model.ref)
  const tools = { definitions: [], execute: () => Effect.die("no tool runs here") }
  const transcript = SessionModelRequest.baseTranscript({
    agent: { ...Agent.Info.default(Agent.ID.make("build")), system: "You are a test." },
    model,
    tools,
    initial: [],
    messages,
    shares: chat.shares,
  })
  const requests = yield* SessionModelRequest.Service.pipe(
    Effect.provide(SessionModelRequest.layer),
    Effect.provideService(SessionModelTransport.Service, transport),
  )
  const prepared = yield* requests.primary({
    session: Session.Info.make({
      id: sessionID,
      projectID: Project.ID.global,
      cost: Money.USD.zero,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: DateTime.makeUnsafe(at), updated: DateTime.makeUnsafe(at) },
      location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
    }),
    agent: Agent.ID.make("build"),
    model,
    tools,
    system: transcript.system,
    messages: transcript.messages,
  })
  return (yield* compileRequest(prepared.request)).body
})

describe("a chat stored before an update sends the bytes it sent", () => {
  for (const chat of chats)
    it.effect(chat.name, () =>
      Effect.gen(function* () {
        const file = Bun.file(path.join(import.meta.dir, "fixtures/history-bytes", `${chat.name}.json`))
        const sent = JSON.stringify(yield* body(chat))
        const known = yield* Effect.promise(() => file.exists())
        if (!known) {
          if (process.env.HISTORY_BYTES_WRITE === "1")
            yield* Effect.promise(() => Bun.write(file, `${JSON.stringify(JSON.parse(sent), null, 2)}\n`))
          console.log(`history-bytes ${chat.name} ${sent}`)
        }
        expect({ chat: chat.name, known }).toEqual({ chat: chat.name, known: true })
        const before = yield* Effect.promise(() => file.json())
        // The readable difference first; then the bytes, the order of keys among them.
        expect(JSON.parse(sent)).toEqual(before)
        expect(sent).toBe(JSON.stringify(before))
      }),
    )
})
