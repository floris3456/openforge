import { expect } from "bun:test"
import { Effect, Layer, type Scope, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { SessionSchema } from "@opencode/core/session/schema"
import { Shell } from "@opencode/core/shell"
import { ShellRunner } from "@opencode/core/shell/runner"
import { Workspace } from "@opencode/core/workspace"
import { Shell as ShellSchema } from "@opencode/schema/shell"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withEnv } from "./fixture/env"
import { hostEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { location, tempLocationLayer } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const complete = (command: string) =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({ shell: "/bin/sh", command, timeout: 0 })
    yield* shell.wait(info.id)
    return info
  })

const withRunner = <A, E>(
  effect: Effect.Effect<A, E, Shell.Service | ShellRunner.Service | Bus.Service | Scope.Scope>,
  options?: ShellRunner.Options,
) =>
  effect.pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Shell.node, ShellRunner.node, Bus.node]), [
        Location.node.replace(tempLocationLayer),
        Global.node.replace(tempGlobalLayer),
        Config.node.replace(Config.testLayer()),
        Environment.node.replace(hostEnvironmentLayer),
        ShellRunner.node.replace(ShellRunner.configured(options)),
      ]),
    ),
  )

/** The commands the runner forgot, in their order. */
const forgotten = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const ids: string[] = []
  yield* bus.subscribe(ShellSchema.Event.Deleted).pipe(
    Stream.runForEach((event) => Effect.sync(() => ids.push(event.data.id))),
    Effect.forkScoped({ startImmediately: true }),
  )
  return ids
})

// openforge: upstream holds a command (`retain`) until its call has read the result. Our tool runner needs no hold: it
// knows a command it forgot again by its files, which stay.
it.live("a result is read whole however many commands ended since", () =>
  withRunner(
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const ids = yield* forgotten
      const first = yield* complete("printf kept; exit 3")
      yield* Effect.forEach(Array.from({ length: 30 }), () => complete("printf later"), { discard: true })
      expect(ids).toContain(first.id)
      expect(yield* Effect.promise(() => Bun.file(first.file).text())).toBe("kept")
      expect(yield* shell.result(first)).toMatchObject({
        info: { status: "exited", exit: 3 },
        capture: { output: "kept", truncated: false },
      })

      yield* shell.remove(first.id)
      expect(yield* Effect.promise(() => Bun.file(first.file).exists())).toBe(false)
      expect(yield* shell.get(first.id).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
    }),
  ),
)

it.live("keeps up to 25 exited shells and evicts only the oldest past them", () =>
  withRunner(
    Effect.gen(function* () {
      const ids = yield* forgotten
      const infos = yield* Effect.forEach(Array.from({ length: 25 }), () => complete("printf hello"))
      expect(ids).toEqual([])
      yield* complete("printf hello")
      yield* complete("printf hello")
      expect(ids).toEqual([infos[0]!.id, infos[1]!.id])
    }),
  ),
)

it.live(
  "the files of forgotten commands told in full go past a limit of their own, the oldest first; the others stay",
  () =>
    withRunner(
      Effect.gen(function* () {
        const shell = yield* Shell.Service
        const infos = yield* Effect.forEach(Array.from({ length: 35 }), (_, index) =>
          complete("printf hello").pipe(Effect.tap((info) => (index % 2 === 0 ? shell.told(info.id) : Effect.void))),
        )
        // 10 were forgotten, 5 of them told in full, and the files of 3 of those stay.
        const kept = yield* Effect.promise(() => Promise.all(infos.map((info) => Bun.file(info.file).exists())))
        expect(kept).toEqual(infos.map((_, index) => index !== 0 && index !== 2))
        expect(yield* shell.get(infos[0]!.id).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
        expect((yield* shell.result(infos[1]!)).capture?.output).toBe("hello")
      }),
      { told: 3 },
    ),
)

it.live("eviction makes progress past an already-removed shell", () =>
  withRunner(
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const ids = yield* forgotten
      const removed = yield* shell.create({ shell: "/bin/sh", command: "sleep 30", timeout: 0 })
      yield* shell.remove(removed.id)
      expect((yield* shell.result(removed)).capture).toBeUndefined()

      const oldest = yield* complete("printf hello")
      // Exceed the 25-entry retention cap with the removed ID at the head of the exit order.
      yield* Effect.forEach(Array.from({ length: 25 }), () => complete("printf hello"), { discard: true })
      expect(ids).toEqual([removed.id, oldest.id])

      const survivor = yield* complete("printf hello")
      expect(yield* shell.result(survivor)).toMatchObject({
        info: { status: "exited", exit: 0 },
        capture: { output: "hello", truncated: false },
      })
    }),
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
