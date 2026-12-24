import fs from "node:fs/promises"
import { describe, expect } from "bun:test"
import { Clock, Duration, Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import type { Entry } from "@opencode/schema/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environments"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { MachineCommand } from "@opencode/core/machine/command"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHomeRefresh } from "@opencode/core/session/home-refresh"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { PlaceTools } from "@opencode/core/tool/plugin/place"
import { execute } from "@opencode/core/tool/runtime"
import { Workspace } from "@opencode/core/workspace"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { connected, git, sparseHome } from "./fixture/machine-home"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { noToolCalls } from "./lib/tool"

// Workspace spec `docs/specs/enter-remote-folder.md`, sections 1 and 2: enter and leave, their results word for word,
// and each refusal leaving the chat where it was.

const it = testEffect(Layer.empty)

const context = (sessionID: SessionSchema.ID) => ({
  sessionID,
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_place"),
  id: ToolSchema.CallID.make("call_place"),
  progress: () => Effect.void,
  tool: noToolCalls,
})

const text = (result: { readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }> }) =>
  result.content.map((part) => part.text ?? "").join("")

const layer = (
  directory: AbsolutePath,
  options: { readonly machinesFlag?: boolean; readonly entries?: Entry[] } = {},
) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Environment.node,
      Environments.node,
      FileAccess.node,
      Flag.node,
      Machines.node,
      MachineCommand.node,
      Permission.node,
      Plugin.node,
      PluginHost.requirements,
      Session.node,
      SessionHomeRefresh.node,
      Tool.node,
      Workspace.node,
    ]),
    [
      Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory })))),
      Global.node.replace(Global.layerWith({ config: directory, tmp: directory })),
      // Flag's test layer brings the config it reads, which is the chat's config too.
      Flag.node.replace(
        Flag.testLayer(options.entries, { overrides: options.machinesFlag === false ? "-machines" : "machines" }),
      ),
      Config.node.replace(Config.testLayer(options.entries)),
      Permission.node.replace(Layer.mock(Permission.Service, { assert: () => Effect.void })),
    ],
  )

const seed = (directory: AbsolutePath, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, directory, slug: "place", version: "test" })
      .run()
      .pipe(Effect.orDie)
  })

const tools = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const host = yield* PluginHost.make(plugins, PlaceTools.Plugin.id)
  yield* PlaceTools.Plugin.effect(host)
  const registry = yield* Tool.Service
  const list = yield* registry.list()
  return { enter: list.find((tool) => tool.name === "enter"), leave: list.find((tool) => tool.name === "leave") }
})

describe("enter and leave", () => {
  it.live("are ordinary tools, offered only with the machines flag", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = AbsolutePath.make(tmp.path)
      const on = yield* tools.pipe(Effect.provide(layer(directory)))
      expect(on.enter?.options?.codemode).toBe(false)
      expect(on.leave?.options?.codemode).toBe(false)
      const off = yield* tools.pipe(Effect.provide(layer(directory, { machinesFlag: false })))
      expect(off.enter).toBeUndefined()
      expect(off.leave).toBeUndefined()
    }),
  )

  it.live("enter goes into a machine's folder, and leave comes home, word for word", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const home = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_place_enter")
      yield* Effect.gen(function* () {
        yield* seed(home, sessionID)
        const { enter, leave } = yield* tools
        const sessions = yield* Session.Service
        const environments = yield* Environments.Service
        const box = yield* connected("devbox")
        yield* box.files.mkdir("/root/app/src")

        const entered = yield* execute(enter!, { folder: "devbox:/root/app" }, context(sessionID))
        expect(text(entered)).toBe(
          "Entered devbox:/root/app (Linux x86_64, bash). From your next step every tool works there: files, search, shell, background commands, terminals and Code Mode's files. Its instructions, skills and agents follow. Each result inside starts with [devbox]. " +
            `Use leave to return home to ${home}.`,
        )
        expect(yield* sessions.place(sessionID)).toEqual({ machine: "devbox", folder: AbsolutePath.make("/root/app") })

        // A path relative to the folder inside, and `~` on the machine.
        yield* execute(enter!, { folder: "src" }, context(sessionID)).pipe(
          Effect.provideService(Environment.CurrentWorkingDirectory, {
            absolute: AbsolutePath.make("/root/app"),
            environment: yield* environments.get(Environment.ID.make("devbox")),
          }),
        )
        expect(yield* sessions.place(sessionID)).toEqual({
          machine: "devbox",
          folder: AbsolutePath.make("/root/app/src"),
        })
        yield* box.files.mkdir("/home/worker/x")
        yield* execute(enter!, { folder: "devbox:~/x" }, context(sessionID))
        expect(yield* sessions.place(sessionID)).toEqual({
          machine: "devbox",
          folder: AbsolutePath.make("/home/worker/x"),
        })

        const left = yield* execute(leave!, {}, context(sessionID))
        expect(text(left)).toBe(
          `Left devbox:/home/worker/x. You are home in ${home}, with its instructions, skills and agents again. Background commands started there keep running; their output still reaches you.`,
        )
        expect(yield* sessions.place(sessionID)).toBeUndefined()
        expect(text(yield* execute(leave!, {}, context(sessionID)))).toBe(`You are already home in ${home}.`)
      }).pipe(Effect.provide(layer(home)))
    }),
  )

  it.live("refuses an unknown machine, a missing folder, a machine that can't be reached and this computer", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const home = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_place_refuse")
      yield* Effect.gen(function* () {
        yield* seed(home, sessionID)
        const { enter } = yield* tools
        const sessions = yield* Session.Service
        const machines = yield* Machines.Service
        const refusal = (folder: string) =>
          execute(enter!, { folder }, context(sessionID)).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          )

        expect(yield* refusal("nowhere:/x")).toBe(
          "nowhere isn't a machine of this service: add it with `openforge machine add`.",
        )
        yield* connected("devbox")
        expect(yield* refusal("devbox:/root/x")).toBe("No such folder on devbox: /root/x.")
        yield* machines.add("asleep")
        expect(yield* refusal("asleep:/root")).toMatch(
          /^asleep can't be reached \(.+\)\. Nothing changed; you are still home\.$/,
        )
        expect(yield* refusal(`local:${home}`)).toBe(
          `enter takes a folder on another machine, written machine:/path. To come back to your home ${home}, use leave.`,
        )
        expect(yield* sessions.place(sessionID)).toBeUndefined()
      }).pipe(Effect.provide(layer(home)))
    }),
  )

  it.live("says a machine still on its first try hasn't answered yet, and one that refused can't be reached", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const home = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_place_slow")
      yield* Effect.gen(function* () {
        yield* seed(home, sessionID)
        const { enter } = yield* tools
        const sessions = yield* Session.Service
        const machines = yield* Machines.Service
        const commands = yield* MachineCommand.Service
        const slow = yield* machines.add("slow")
        const refused = yield* machines.add("refused")
        yield* commands.set(slow, ["sh", "-c", "exec sleep 300"])
        // It refuses the first try and answers nothing to the next, which still runs when the enter gives up.
        yield* commands.set(refused, [
          "sh",
          "-c",
          `[ -e '${home}/tried' ] && exec sleep 300; touch '${home}/tried'; echo 'ssh: connection refused' >&2; exit 255`,
        ])
        const refusal = (folder: string) =>
          execute(enter!, { folder }, context(sessionID)).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          )

        // Waits out the real 10 seconds, for both at once.
        const [first, second] = yield* Effect.all([refusal("slow:/root"), refusal("refused:/root")], {
          concurrency: "unbounded",
        })
        expect(first).toBe(
          "slow hasn't answered yet (10 seconds). Nothing changed; you are still home. Try again in a moment.",
        )
        expect(second).toBe("refused can't be reached (ssh: connection refused). Nothing changed; you are still home.")
        // The try goes on behind the refusal, so the next enter can find the machine there.
        expect(commands.state(slow)?._tag).toBe("Connecting")
        expect(yield* sessions.place(sessionID)).toBeUndefined()
      }).pipe(Effect.provide(layer(home)))
    }),
  )

  it.live("enter names the folder's CLIProxyPacer project, or says that it keeps the home's", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const home = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_place_project")
      const projects: Record<string, MachinePlace.Resolved> = {
        "/root/app": {
          directory: AbsolutePath.make("/root/app"),
          machine: Environment.ID.make("devbox"),
          project: {
            id: Project.ID.make("1f0c9d2e3b4a5f60718293a4b5c6d7e8f9012345"),
            directory: AbsolutePath.make("/root/app"),
            canonical: AbsolutePath.make("devbox:/root/app"),
          },
          vcs: { type: "git", store: AbsolutePath.make("/root/app/.git") },
          remote: "github.com/acme/app",
        },
      }
      const places = Layer.mock(MachinePlace.Service, {
        resolve: (_machine, directory) => Effect.succeed(projects[directory]),
      })
      const endpoint = Layer.mock(PacerEndpoint.Service, {
        get: () =>
          Effect.succeed({
            origin: "http://pacer.test",
            root: "http://pacer.test",
            baseURL: "http://pacer.test/v1",
            key: "test",
            keyFrom: "config" as const,
          }),
      })
      yield* Effect.gen(function* () {
        yield* seed(home, sessionID)
        const { enter } = yield* tools
        const sessions = yield* Session.Service
        const box = yield* connected("devbox")
        yield* box.files.mkdir("/root/app")
        yield* box.files.mkdir("/root/plain")

        expect(text(yield* execute(enter!, { folder: "devbox:/root/app" }, context(sessionID)))).toContain(
          "Its instructions, skills and agents follow. This folder is CLIProxyPacer project app: memory, tasks and reviews go there until you leave. Each result inside starts with [devbox].",
        )
        expect(yield* sessions.place(sessionID)).toEqual({
          machine: "devbox",
          folder: AbsolutePath.make("/root/app"),
          project: { id: "1f0c9d2e3b4a5f60718293a4b5c6d7e8f9012345", name: "app", remote: "github.com/acme/app" },
        })

        expect(text(yield* execute(enter!, { folder: "devbox:/root/plain" }, context(sessionID)))).toContain(
          "Its instructions, skills and agents follow. This folder isn't a CLIProxyPacer project, so memory, tasks and reviews stay with your home's project. Each result inside starts with [devbox].",
        )
        expect(yield* sessions.place(sessionID)).toEqual({
          machine: "devbox",
          folder: AbsolutePath.make("/root/plain"),
        })
      }).pipe(Effect.provide(Layer.mergeAll(places, endpoint)), Effect.provide(layer(home)))
    }),
  )
})

/** Runs `body` with a chat at the home, and what `enter` of a folder says to it after the usual words. */
const atHome = <A, E, R>(
  repository: Effect.Success<typeof sparseHome>,
  body: (enter: (folder: string) => Effect.Effect<string>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sessionID = SessionSchema.ID.make("ses_place_refresh")
    yield* seed(repository.home, sessionID)
    const { enter } = yield* tools
    const box = yield* connected("devbox")
    yield* box.files.mkdir("/root/app/src")
    yield* box.files.mkdir("/root/wt/topic")
    const other = yield* connected("other")
    yield* other.files.mkdir("/root/app")
    return yield* body((folder) =>
      execute(enter!, { folder }, context(sessionID)).pipe(
        Effect.map((result) => text(result).split(`Use leave to return home to ${repository.home}.`)[1]!.trim()),
        Effect.orDie,
      ),
    )
  }).pipe(Effect.provide(layer(repository.home, { entries: repository.entries })))

// Spec section 9, "Kept current": each enter of the home's machine brings the home's own files to its remote's newest
// commit. What stops that is said in the result, and never costs the home a change or a commit of its own.
describe("entering a machine from the home of a folder there", () => {
  for (const folder of ["devbox:/root/app", "devbox:/root/app/src", "devbox:/root/wt/topic"])
    it.live(`brings the home's own files to the remote's newest commit: ${folder}`, () =>
      Effect.gen(function* () {
        const repository = yield* sparseHome
        yield* atHome(repository, (enter) =>
          Effect.gen(function* () {
            yield* repository.push({
              "AGENTS.md": "# second\n",
              ".opencode/agent/planner.md": "new\n",
              "src/main.ts": "second\n",
            })
            expect(yield* enter(folder)).toBe("")
            expect(yield* repository.file("AGENTS.md")).toBe("# second\n")
            expect(yield* repository.file(".opencode/agent/planner.md")).toBe("new\n")
            expect(git(repository.home, "rev-parse", "HEAD")).toBe(git(repository.origin, "rev-parse", "main"))
            expect(git(repository.home, "status", "--porcelain")).toBe("")
            // Still without the code, on disk and in its objects.
            expect(yield* repository.file("src/main.ts")).toBeUndefined()
            expect(git(repository.home, "rev-list", "--objects", "--missing=print", "HEAD")).toMatch(/^\?/m)
          }),
        )
      }),
    )

  it.live("leaves them alone for a folder on another machine", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          yield* repository.push({ "AGENTS.md": "# second\n" })
          expect(yield* enter("other:/root/app")).toBe("")
          expect(yield* repository.file("AGENTS.md")).toBe("# first\n")
        }),
      )
    }),
  )

  it.live("does so for several enters at once", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          yield* repository.push({ "AGENTS.md": "# second\n" })
          const said = yield* Effect.all(
            Array.from({ length: 6 }, () => enter("devbox:/root/app")),
            { concurrency: "unbounded" },
          )
          expect(said).toEqual(["", "", "", "", "", ""])
          expect(yield* repository.file("AGENTS.md")).toBe("# second\n")
        }),
      )
    }),
  )

  it.live("says why the fetch failed", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.rename(repository.origin, `${repository.origin}.gone`))
          expect(yield* enter("devbox:/root/app")).toMatch(
            /^Its home's own files couldn't be fetched again \(.+\); they stay as they were\.$/,
          )
          expect(yield* repository.file("AGENTS.md")).toBe("# first\n")
        }),
      )
    }),
  )

  it.live("says that the checkout failed and why, and does it at the next enter", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          yield* repository.push({ "AGENTS.md": "# second\n" })
          yield* repository.remote("ends")
          expect(yield* enter("devbox:/root/app")).toMatch(
            /^Its home's own files were fetched again but couldn't be checked out \(.+\); they stay as they were\.$/,
          )
          expect(yield* repository.file("AGENTS.md")).toBe("# first\n")
          expect(git(repository.home, "status", "--porcelain")).toBe("")

          yield* repository.remote("serves")
          expect(yield* enter("devbox:/root/app")).toBe("")
          expect(yield* repository.file("AGENTS.md")).toBe("# second\n")
        }),
      )
    }),
  )

  it.live("says that the checkout timed out, and does it at the next enter", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      const live = Clock.Clock.defaultValue()
      // The refresh's 30 seconds are over as soon as the checkout waits for the remote.
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
        currentTimeMillis: live.currentTimeMillis,
        currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
        currentTimeNanos: live.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: live.monotonicTimeNanos,
        sleep: (duration) =>
          Duration.toSeconds(duration) === 30
            ? Effect.promise(async () => {
                while (!(await Bun.file(repository.downloading).exists())) await Bun.sleep(5)
              })
            : live.sleep(duration),
      }
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          yield* repository.push({ "AGENTS.md": "# second\n" })
          yield* repository.remote("hangs")
          expect(yield* enter("devbox:/root/app").pipe(Effect.provideService(Clock.Clock, clock))).toBe(
            "Its home's own files were fetched again but couldn't be checked out (not done within 30 seconds); they stay as they were.",
          )
          expect(yield* repository.file("AGENTS.md")).toBe("# first\n")
          expect(git(repository.home, "status", "--porcelain")).toBe("")

          yield* repository.remote("serves")
          expect(yield* enter("devbox:/root/app")).toBe("")
          expect(yield* repository.file("AGENTS.md")).toBe("# second\n")
        }),
      )
    }),
  )

  it.live("keeps a local change, and names the file that stops the checkout", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => Bun.write(`${repository.home}/AGENTS.md`, "# mine\n"))
          yield* repository.push({ ".opencode/agent/lead.md": "second\n" })
          expect(yield* enter("devbox:/root/app")).toBe("")
          expect(yield* repository.file("AGENTS.md")).toBe("# mine\n")
          expect(yield* repository.file(".opencode/agent/lead.md")).toBe("second\n")

          yield* repository.push({ "AGENTS.md": "# third\n", ".opencode/agent/lead.md": "third\n" })
          const said = yield* enter("devbox:/root/app")
          expect(said).toStartWith("Its home's own files were fetched again but couldn't be checked out (")
          expect(said).toContain("AGENTS.md); they stay as they were.")
          expect(yield* repository.file("AGENTS.md")).toBe("# mine\n")
          expect(yield* repository.file(".opencode/agent/lead.md")).toBe("second\n")
        }),
      )
    }),
  )

  it.live("keeps a local commit, and says that it stops the checkout", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => Bun.write(`${repository.home}/AGENTS.md`, "# mine\n"))
          git(repository.home, "commit", "-qam", "mine")
          const mine = git(repository.home, "rev-parse", "HEAD")
          expect(yield* enter("devbox:/root/app")).toBe("")
          expect(git(repository.home, "rev-parse", "main")).toBe(mine)

          yield* repository.push({ ".opencode/agent/lead.md": "second\n" })
          expect(yield* enter("devbox:/root/app")).toMatch(
            /^Its home's own files were fetched again but couldn't be checked out \(.*fast-forward.*\); they stay as they were\.$/,
          )
          expect(git(repository.home, "rev-parse", "main")).toBe(mine)
          expect(yield* repository.file("AGENTS.md")).toBe("# mine\n")
        }),
      )
    }),
  )

  it.live("says that a home on no branch has nothing to follow", () =>
    Effect.gen(function* () {
      const repository = yield* sparseHome
      yield* atHome(repository, (enter) =>
        Effect.gen(function* () {
          git(repository.home, "checkout", "-q", "--detach")
          expect(yield* enter("devbox:/root/app")).toBe(
            "Its home's own files couldn't be fetched again (it is on no branch); they stay as they were.",
          )
        }),
      )
    }),
  )
})
