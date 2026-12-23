import path from "node:path"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { define } from "@opencode/plugin/effect/plugin"
import { expect } from "bun:test"
import { Context, Deferred, Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const listed = {
  agent: { id: "planner" },
  command: { name: "ship" },
  skill: { name: "demo" },
  model: { providerID: "custom", id: "chat" },
  provider: { id: "custom" },
}

// A window that asked for the agents in the middle of a reload lost its chat's own one for good: the list came out as it
// was, so no event followed, and its next message switched the chat to the first agent left (23 Dec 2026).
it.live("what a project adds stays in every list while the plugins reload", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-plugin-reload-")))
    const write = (file: string, text: string) => Effect.promise(() => Bun.write(path.join(tmp.path, file), text))
    yield* write(".opencode/agent/planner.md", "---\ndescription: Plans\nmode: primary\n---\nYou plan.\n")
    yield* write(".opencode/command/ship.md", "---\ndescription: Ships\n---\nShip it.\n")
    yield* write("skills/demo/SKILL.md", "---\nname: demo\ndescription: Demo skill\n---\nbody\n")
    yield* write(
      "opencode.json",
      JSON.stringify({
        skills: [path.join(tmp.path, "skills")],
        providers: {
          custom: {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { apiKey: "secret" },
            models: { chat: {} },
          },
        },
      }),
    )
    const server = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: path.join(tmp.path, "global") },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    yield* server.pluginsLoaded(tmp.path)
    const list = (name: string) =>
      Effect.promise(async (): Promise<unknown[]> => {
        const url = new URL(`/api/${name}`, "http://opencode.local")
        url.searchParams.set("location[directory]", tmp.path)
        const body = await (await server.fetch(url)).json()
        return body.data
      })
    const names = Object.keys(listed) as (keyof typeof listed)[]
    const before = yield* Effect.forEach(names, list)
    names.forEach((name, index) => expect(before[index]).toContainEqual(expect.objectContaining(listed[name])))

    const reloading = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Context.get(server.context as Context.Context<SdkPlugins.Service>, SdkPlugins.Service).register(
      define({
        id: "slow",
        effect: () => Deferred.succeed(reloading, undefined).pipe(Effect.andThen(Deferred.await(release))),
      }),
    )
    yield* Deferred.await(reloading)
    const during = yield* Effect.forEach(names, list)
    yield* Deferred.succeed(release, undefined)
    yield* server.pluginsLoaded(tmp.path)
    expect(during).toEqual(before)
    expect(yield* Effect.forEach(names, list)).toEqual(before)
  }),
)
