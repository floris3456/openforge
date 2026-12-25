import path from "node:path"
import fs from "node:fs/promises"
import { describe, expect } from "bun:test"
import { DateTime, Deferred, Effect, Fiber, Layer } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Git } from "@opencode/core/git"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Machines } from "@opencode/core/machine/machines"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHomeRefresh } from "@opencode/core/session/home-refresh"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { Document, Info } from "@opencode/schema/config"
import { ConfigMachines } from "@opencode/schema/config/machines"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { locationNode } from "./fixture/location"
import { connected, git, sparseHome } from "./fixture/machine-home"
import { offlineModels } from "./fixture/models"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { languageModel } from "../../ai/test/lib/model"

// Workspace spec `docs/specs/enter-remote-folder.md`, section 9, "Kept current": a chat that starts at a home of a
// machine's folder brings the home's own files up to date first, as an enter does, and never waits long for it.

const llm = TestLLM.layer({ fallback: TestLLM.text("Done", "done") })

/**
 * A start waits long enough here for a refresh on a busy computer, which the real 3 seconds may not be. A test of a slow
 * start asks for the `real` wait, the service as openforge runs it.
 */
const services = (watch: boolean, wait: "patient" | "real" = "patient") =>
  Layer.merge(
    llm,
    AppNodeBuilder.build(
      LayerNode.group([Bus.node, Global.node, Session.node, LocationServiceMap.node, Machines.node]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: watch })),
        ...(wait === "patient"
          ? [SessionHomeRefresh.node.replace(SessionHomeRefresh.configured({ wait: "15 seconds" }))]
          : []),
        LayerNodePlatform.aiClient.replace(llm),
        Permission.node.replace(permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: () =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  languageModel({
                    id: "home",
                    provider: "test",
                    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                  }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
      ],
    ),
  )

const lead = (text: string) => `---\ndescription: The lead\nmode: primary\n---\n${text}\n`
const skill = (text: string) => `---\nname: landing\ndescription: ${text}\n---\nSteps\n`

/** The home of `devbox:/root/app` as the install names it, its files at `first`. */
const atHome = Effect.gen(function* () {
  const repository = yield* sparseHome
  yield* repository.push({
    "AGENTS.md": "rules-first\n",
    ".opencode/agent/lead.md": lead("lead-first"),
    ".opencode/skills/landing/SKILL.md": skill("skill-first"),
  })
  git(repository.home, "pull", "-q", "--ff-only")
  const global = yield* Global.Service
  yield* Effect.promise(() =>
    Bun.write(
      path.join(global.config, "opencode.json"),
      JSON.stringify({ machines: { homes: { [repository.home]: "devbox:/root/app" } } }),
    ),
  )
  const sessions = yield* Session.Service
  const test = yield* TestLLM.Test
  const asked = yield* repository.requests
  return {
    ...repository,
    sessions,
    /** How often the home asked its remote since the test began. */
    asked: repository.requests.pipe(Effect.map((count) => count - asked)),
    land: (text: string) =>
      repository.push({
        "AGENTS.md": `rules-${text}\n`,
        ".opencode/agent/lead.md": lead(`lead-${text}`),
        ".opencode/skills/landing/SKILL.md": skill(`skill-${text}`),
      }),
    start: (parentID?: Session.ID) =>
      sessions.create({
        ...(parentID ? { parentID } : { location: { directory: repository.home } }),
        title: "At home",
        agent: Agent.ID.make("lead"),
        model: Model.Ref.make({ id: Model.ID.make("home"), providerID: Provider.ID.make("test") }),
      }),
    say: (sessionID: Session.ID, text: string) =>
      sessions
        .prompt({ sessionID, text })
        .pipe(Effect.andThen(sessions.wait(sessionID)), Effect.timeout("20 seconds"), Effect.orDie),
    /** Each request's start, what precedes its messages, and its messages, as text. */
    sent: test.requests().pipe(
      Effect.map((requests) =>
        requests.map((request) => ({
          start: JSON.stringify([request.system, request.tools]),
          messages: JSON.stringify(request.messages),
        })),
      ),
    ),
    /** The lines the chat was told about its home, as the person sees them. */
    told: (sessionID: Session.ID) =>
      sessions
        .messages({ sessionID })
        .pipe(
          Effect.map((messages) =>
            messages.flatMap((message) =>
              message.type === "synthetic" && message.metadata?.source === "home" ? [message.text] : [],
            ),
          ),
        ),
  }
})

const soon = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    while (!(yield* check)) yield* Effect.promise(() => Bun.sleep(5))
  }).pipe(Effect.timeout("15 seconds"), Effect.orDie)

/** A home whose remote answers when `answer` is done, and how often it was asked. */
const remote = Effect.gen(function* () {
  const directory = AbsolutePath.make("/home/person/app")
  const answer = yield* Deferred.make<void, Git.OperationError>()
  const repository: Git.Repository = { worktree: directory, gitDirectory: directory, commonDirectory: directory }
  const asked = { count: 0 }
  const created = DateTime.makeUnsafe(Date.now())
  const layer = AppNodeBuilder.build(SessionHomeRefresh.node, [
    locationNode(directory),
    Global.node.replace(tempGlobalLayer),
    Config.node.replace(
      Config.testLayer([
        new Document({
          type: "document",
          info: new Info({ machines: new ConfigMachines.Info({ homes: { [directory]: "devbox:/root/app" } }) }),
        }),
      ]),
    ),
    SessionStore.node.replace(
      Layer.mock(SessionStore.Service, {
        get: (id) => Effect.succeed({ id, time: { created, updated: created } } as Session.Info),
      }),
    ),
    Git.node.replace(
      Layer.effect(
        Git.Service,
        Effect.gen(function* () {
          const real = yield* Git.Service
          return Git.Service.of({
            ...real,
            repo: { ...real.repo, discover: () => Effect.succeed(repository) },
            history: {
              ...real.history,
              branch: () => Effect.succeed("main"),
              head: () => Effect.succeed("first"),
            },
            sync: {
              ...real.sync,
              fetchBranch: () =>
                Effect.suspend(() => {
                  asked.count++
                  return Deferred.await(answer)
                }),
              fastForward: () => Effect.void,
            },
          })
        }),
      ).pipe(Layer.provide(AppNodeBuilder.build(LayerNode.group([Git.node])))),
    ),
  ])
  return { layer, answer, asked }
})

describe("a chat that starts at the home of a machine's folder", () => {
  it.live("shares the refresh under way at whatever moment of its start that one ends", () =>
    Effect.gen(function* () {
      const counts: number[] = []
      for (let moment = 0; moment < 40; moment++) {
        const home = yield* remote
        yield* Effect.gen(function* () {
          const refresh = yield* SessionHomeRefresh.Service
          const first = yield* refresh.start(Session.ID.make("ses_first")).pipe(Effect.forkChild)
          while (home.asked.count === 0) yield* Effect.yieldNow
          const second = yield* refresh.start(Session.ID.make("ses_second")).pipe(Effect.forkChild)
          for (let turn = 0; turn < moment; turn++) yield* Effect.yieldNow
          yield* Deferred.succeed(home.answer, undefined)
          yield* Fiber.join(first)
          yield* Fiber.join(second)
        }).pipe(Effect.provide(home.layer))
        counts.push(home.asked.count)
      }
      expect(counts).toEqual(counts.map(() => 1))
    }),
  )

  for (const watch of [true, false])
    it.live(`sends the remote's newest agent, instructions and skills in its first request, watcher ${watch}`, () =>
      Effect.gen(function* () {
        const home = yield* atHome
        // The home's services run before the change lands, as a service's do.
        const earlier = yield* home.start()
        yield* home.say(earlier.id, "hi")
        yield* home.land("second")
        const chat = yield* home.start()
        yield* home.say(chat.id, "hi")
        yield* home.say(chat.id, "again")
        const [before, first, next] = yield* home.sent
        for (const part of ["lead", "rules", "skill"]) {
          expect(before!.start).toContain(`${part}-first`)
          expect(first!.start).toContain(`${part}-second`)
          expect(first!.start).not.toContain(`${part}-first`)
        }
        expect(next!.start).toBe(first!.start)
        expect(next!.messages).not.toContain("-second")
        expect(yield* home.told(chat.id)).toEqual([])
      }).pipe(Effect.provide(services(watch))),
    )

  it.live("asks the remote once for several chats that start together, and never again for a chat that goes on", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      const chats = yield* Effect.all(
        Array.from({ length: 6 }, () => home.start()),
        { concurrency: "unbounded" },
      )
      yield* Effect.forEach(chats, (chat) => home.say(chat.id, "hi"), { concurrency: "unbounded" })
      expect(yield* home.asked).toBe(1)
      yield* home.say(chats[0]!.id, "again")
      expect(yield* home.asked).toBe(1)
    }).pipe(Effect.provide(services(false))),
  )

  it.live("counts a subagent's chat as a start", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      const parent = yield* home.start()
      yield* home.say(parent.id, "hi")
      yield* home.land("second")
      const child = yield* home.start(parent.id)
      yield* home.say(child.id, "hi")
      expect((yield* home.sent)[1]!.start).toContain("lead-second")
    }).pipe(Effect.provide(services(false))),
  )

  it.live("starts without it when it takes long, and is told of the change without its start changing", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      yield* home.land("second")
      yield* home.hold
      const chat = yield* home.start()
      // Waits out the real 3 seconds, not the other tests' 15. The remote still answers nothing, and the chat has its reply.
      const began = Date.now()
      yield* home.say(chat.id, "hi")
      const waited = Date.now() - began
      expect(waited).toBeGreaterThanOrEqual(3_000)
      expect(waited).toBeLessThan(15_000)
      expect((yield* home.sent)[0]!.start).toContain("lead-first")
      expect(yield* home.told(chat.id)).toEqual([])
      yield* home.release
      yield* soon(Effect.sync(() => git(home.home, "rev-parse", "HEAD") === git(home.origin, "rev-parse", "main")))
      const later = yield* home.start()
      yield* home.say(later.id, "hi")
      yield* home.say(chat.id, "again")
      const [first, other, next] = yield* home.sent
      expect(other!.start).toContain("lead-second")
      expect(next!.start).toBe(first!.start)
      expect(next!.messages).toContain("lead-second")
      expect(next!.messages).toContain("rules-second")
    }).pipe(Effect.provide(services(false, "real"))),
  )

  it.live("starts with its files as they are when the remote can't be reached, and says so in one line, once", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      yield* Effect.promise(() => fs.rename(home.origin, `${home.origin}.gone`))
      const chat = yield* home.start()
      yield* home.say(chat.id, "hi")
      yield* home.say(chat.id, "again")
      const told = yield* home.told(chat.id)
      expect(told).toHaveLength(1)
      expect(told[0]).toMatch(/^This home's own files couldn't be fetched again \([^\n]+\); they stay as they were\.$/)
      const [first, next] = yield* home.sent
      expect(first!.start).toContain("lead-first")
      expect(first!.messages).toContain("This home's own files couldn't be fetched again")
      expect(next!.start).toBe(first!.start)
    }).pipe(Effect.provide(services(false))),
  )

  it.live("says a failure that comes after the wait once, at the chat's next step, its start unchanged", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      yield* home.hold
      const chat = yield* home.start()
      // Waits out the real 3 seconds: the chat has its reply while the refresh still runs.
      yield* home.say(chat.id, "hi")
      expect(yield* home.told(chat.id)).toEqual([])
      yield* Effect.promise(() => fs.rename(home.origin, `${home.origin}.gone`))
      // Another start joins the refresh, or takes its result, as it was made before the refresh ended: once it has its
      // reply, the refresh has failed.
      const other = yield* home.start()
      yield* home.release
      yield* home.say(other.id, "hi")
      expect(yield* home.told(other.id)).toHaveLength(1)
      expect(yield* home.told(chat.id)).toEqual([])

      yield* home.say(chat.id, "again")
      yield* home.say(chat.id, "once more")
      const told = yield* home.told(chat.id)
      expect(told).toHaveLength(1)
      expect(told[0]).toMatch(/^This home's own files couldn't be fetched again \([^\n]+\); they stay as they were\.$/)
      expect(yield* home.asked).toBe(1)
      const [first, , next, last] = yield* home.sent
      expect(first!.messages).not.toContain("This home's own files")
      expect(next!.messages).toContain("This home's own files couldn't be fetched again")
      expect(next!.start).toBe(first!.start)
      expect(last!.start).toBe(first!.start)
    }).pipe(Effect.provide(services(false, "real"))),
  )

  it.live("keeps a commit of the home's own, and names what stopped the checkout", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      yield* Effect.promise(() => Bun.write(`${home.home}/AGENTS.md`, "rules-mine\n"))
      git(home.home, "commit", "-qam", "mine")
      const mine = git(home.home, "rev-parse", "HEAD")
      yield* home.land("second")
      const chat = yield* home.start()
      yield* home.say(chat.id, "hi")
      expect(git(home.home, "rev-parse", "HEAD")).toBe(mine)
      expect((yield* home.sent)[0]!.start).toContain("rules-mine")
      const told = yield* home.told(chat.id)
      expect(told).toHaveLength(1)
      expect(told[0]).toMatch(
        /^This home's own files were fetched again but couldn't be checked out \(.*fast-forward.*\); they stay as they were\.$/,
      )
    }).pipe(Effect.provide(services(false))),
  )

  it.live("an enter during a start's refresh joins it", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      const box = yield* connected("devbox")
      yield* box.files.mkdir("/root/app")
      yield* home.hold
      const chat = yield* home.start()
      yield* home.sessions.prompt({ sessionID: chat.id, text: "hi" })
      yield* soon(home.waiting)
      const other = yield* home.start()
      const entered = yield* home.sessions
        .enter({ sessionID: other.id, folder: "devbox:/root/app", resume: false })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.promise(() => Bun.sleep(100))
      yield* home.release
      const { content } = yield* Fiber.join(entered)
      expect(content.endsWith(`Use leave to return home to ${home.home}.`)).toBe(true)
      yield* home.sessions.wait(chat.id)
      expect(yield* home.asked).toBe(1)
    }).pipe(Effect.provide(services(false))),
  )

  it.live("says a failure once to a chat that entered before its first message", () =>
    Effect.gen(function* () {
      const home = yield* atHome
      const box = yield* connected("devbox")
      yield* box.files.mkdir("/root/app")
      yield* Effect.promise(() => fs.rename(home.origin, `${home.origin}.gone`))
      const chat = yield* home.start()
      const entered = yield* home.sessions.enter({ sessionID: chat.id, folder: "devbox:/root/app", resume: false })
      expect(entered.content).toContain("Its home's own files couldn't be fetched again")
      yield* home.say(chat.id, "hi")
      expect(yield* home.told(chat.id)).toEqual([])
    }).pipe(Effect.provide(services(false))),
  )
})
