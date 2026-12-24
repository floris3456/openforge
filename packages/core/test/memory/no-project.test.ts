import fs from "fs"
import os from "os"
import path from "path"
import { afterAll, describe, expect } from "bun:test"
import { type LLMRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import type { FileSystem } from "@opencode/core/filesystem"
import { Image } from "@opencode/core/image"
import { Instance } from "@opencode/core/instance"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Instructions } from "@opencode/core/instructions/index"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { McpInstructions } from "@opencode/core/mcp/instructions"
import { MemoryClient } from "@opencode/core/memory/client"
import { MemoryTexts } from "@opencode/core/memory/texts"
import { Model } from "@opencode/core/model"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerProject } from "@opencode/core/pacer/project"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { PacerTools } from "@opencode/core/pacer/tools"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Skill } from "@opencode/core/skill"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { Node, makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Duration, Effect, Layer, Schema, SubscriptionRef } from "effect"
import { FetchHttpClient } from "effect/http"
import { initRepo } from "../fixture/git"
import { promptLocationNode } from "../fixture/prompt-location"
import { it } from "../lib/effect"
import { permissionLayer } from "../lib/permission"
import { catalogOf, codeModeList, endpointAt, key, pacerToolsNode, poll, primeTools, startProxied } from "./fixture"
import { languageModel } from "../../../ai/test/lib/model"

// The tools of a chat in no project (the workspace's spec `docs/specs/cpp-projects.md`, "What a project is": a chat
// outside git "names none, makes none and gets no memory and no task tools"), through the real runner over the small
// memory server, beside a chat of a git repository that has them: direct, as CLIProxyPacer places them by default, and
// with `task` in Code Mode (`tools.task_codemode`), where the catalog is the chat's list's too.

const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "in-git-")))
const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "outside-git-")))
/** A second repository, a helper's own checkout. */
const ownRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-git-")))
await initRepo(repo)
await initRepo(ownRepo)
const server = startProxied()
afterAll(async () => {
  await server.stop()
  for (const directory of [repo, outside, ownRepo]) fs.rmSync(directory, { recursive: true, force: true })
})

const endpointRef = Effect.runSync(SubscriptionRef.make<PacerEndpoint.Endpoint | undefined>(endpointAt(server.origin)))
const catalogRef = Effect.runSync(
  SubscriptionRef.make<PacerModels.Catalog | undefined>(catalogOf(true, { prompt: false })),
)
const endpoints = Layer.succeed(
  PacerEndpoint.Service,
  PacerEndpoint.Service.of({
    get: () => SubscriptionRef.get(endpointRef),
    changes: () => SubscriptionRef.changes(endpointRef),
  }),
)
const catalogs = Layer.succeed(
  PacerModels.Service,
  PacerModels.Service.of({
    get: () => SubscriptionRef.get(catalogRef),
    changes: () => SubscriptionRef.changes(catalogRef),
    refresh: () => Effect.void,
  }),
)
const client = Layer.fresh(MemoryClient.layer).pipe(
  Layer.provide(Layer.fresh(PacerHttp.layer).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(endpoints))),
)

const requests: LLMRequest[] = []
const testLLM = TestLLM.layer({
  fallback: TestLLM.text("Done.", "done"),
  transformRequest: (request) => {
    requests.push(request)
    return request
  },
})
const model = languageModel({
  id: "fake-model",
  provider: "fake",
  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
})
const models = Layer.mock(SessionRunnerModel.Service)({
  select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
  resolve: () =>
    Effect.succeed(
      SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
      }),
    ),
})
const none = { load: () => Effect.succeed(Instructions.empty) }
/** A direct tool and a Code Mode one of openforge's own, beside CPP's. */
const own = makeLocationNode({
  name: "test/no-project-tools",
  layer: Layer.effectDiscard(
    Tool.Service.use((registry) =>
      registry.transform((editor) => {
        editor.add({
          name: "echo",
          description: "Echo text",
          options: { codemode: false },
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.Struct({ text: Schema.String }),
          execute: ({ text }) => Effect.succeed({ output: { text }, content: text }),
        })
        editor.add({
          name: "weather",
          description: "Today's weather",
          options: { codemode: true },
          input: Schema.Struct({ city: Schema.String }),
          output: Schema.Struct({ text: Schema.String }),
          execute: ({ city }) => Effect.succeed({ output: { text: city }, content: city }),
        })
      }),
    ),
  ),
  deps: [Tool.node],
})
const memoryTools = pacerToolsNode("test/no-project-pacer-tools")

/**
 * Every folder's services as a location of its own, each with its project resolved as openforge resolves it, as the
 * service has them: a helper's chat reaches its lead's location through them, wherever the lead now is.
 */
const projectLocations = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const projects = yield* Project.Service
      const map: Context.Service.Shape<typeof LocationServiceMap.Service> = yield* makeLocationServiceMap(
        (ref: Location.Ref) =>
          LayerNode.compile(
            LayerNode.group([PluginHooks.node, Image.node, Skill.node, Plugin.node, PacerProject.node]),
            {
              shared: Node.tags.values.global,
              replacements: [
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
                Project.node.replace(Layer.succeed(Project.Service, projects)),
                Location.node.replace(Location.boundNode(ref)),
                Config.node.replace(Config.testLayer()),
                Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
                Instance.node.replace(
                  Layer.succeed(
                    Instance.Service,
                    Instance.Service.of({ provide: (session) => Effect.provide(map.get(session.location)) }),
                  ),
                ),
              ],
            },
          ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
        // As the service keeps them: a location's services stay once booted.
        { idleTimeToLive: Duration.infinity },
      )
      return map
    }),
  ),
  deps: [Bus.node, SessionStore.node, Project.node],
})

/** The runner's graph for chats whose folder is `directory`, its project resolved as openforge resolves it. */
const layerAt = (
  directory: string,
  locations: LayerNode.Provider<LocationServiceMap.Service, never, typeof Node.tags.values.global> = promptLocationNode,
) => {
  const replacements: LayerNode.Replacements = [
    Snapshot.node.replace(Snapshot.noopLayer),
    LayerNodePlatform.aiClient.replace(testLLM),
    SessionRunnerModel.node.replace(models),
    InstructionBuiltIns.node.replace(Layer.mock(InstructionBuiltIns.Service, none)),
    InstructionDiscovery.node.replace(
      Layer.mock(InstructionDiscovery.Service, { project: true, global: true, claude: false, ...none }),
    ),
    SkillInstructions.node.replace(Layer.mock(SkillInstructions.Service, none)),
    ReferenceInstructions.node.replace(Layer.mock(ReferenceInstructions.Service, none)),
    McpInstructions.node.replace(Layer.mock(McpInstructions.Service, none)),
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(directory) })),
    Config.node.replace(Config.testLayer()),
    Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
    PluginSupervisor.node.replace(Layer.empty),
    Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
    PacerEndpoint.node.replace(endpoints),
    PacerModels.node.replace(catalogs),
    MemoryClient.node.replace(client),
  ]
  const execution = Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const runner = yield* SessionRunner.Service
      const drain = (sessionID: Session.ID, force: boolean): Effect.Effect<void, SessionRunner.RunError> =>
        runner.drain({ sessionID, at: { _tag: "Fresh", forced: force } }).pipe(Effect.asVoid)
      const coordinator = yield* SessionRunCoordinator.make<Session.ID, SessionRunner.RunError>({ drain })
      return SessionExecution.Service.of({
        active: coordinator.active,
        isActive: coordinator.isActive,
        resume: coordinator.run,
        wake: coordinator.wake,
        // The in-memory doorbell never hears the database ring, so a poke rings it.
        poke: coordinator.wake,
        interrupt: (sessionID) => coordinator.interrupt(sessionID),
        awaitIdle: coordinator.awaitIdle,
      })
    }),
  ).pipe(Layer.provide(AppNodeBuilder.build(SessionRunnerLLM.node, replacements)), Layer.orDie)
  return AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      KV.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Agent.node,
      Model.node,
      PluginHooks.node,
      Tool.node,
      own,
      memoryTools,
      PacerTools.node,
      MemoryTexts.node,
      Config.node,
      Location.node,
      Project.node,
      Snapshot.node,
      SessionRunnerLLM.node,
      Session.node,
    ]),
    [
      ...replacements,
      Bus.node.replace(Bus.configured({ persist: true })),
      LocationServiceMap.node.replace(locations),
      Model.node.replace(
        Layer.mock(Model.Service, {
          get: () => Effect.undefined,
          all: () => Effect.succeed([]),
          available: () => Effect.succeed([]),
          default: () => Effect.undefined,
          small: () => Effect.undefined,
        }),
      ),
      SessionExecution.node.replace(execution),
    ],
  ).pipe(Layer.provideMerge(testLLM))
}

/**
 * A new chat of the folder `directory`, in the project openforge resolves for it, after an earlier chat at the
 * endpoint read the memory tools (so they are registered, as openforge registers them): its first request, and the
 * listing of `task` in the registry's Code Mode catalog, if any.
 */
const firstRequest = (directory: string) =>
  Effect.gen(function* () {
    yield* primeTools(`elsewhere-${crypto.randomUUID().slice(0, 8)}`)
    const texts = yield* MemoryTexts.Service
    yield* poll("memory's texts are kept", () => Effect.runSync(texts.get()) !== undefined)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.mode = "primary"
      })
    })
    const location = yield* Location.Service
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: location.project.id, worktree: location.directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const sessionID = Session.ID.make(`ses_noproject_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: location.project.id,
        // On CLIProxyPacer, whose list the chat reads before its instructions.
        model: { id: "fake-model", providerID: PacerEndpoint.id },
        slug: sessionID,
        directory: location.directory,
        title: "test",
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
    const session = yield* Session.Service
    const started = requests.length
    yield* session.prompt({ sessionID, text: "hello", resume: false }).pipe(Effect.andThen(session.resume(sessionID)))
    const registry = yield* Tool.Service
    const catalog = (yield* registry.snapshot()).codeModeCatalog
    return {
      git: location.vcs?.type === "git",
      request: requests[started],
      catalog,
    }
  }).pipe(Effect.provide(layerAt(directory)), Effect.scoped)

/**
 * The first request of a helper whose folder is `directory` and whose lead's is `leadDirectory`, as a helper is left
 * when its lead moves, then its `task` call with `call` when given: the request, and what each of the helper's
 * requests to CPP named as its project.
 */
const helperRequest = (directory: string, leadDirectory: string, call?: Record<string, unknown>) =>
  Effect.gen(function* () {
    yield* primeTools(`elsewhere-${crypto.randomUUID().slice(0, 8)}`)
    const texts = yield* MemoryTexts.Service
    yield* poll("memory's texts are kept", () => Effect.runSync(texts.get()) !== undefined)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.mode = "primary"
      })
    })
    const location = yield* Location.Service
    const projects = yield* Project.Service
    const lead = yield* projects.resolve(AbsolutePath.make(leadDirectory), { persist: false })
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values([
        { id: lead.id, worktree: AbsolutePath.make(leadDirectory), sandboxes: [] },
        { id: location.project.id, worktree: location.directory, sandboxes: [] },
      ])
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const leadID = Session.ID.make(`ses_lead_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`)
    const sessionID = Session.ID.make(`ses_helper_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`)
    yield* db
      .insert(SessionTable)
      .values([
        {
          id: leadID,
          project_id: lead.id,
          slug: leadID,
          directory: AbsolutePath.make(leadDirectory),
          title: "lead",
          version: "test",
        },
        {
          id: sessionID,
          project_id: location.project.id,
          parent_id: leadID,
          model: { id: "fake-model", providerID: PacerEndpoint.id },
          slug: sessionID,
          directory: location.directory,
          title: "helper",
          version: "test",
        },
      ])
      .run()
      .pipe(Effect.orDie)
    const llm = yield* TestLLM.Test
    if (call) yield* llm.push(TestLLM.toolCall("call-task", "task", call), TestLLM.text("Done.", "done"))
    const session = yield* Session.Service
    const started = requests.length
    const seen = server.received.length
    yield* session.prompt({ sessionID, text: "hello", resume: false }).pipe(Effect.andThen(session.resume(sessionID)))
    return {
      lead: lead.id,
      own: location.project.id,
      request: requests[started],
      named: server.received
        .slice(seen)
        .filter((item) => item.pacer["x-pacer-session"] === PacerSessionID.make(sessionID))
        .map((item) => ({
          call: `${item.method} ${item.path}`,
          project: item.pacer["x-pacer-project"],
          name: item.pacer["x-pacer-project-name"],
        })),
    }
  }).pipe(Effect.provide(layerAt(directory, projectLocations)), Effect.scoped)

/** The titles of the tasks in work on project `project`'s board, as the small memory server keeps it. */
const board = (project: string) =>
  Effect.promise(async () => {
    const answer = await fetch(`${server.store.url}/pacer/v1/memory/${project}/tasks`, {
      headers: { authorization: `Bearer ${key}` },
    })
    const body = (await answer.json()) as { tasks: ReadonlyArray<{ title: string }> }
    return body.tasks.map((task) => task.title)
  })

/** The request's direct tools but Code Mode's own. */
const names = (request: LLMRequest | undefined) =>
  (request?.tools ?? []).map((tool) => tool.name).filter((name) => name !== "execute")
const memoryNames = ["forget", "recall", "remember", "task"]
const systemText = (request: LLMRequest | undefined) => (request?.system ?? []).map((part) => part.text).join("\n\n")
// openforge: since v2.6.7 a group's line has no count, and a tool of its own stands among the listed ones: so whole
// texts are compared.
/** The catalog as the system prompt holds it, without the top-level tools named in `without`. */
const catalogText = (catalog: CodeModeCatalog.Inventory | undefined, without: ReadonlyArray<string> = []) =>
  CodeModeInstructions.render(
    CodeModeCatalog.build({ tools: (catalog?.tools ?? []).filter((entry) => !without.includes(entry.name)) }),
  )

describe("a chat in no project", () => {
  it.live("gets no memory tools where they are direct; its other tools are a git chat's, byte for byte", () =>
    Effect.gen(function* () {
      server.reset()
      Effect.runSync(SubscriptionRef.set(catalogRef, catalogOf(true, { prompt: false })))
      const inGit = yield* firstRequest(repo)
      const outsideGit = yield* firstRequest(outside)
      expect([inGit.git, outsideGit.git]).toEqual([true, false])

      expect(names(inGit.request).toSorted()).toEqual(["echo", ...memoryNames])
      expect(names(outsideGit.request)).toEqual(["echo"])
      expect(outsideGit.request?.tools).toEqual(inGit.request?.tools.filter((tool) => !memoryNames.includes(tool.name)))
      expect(systemText(inGit.request)).toContain(catalogText(inGit.catalog))
      expect(systemText(outsideGit.request)).toContain(catalogText(inGit.catalog))
    }),
  )

  it.live("gets no task tool where it is Code Mode's; the rest of its catalog is a git chat's, byte for byte", () =>
    Effect.gen(function* () {
      server.reset()
      // CLIProxyPacer's `tools.task_codemode`: its capabilities and its lists say `task` runs in Code Mode.
      server.control.answer = codeModeList(server, ["task"])
      Effect.runSync(SubscriptionRef.set(catalogRef, catalogOf(true, { prompt: false, codemode: ["task"] })))
      const inGit = yield* firstRequest(repo)
      const outsideGit = yield* firstRequest(outside)

      expect(names(inGit.request).toSorted()).toEqual(["echo", "forget", "recall", "remember"])
      expect(names(outsideGit.request)).toEqual(["echo"])
      expect(outsideGit.request?.tools).toEqual(inGit.request?.tools.filter((tool) => !memoryNames.includes(tool.name)))
      const listed = catalogText(inGit.catalog)
      expect(listed).toContain("- tools.task(")
      expect(listed).toContain("weather")
      expect(systemText(inGit.request)).toContain(listed)
      // Its catalog is the git chat's without `task`'s lines.
      expect(systemText(outsideGit.request)).toContain(catalogText(inGit.catalog, ["task"]))
      expect(systemText(outsideGit.request)).not.toContain("tools.task(")
    }),
  )
})

// A helper whose own folder gives it no project takes its lead's (workspace task 0v61fkfkn7sh): theorysnap's helpers
// stayed in the workspace outside git when their leads moved into the repository.
describe("a helper of a chat in git", () => {
  it.live("outside git, gets the memory tools, names its lead's project and makes its task on the lead's board", () =>
    Effect.gen(function* () {
      server.reset()
      Effect.runSync(SubscriptionRef.set(catalogRef, catalogOf(true, { prompt: false })))
      const helper = yield* helperRequest(outside, repo, { title: "Helper's task" })

      expect(names(helper.request).toSorted()).toEqual(["echo", ...memoryNames])
      expect(helper.named.map((item) => item.call)).toContain("GET /pacer/v1/tools")
      expect(helper.named.map((item) => item.call)).toContain("POST /pacer/v1/tools/task")
      for (const item of helper.named)
        expect(item).toEqual({ call: item.call, project: helper.lead, name: path.basename(repo) })
      expect(yield* board(helper.lead)).toContain("Helper's task")
    }),
  )

  it.live("in a git repository of its own, keeps its own project", () =>
    Effect.gen(function* () {
      server.reset()
      Effect.runSync(SubscriptionRef.set(catalogRef, catalogOf(true, { prompt: false })))
      const helper = yield* helperRequest(ownRepo, repo)

      expect(names(helper.request).toSorted()).toEqual(["echo", ...memoryNames])
      expect(helper.named.map((item) => item.call)).toContain("GET /pacer/v1/tools")
      for (const item of helper.named)
        expect(item).toEqual({ call: item.call, project: helper.own, name: path.basename(ownRepo) })
    }),
  )

  it.live("of a lead outside git, gets no memory tools and names no project", () =>
    Effect.gen(function* () {
      server.reset()
      Effect.runSync(SubscriptionRef.set(catalogRef, catalogOf(true, { prompt: false })))
      const helper = yield* helperRequest(outside, outside)

      expect(names(helper.request)).toEqual(["echo"])
      expect(helper.named.filter((item) => item.project !== undefined || item.name !== undefined)).toEqual([])
    }),
  )
})
