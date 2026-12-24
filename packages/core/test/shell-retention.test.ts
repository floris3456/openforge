import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { SessionSchema } from "@opencode/core/session/schema"
import { Shell } from "@opencode/core/shell"
import { Workspace } from "@opencode/core/workspace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withEnv } from "./fixture/env"
import { hostEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { location, tempLocationLayer } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// openforge: upstream's tests of a kept command (`retain`) have no case here: our tool runner holds the 25 newest that
// ended in each folder, and what they wrote.
it.live("eviction makes progress past an already-removed shell", () =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const removed = yield* shell.create({ shell: "/bin/sh", command: "sleep 30", timeout: 0 })
    yield* shell.remove(removed.id)
    expect((yield* shell.result(removed)).capture).toBeUndefined()

    const complete = Effect.gen(function* () {
      const info = yield* shell.create({ shell: "/bin/sh", command: "printf hello", timeout: 0 })
      yield* shell.wait(info.id)
      return info
    })
    const oldest = yield* complete
    // Exceed the 25-entry retention cap with the removed ID at the head of the exit order.
    yield* Effect.forEach(Array.from({ length: 25 }), () => complete, { discard: true })
    expect(yield* shell.get(oldest.id).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
    expect(yield* Effect.promise(() => Bun.file(oldest.file).exists())).toBe(false)

    const survivor = yield* complete
    expect(yield* shell.result(survivor)).toMatchObject({
      info: { status: "exited", exit: 0 },
      capture: { output: "hello", truncated: false },
    })
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(Shell.node, [
        Location.node.replace(tempLocationLayer),
        Global.node.replace(tempGlobalLayer),
        Config.node.replace(Config.testLayer()),
        Environment.node.replace(hostEnvironmentLayer),
      ]),
    ),
  ),
)

it.live("does not inherit host process.env when creating a shell in a workspace-backed location", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    let capturedEnv: Record<string, string | undefined> | undefined
    yield* Effect.gen(function* () {
      const shell = yield* Shell.Service
      const info = yield* shell.create({ shell: "/bin/sh", command: "printf ok", timeout: 0 }, (invocation) =>
        Effect.sync(() => {
          capturedEnv = { ...invocation.env }
        }),
      )
      expect(yield* shell.result(info)).toMatchObject({
        info: { status: "exited" },
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(Shell.node, [
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(
                location(
                  Location.Ref.make({
                    directory: AbsolutePath.make(tmp.path),
                    workspaceID: Workspace.ID.make("wrk_workspace"),
                  }),
                ),
              ),
            ),
          ),
          Global.node.replace(tempGlobalLayer),
          Config.node.replace(Config.testLayer()),
          Environment.node.replace(
            Layer.effect(
              Environment.Service,
              Effect.gen(function* () {
                const host = yield* Environment.Service
                return Environment.Service.of({
                  ...host,
                  id: Environment.ID.make("wrk_workspace"),
                  local: false,
                })
              }),
            ).pipe(Layer.provide(hostEnvironmentLayer)),
          ),
        ]),
      ),
    )

    expect(process.env.PATH).toBeDefined()
    expect(capturedEnv).toEqual({
      TERM: "dumb",
      NO_COLOR: "1",
      COLORTERM: "",
      PAGER: "cat",
      GIT_PAGER: "cat",
      GH_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
      GIT_EDITOR: "false",
      GIT_SEQUENCE_EDITOR: "false",
      DEBIAN_FRONTEND: "noninteractive",
      CARGO_TERM_PROGRESS_WHEN: "never",
      PIP_NO_INPUT: "1",
      PIP_PROGRESS_BAR: "off",
      OPENCODE_TERMINAL: "1",
    })
  }),
)

it.live("applies non-interactive defaults over process and session env while allowing hook overrides", () =>
  withEnv({ TERM: "xterm-256color", COLORTERM: "truecolor", PAGER: "less -R" }, () =>
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const environments = yield* SessionEnvironment.Service
      const hooks = yield* PluginHooks.Service
      const sessionID = SessionSchema.ID.create()
      // What the command itself sees, whichever runner starts it.
      const seen = Effect.fnUntraced(function* (metadata?: { sessionID: SessionSchema.ID }) {
        const names = ["TERM", "COLORTERM", "PAGER", "GIT_PAGER", "NO_COLOR", "OPENCODE_CUSTOM_SESSION_VAR"]
        const info = yield* shell.create({
          shell: "/bin/sh",
          command: names.map((name) => `echo "${name}=\${${name}-unset}"`).join("; "),
          timeout: 0,
          ...(metadata ? { metadata } : {}),
        })
        yield* shell.wait(info.id)
        return (yield* shell.result(info)).capture?.output.trim().split("\n")
      })

      expect(yield* seen()).toEqual([
        "TERM=dumb",
        "COLORTERM=",
        "PAGER=cat",
        "GIT_PAGER=cat",
        "NO_COLOR=1",
        "OPENCODE_CUSTOM_SESSION_VAR=unset",
      ])

      yield* environments.set(sessionID, {
        TERM: "screen-256color",
        COLORTERM: "24bit",
        PAGER: "most",
        GIT_PAGER: "delta",
        OPENCODE_CUSTOM_SESSION_VAR: "preserved",
      })
      expect(yield* seen({ sessionID })).toEqual([
        "TERM=dumb",
        "COLORTERM=",
        "PAGER=cat",
        "GIT_PAGER=cat",
        "NO_COLOR=1",
        "OPENCODE_CUSTOM_SESSION_VAR=preserved",
      ])

      yield* hooks.register("shell", "create.before", (invocation) =>
        Effect.sync(() => {
          invocation.env.TERM = "xterm-256color"
          invocation.env.PAGER = "less"
          delete invocation.env.NO_COLOR
        }),
      )
      expect(yield* seen({ sessionID })).toEqual([
        "TERM=xterm-256color",
        "COLORTERM=",
        "PAGER=less",
        "GIT_PAGER=cat",
        "NO_COLOR=unset",
        "OPENCODE_CUSTOM_SESSION_VAR=preserved",
      ])
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([Shell.node, PluginHooks.node, SessionEnvironment.node]), [
          Location.node.replace(tempLocationLayer),
          Global.node.replace(tempGlobalLayer),
          Config.node.replace(Config.testLayer()),
          Environment.node.replace(hostEnvironmentLayer),
        ]),
      ),
    ),
  ),
)
