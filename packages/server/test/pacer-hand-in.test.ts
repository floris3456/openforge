import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { PacerModels } from "@opencode/core/pacer/models"
import { SessionBlob } from "@opencode/core/session/blob"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { catalogOf } from "../../core/test/memory/fixture"
import { ServerFetch } from "../src/fetch"

// The service's routes of `openforge cpp hand-in` (the workspace's task 0g51tn4xqndv) against a stand-in CLIProxyPacer: a
// file checked in the task tool's words and kept by CPP under its hash, sent once; the hand-in sent on with the project of
// the folder it comes from and nothing else of it, CPP's answer as it came; and what tells a program that the same call
// may go through later (a 5xx) from what refuses it.

const KEY = ["hand", "in", "test", "key"].join("-")
const BASE = "/api/experimental/pacer/inspect"
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
)
const NOTES = new TextEncoder().encode("The arm bends at the elbow.\n")

/** A stand-in CPP that keeps files, answering each `PUT` with `put`, and answers every hand-in with `answer`. */
const cpp = (options: { readonly put?: number; readonly answer?: () => Response } = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const files = new Map<string, { type: string | null; bytes: Uint8Array }>()
      const seen: { path: string; headers: Record<string, string>; body: unknown }[] = []
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = new URL(request.url)
          if (url.pathname.startsWith("/pacer/v1/files/")) {
            const sha256 = url.pathname.split("/").at(-1)!
            if (request.method === "HEAD") return new Response(null, { status: files.has(sha256) ? 200 : 404 })
            const bytes = await request.bytes()
            if (options.put) return Response.json({ error: { type: "busy", message: "busy" } }, { status: options.put })
            files.set(sha256, { type: request.headers.get("content-type"), bytes })
            return Response.json({ sha256 }, { status: 201 })
          }
          if (!url.pathname.endsWith("/hand-in"))
            return Response.json({ error: { type: "not_found" } }, { status: 404 })
          seen.push({
            path: `${request.method} ${url.pathname}${url.search}`,
            headers: Object.fromEntries(request.headers),
            body: await request.json(),
          })
          return options.answer?.() ?? Response.json({ step: "t1", state: "review" })
        },
      })
      return { files, seen, origin: `http://127.0.0.1:${server.port}`, server }
    }),
    (served) => Effect.promise(() => served.server.stop(true)),
  )

/** The service in process, CPP at `origin` saying `hand_in` in its capabilities or not. */
const service = Effect.fnUntraced(function* (origin: string, handIn = true) {
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { inspect: true, posts: true, handIn })
  const handler = yield* ServerFetch.make(
    { app: { version: "test" }, database: { path: ":memory:" }, fs: { filewatcher: false }, models: { fetch: false } },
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
                changes: () => Stream.make(catalog),
                refresh: () => Effect.void,
              }),
            ),
            deps: [],
          }),
        ),
      ],
    },
  )
  const post = (path: string, type: string, body: BodyInit) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${BASE}/${path}`, {
          method: "POST",
          headers: { "content-type": type },
          body,
        }),
      )
      return { status: response.status, body: JSON.parse(await response.text()) }
    })
  return {
    file: (name: string, bytes: Uint8Array<ArrayBuffer>) =>
      post(`files?${new URLSearchParams({ name })}`, "application/octet-stream", bytes),
    handIn: (body: object) => post("tasks/t%2F1/hand-in", "application/json", JSON.stringify(body)),
  }
})

const ITEMS = [
  {
    picture: { sha256: "a".repeat(64), name: "arm.png" },
    toJudge: "Only **the bend**",
    comment: "The arm.",
    key: "arm",
  },
]

it.live("keeps a hand-in's file on CLIProxyPacer once, by its hash and with its type", () =>
  Effect.gen(function* () {
    const stand = yield* cpp()
    const svc = yield* service(stand.origin)
    const [picture, text] = [SessionBlob.hashBytes(PNG), SessionBlob.hashBytes(NOTES)]
    expect(yield* svc.file("out/arm.png", new Uint8Array(PNG))).toEqual({ status: 200, body: { sha256: picture } })
    expect(yield* svc.file("arm.md", NOTES)).toEqual({ status: 200, body: { sha256: text } })
    expect(yield* svc.file("again.png", new Uint8Array(PNG))).toEqual({ status: 200, body: { sha256: picture } })
    expect([...stand.files].map(([sha256, file]) => [sha256, file.type])).toEqual([
      [picture, "image/png"],
      [text, "text/markdown"],
    ])
    expect(Buffer.from(stand.files.get(picture)!.bytes).equals(PNG)).toBe(true)
  }).pipe(Effect.scoped),
)

it.live("refuses a file the task tool refuses, in its words, and says when CLIProxyPacer took none", () =>
  Effect.gen(function* () {
    const stand = yield* cpp({ put: 500 })
    const svc = yield* service(stand.origin)
    const refused = (message: string) => ({ status: 400, body: { error: { type: "invalid_request", message } } })
    expect(yield* svc.file("arm.pdf", new TextEncoder().encode("%PDF-1.7"))).toEqual(
      refused("Not sent: arm.pdf is not a picture or a text (.md, .txt)"),
    )
    expect(yield* svc.file("arm.md", new Uint8Array([0x61, 0xff, 0xfe]))).toEqual(
      refused("Not sent: arm.md is not UTF-8 text"),
    )
    expect(yield* svc.file("arm.txt", new Uint8Array(256 * 1024 + 1))).toEqual(
      refused("Not sent: arm.txt is 257 KB, over 256 KB"),
    )
    expect(stand.files.size).toBe(0)
    expect((yield* svc.file("arm.png", new Uint8Array(PNG))).status).toBeGreaterThanOrEqual(500)
    const away = yield* service("http://127.0.0.1:1")
    expect(yield* away.file("arm.png", new Uint8Array(PNG))).toMatchObject({
      status: 502,
      body: { error: { type: "unreachable", message: expect.stringContaining("arm.png could not be uploaded") } },
    })
  }).pipe(Effect.scoped),
)

it.live("sends a hand-in on as the project of its folder, which goes no further, and gives CPP's answer", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-hand-in-")).path
    yield* Effect.promise(() => initRepo(repo))
    const answers = [
      () => Response.json({ step: "t1", state: "review", unchanged: false }),
      () => Response.json({ error: { type: "invalid_request", message: "items: 1's comment …" } }, { status: 400 }),
    ]
    const stand = yield* cpp({ answer: () => answers.shift()!() })
    const svc = yield* service(stand.origin)
    const body = { program: "renders", maker: "ses_maker", items: ITEMS }
    expect(yield* svc.handIn({ ...body, directory: repo })).toEqual({
      status: 200,
      body: { step: "t1", state: "review", unchanged: false },
    })
    expect(yield* svc.handIn({ ...body, directory: repo })).toEqual({
      status: 400,
      body: { error: { type: "invalid_request", message: "items: 1's comment …" } },
    })
    expect(stand.seen).toHaveLength(2)
    expect(stand.seen[0]).toMatchObject({
      path: "POST /pacer/v1/inspect/tasks/t%2F1/hand-in",
      headers: { authorization: `Bearer ${KEY}`, "x-pacer-project-vcs": "git" },
    })
    expect(stand.seen[0]!.headers["x-pacer-project"]).toBeTruthy()
    expect(stand.seen[0]!.body).toEqual(body)
  }).pipe(Effect.scoped),
)

it.live("tells a folder whose machine can't be reached now, and a CLIProxyPacer from before hand-ins", () =>
  Effect.gen(function* () {
    const stand = yield* cpp()
    const body = { program: "renders", items: ITEMS }
    const svc = yield* service(stand.origin)
    expect(yield* svc.handIn({ ...body, directory: "devbox:/root/arms" })).toMatchObject({
      status: 503,
      body: { error: { type: "unknown_folder" } },
    })
    expect(yield* svc.handIn({ ...body, directory: "/gone/arms" })).toMatchObject({
      status: 403,
      body: { error: { type: "unknown_folder" } },
    })
    const before = yield* service(stand.origin, false)
    expect(yield* before.handIn(body)).toEqual({
      status: 404,
      body: { error: { type: "no_hand_in", message: PacerInspect.NO_HAND_IN } },
    })
    expect(stand.seen).toEqual([])
  }).pipe(Effect.scoped),
)
