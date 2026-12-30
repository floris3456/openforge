import { expect } from "bun:test"
import { Context, Effect, Exit, Layer, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerNames } from "@opencode/core/pacer/names"
import { SessionID } from "@opencode/schema/session-id"
import { catalogOf } from "../memory/fixture"
import { testEffect } from "../lib/effect"

// What a chat's texts name, as CLIProxyPacer reads it (its CLIENT-GUIDE 4.14a).

const it = testEffect(Layer.empty)

const setup = Effect.fnUntraced(function* (names: boolean) {
  const seen: { readonly path: string; readonly body: unknown }[] = []
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          seen.push({ path: new URL(request.url).pathname, body: await request.json() })
          return Response.json({
            dashboard: "https://cpp.example/management.html",
            texts: [
              [
                {
                  ...{ start: 11, end: 23, kind: "review", word: "Review", name: "Draw the junction" },
                  ...{ id: "0dj92yc64ygb", project: { id: "p1", name: "Roads", identity: "proj_1" }, parent: null },
                  ...{ round: null, item: { place: 7, name: "junction.png", kind: "picture", round: 2 }, beside: true },
                  ...{ chat: null, page: "#/projects?project=p1&p=review:p1~0dj92yc64ygb" },
                },
              ],
              [],
              [
                {
                  ...{ start: 0, end: 12, kind: "issue", word: "Issue", name: "Kerb ends open", id: "ekc3k89yxff9" },
                  ...{ project: { id: "p2", name: "Garden", identity: "p2" }, parent: null, round: null, item: null },
                  ...{ beside: false, chat: null, page: null },
                },
              ],
            ],
          })
        },
      }),
    ),
    (served) => Effect.promise(() => served.stop(true)),
  )
  const current = PacerEndpoint.resolve(
    { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "names-test-key" },
    undefined,
  )
  const endpoints = Layer.succeed(
    PacerEndpoint.Service,
    PacerEndpoint.Service.of({ get: () => Effect.succeed(current), changes: () => Stream.make(current) }),
  )
  const catalog = catalogOf(true, { names })
  const models = Layer.succeed(
    PacerModels.Service,
    PacerModels.Service.of({
      get: () => Effect.succeed(catalog),
      changes: () => Stream.make(catalog),
      refresh: () => Effect.void,
    }),
  )
  const built = yield* Layer.build(
    PacerNames.layer.pipe(
      Layer.provide(PacerHttp.layer.pipe(Layer.provide(endpoints), Layer.provide(FetchHttpClient.layer))),
      Layer.provide([endpoints, models]),
    ),
  )
  return { seen, names: Context.get(built, PacerNames.Service) }
})

const chat = {
  sessionID: SessionID.make("ses_names_chat"),
  agent: "build",
  project: "proj_1",
  headers: { "X-Pacer-Project": "proj_1" },
}
const TEXTS = ["Item 7 of `0dj92yc64ygb` is denied.", "Nothing.", "ekc3k89yxff9"]

it.live("each text's places by kind and name, with the project only when it is another", () =>
  Effect.gen(function* () {
    const { seen, names } = yield* setup(true)
    expect(yield* names.read(chat, TEXTS)).toEqual({
      texts: [
        [
          {
            ...{ start: 11, end: 23, kind: "review", word: "Review", name: "Draw the junction", id: "0dj92yc64ygb" },
            ...{ item: 7, beside: true },
            url: "https://cpp.example/management.html#/projects?project=p1&p=review:p1~0dj92yc64ygb",
          },
        ],
        [],
        [
          {
            ...{ start: 0, end: 12, kind: "issue", word: "Issue", name: "Kerb ends open", id: "ekc3k89yxff9" },
            project: { id: "p2", name: "Garden" },
          },
        ],
      ],
    })
    expect(seen).toEqual([{ path: "/pacer/v1/names", body: { texts: TEXTS } }])
  }),
)

it.live("a server that doesn't read names is not asked", () =>
  Effect.gen(function* () {
    const { seen, names } = yield* setup(false)
    expect(Exit.isFailure(yield* Effect.exit(names.read(chat, TEXTS)))).toBe(true)
    expect(seen).toEqual([])
  }),
)
