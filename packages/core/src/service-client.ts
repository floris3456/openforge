export * as ServiceClient from "./service-client.js"

import { AI } from "@opencode/ai/effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer } from "effect"
import { HttpClient } from "effect/http"
import { SessionContinuity } from "./continuity.js"
import { AIHttpClient, aiHttpClient } from "./effect/app-node-platform.js"
import { PacerEndpoint } from "./pacer/endpoint.js"
import { PacerRoute } from "./pacer/route.js"

const real = AI.layer.pipe(Layer.provide(Layer.effect(HttpClient.HttpClient, Effect.service(AIHttpClient))))

/**
 * The model client where the service runs, in place of `LayerNodePlatform.aiClient`: `base`, the real client unless
 * a test gives its fake, with every call gated by `SessionContinuity`'s `client` and every CLIProxyPacer request sent
 * to where CPP is reached now (`PacerRoute.client`). Not in continuity.ts: PacerEndpoint's imports lead back to it.
 */
export const llm = (base: Layer.Layer<AI.Service, never, AIHttpClient> = real) =>
  makeGlobalNode({
    service: AI.Service,
    layer: Layer.effect(
      AI.Service,
      Effect.gen(function* () {
        const continuity = yield* SessionContinuity.Service
        const endpoints = yield* PacerEndpoint.Service
        const llm = yield* AI.Service
        return continuity.client(PacerRoute.client(llm, endpoints))
      }),
    ).pipe(Layer.provide(base)),
    deps: [SessionContinuity.node, aiHttpClient, PacerEndpoint.node],
  })
