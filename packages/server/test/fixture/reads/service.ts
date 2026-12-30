import fs from "node:fs/promises"
import path from "node:path"
import { VideoGeneration } from "@opencode/core/video-generation"
import { Effect, Scope, Exit } from "effect"
import { serveRoutes } from "../routes"

/** A service over the store `file` for the project in `directory`, as one start of openforge has it, until `stop`. */
export const startService = async (directory: string, file: string, url: string) => {
  const scope = await Effect.runPromise(Scope.make())
  await fs.writeFile(
    path.join(directory, "opencode.json"),
    JSON.stringify({
      permission: { "*": "allow" },
      providers: {
        cliproxypacer: {
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: {
            apiKey: ["reads", "test", "key"].join("-"),
            baseURL: url,
          },
          models: {
            chat: {
              capabilities: { tools: true, input: ["text"], output: ["text"] },
            },
          },
        },
      },
    }),
  )
  const server = await Effect.runPromise(
    serveRoutes(
      {
        database: { path: file },
        config: { directory },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      // It looks for running videos every 5 seconds, whatever the chats do.
      [VideoGeneration.node.replace(VideoGeneration.unsupportedLayer)],
    ).pipe(Scope.provide(scope)) as Effect.Effect<Effect.Success<ReturnType<typeof serveRoutes>>>,
  )
  const send = async (method: string, route: string, body?: unknown) => {
    const response = await server.fetch(`http://opencode.local${route}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 500)}`)
    return (text ? JSON.parse(text) : undefined) as { data: any }
  }
  return {
    context: server.context,
    send,
    ready: () => Effect.runPromise(server.pluginsLoaded(directory)),
    settled: (sessionID: string) => send("POST", `/api/experimental/session/${sessionID}/wait`),
    stop: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}
export type Service = Awaited<ReturnType<typeof startService>>
