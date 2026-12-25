import { $ } from "bun"
import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { PacerModels } from "@opencode/core/pacer/models"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { WorktreeTable } from "@opencode/core/worktree/sql"
import { WorktreeStrategies } from "@opencode/core/worktree/strategies"
import { Workspace } from "@opencode/core/workspace"
import { Model } from "@opencode/schema/model"
import { Effect, Layer } from "effect"
import { initRepo } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { codeModeListings, executeTool, toolIdentity } from "./lib/tool"
import { closedCatalog } from "./memory/fixture"
import { makePluginTestLayer, PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const alpha = { id: "test/alpha", name: "Alpha", released: 300, variants: ["fast"], cost: [], status: "beta" }
const beta = { id: "other/beta", name: "Beta", released: 200, variants: [], cost: [], status: "active" }
const gamma = { id: "other/gamma", name: "Gamma Flash", released: 100, variants: [], cost: [], status: "active" }
const gammaFree = { ...gamma, id: "other/gamma-free", name: "Gamma Flash Free" }
const gammaOld = {
  id: "other/gamma-old",
  name: "Gamma Flash Old",
  released: 50,
  variants: [],
  cost: [],
  status: "active",
}

it.effect("groups available models by provider with paging", () =>
  Effect.gen(function* () {
    const catalog = yield* Provider.Service
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const pluginHost = yield* PluginHost.make(plugins, "test")
    yield* catalog.transform((editor) => {
      editor.update(Provider.ID.make("other"), (provider) => {
        provider.name = "Other Provider"
      })
      editor.models.update(Provider.ID.make("test"), Model.ID.make("alpha"), (model) => {
        model.name = "Alpha"
        model.time.released = 300
        model.variants = [{ id: Model.VariantID.make("fast") }]
        model.status = "beta"
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("beta"), (model) => {
        model.name = "Beta"
        model.time.released = 200
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("gamma"), (model) => {
        model.name = "Gamma Flash"
        model.time.released = 100
        model.family = Model.Family.make("gamma")
      })
      // Same family and release day as gamma, like a free and a paid offering of one model.
      editor.models.update(Provider.ID.make("other"), Model.ID.make("gamma-free"), (model) => {
        model.name = "Gamma Flash Free"
        model.time.released = 100
        model.family = Model.Family.make("gamma")
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("gamma-old"), (model) => {
        model.name = "Gamma Flash Old"
        model.time.released = 50
        model.family = Model.Family.make("gamma")
      })
      editor.models.update(Provider.ID.make("other"), Model.ID.make("disabled"), (model) => {
        model.time.released = 400
        model.enabled = false
      })
    })
    yield* OpenCodeTools.Plugin.effect(pluginHost)
    // The caller runs on `test`, which sorts first despite `other` coming earlier alphabetically.
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: location.directory }),
      model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("alpha") }),
    })
    const registry = yield* Tool.Service
    const run = (input: Record<string, unknown>) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: `call-${JSON.stringify(input)}`,
          name: "execute",
          input: { code: `return await tools.openforge.models(${JSON.stringify(input)})` },
        },
      }).pipe(Effect.map((result) => JSON.parse(result.content?.[0]?.type === "text" ? result.content[0].text : "")))

    // Grouped by provider, newest first within each, disabled models excluded.
    expect(yield* run({})).toEqual({
      providers: [
        { id: "test", name: "test", models: [alpha] },
        { id: "other", name: "Other Provider", models: [beta, gamma, gammaFree] },
      ],
      total: 4,
      next: null,
    })

    // Paging slices the ordered list, so a page can end inside a provider group.
    expect(yield* run({ limit: 2 })).toEqual({
      providers: [
        { id: "test", name: "test", models: [alpha] },
        { id: "other", name: "Other Provider", models: [beta] },
      ],
      total: 4,
      next: 2,
    })
    expect(yield* run({ limit: 2, offset: 2 })).toEqual({
      providers: [{ id: "other", name: "Other Provider", models: [gamma, gammaFree] }],
      total: 4,
      next: null,
    })

    expect(yield* run({ provider: "other provider" })).toMatchObject({ total: 3, providers: [{ id: "other" }] })
    expect(yield* run({ provider: "test" })).toEqual({
      providers: [{ id: "test", name: "test", models: [alpha] }],
      total: 1,
      next: null,
    })

    // Every word of the query must appear somewhere in the reference or display name, ignoring case.
    expect(yield* run({ query: "GAMMA" })).toEqual({
      providers: [{ id: "other", name: "Other Provider", models: [gamma, gammaFree, gammaOld] }],
      total: 3,
      next: null,
    })
    expect(yield* run({ query: "test/" })).toMatchObject({ total: 1, providers: [{ id: "test" }] })
    expect(yield* run({ query: "other flash" })).toMatchObject({
      total: 3,
      providers: [{ models: [gamma, gammaFree, gammaOld] }],
    })
    expect(yield* run({ query: "gamma beta" })).toEqual({ providers: [], total: 0, next: null })

    // Browsing hides older versions of a family unless `all` is set; same-day siblings stay. Searches list every match.
    expect(yield* run({ all: true })).toMatchObject({
      total: 5,
      providers: [{ id: "test" }, { id: "other", models: [beta, gamma, gammaFree, gammaOld] }],
    })
    expect(yield* run({ query: "old" })).toMatchObject({ total: 1, providers: [{ models: [gammaOld] }] })
    expect(yield* run({ provider: "other", query: "alpha" })).toEqual({ providers: [], total: 0, next: null })
  }),
)

const approvals = { assertions: [] as Permission.AssertInput[], rejectEdit: false }
const worktreeIt = testEffect(
  makePluginTestLayer(
    permissionLayer({
      assert: (input) =>
        Effect.sync(() => approvals.assertions.push(input)).pipe(
          Effect.andThen(
            approvals.rejectEdit && input.action === "edit"
              ? Effect.fail(new Permission.CorrectedError({ feedback: "Keep this worktree" }))
              : Effect.void,
          ),
        ),
    }),
  ),
)

worktreeIt.live("creates, lists, and removes worktrees for the plugin's project", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const strategies = yield* WorktreeStrategies.Service
    const database = yield* Database.Service
    const parent = yield* tmpdirScoped()
    yield* Effect.promise(() => initRepo(location.directory))
    yield* database.db
      .insert(ProjectTable)
      .values({
        id: location.project.id,
        worktree: location.directory,
        sandboxes: [],
        time_created: 1,
        time_updated: 1,
      })
      .onConflictDoUpdate({ target: ProjectTable.id, set: { worktree: location.directory } })
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(WorktreeTable)
      .values({ project_id: location.project.id, directory: location.directory })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* strategies.transform((editor) => editor.configure({ directory: AbsolutePath.make(parent.path) }))
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const session = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const registry = yield* Tool.Service
    const program = (code: string) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${code}`, name: "execute", input: { code } },
      })
    const call = (name: string, input: Record<string, unknown>) =>
      program(`return await tools.openforge.${name}(${JSON.stringify(input)})`)
    const run = (name: string, input: Record<string, unknown>) =>
      call(name, input).pipe(
        Effect.map((result) => JSON.parse(result.content?.[0]?.type === "text" ? result.content[0].text : "")),
      )
    const directory = path.join(parent.path, "task")

    expect(yield* run("worktree_create", { name: " task " })).toEqual({ directory })
    expect(yield* Effect.promise(() => fs.stat(directory).then((stat) => stat.isDirectory()))).toBe(true)
    expect((yield* run("worktree_list", {})).worktrees).toContainEqual({ directory, strategy: "git" })

    // openforge: since v2.5.1 a script's error also names its place in the program, so the model finds the call.
    // The project checkout is not a removable worktree.
    expect(yield* call("worktree_remove", { directory: location.directory })).toMatchObject({
      content: [
        {
          type: "text",
          text: `Error: Unable to remove ${location.directory}: it is not a worktree of this project. Use worktree_list to see the project's worktrees.\n    at <program>:1:14`,
        },
      ],
      metadata: { error: true },
    })
    expect(yield* Effect.promise(() => fs.stat(location.directory).then((stat) => stat.isDirectory()))).toBe(true)

    // A dirty worktree is kept, and the failure leaves the choice to force removal to the model.
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "draft.txt"), "draft"))
    expect(yield* call("worktree_remove", { directory })).toMatchObject({
      content: [
        {
          type: "text",
          text: `Error: Unable to remove worktree ${directory}: it has modified or untracked files.\n    at <program>:1:14`,
        },
      ],
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, "draft.txt")).exists())).toBe(true)
    yield* Effect.promise(() => fs.rm(path.join(directory, "draft.txt")))

    // Removal requires the same approval as editing files in the worktree. Rejection feedback reaches the
    // program and the execute result, as it would reach the model from a direct call.
    approvals.assertions.length = 0
    approvals.rejectEdit = true
    expect(yield* call("worktree_remove", { directory })).toMatchObject({
      content: [{ type: "text", text: "Error: Keep this worktree\n    at <program>:1:14" }],
      metadata: { error: true },
    })
    expect(
      yield* program(
        `try { await tools.openforge.worktree_remove(${JSON.stringify({ directory })}) } catch (error) { return error.message }`,
      ),
    ).toMatchObject({ content: [{ type: "text", text: "Keep this worktree" }] })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).exists())).toBe(true)
    approvals.rejectEdit = false

    // Relative paths resolve from the session's directory for both approval and removal.
    expect(yield* run("worktree_remove", { directory: path.relative(location.directory, directory) })).toEqual({
      directory,
      removed: true,
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git")).exists())).toBe(false)
    // Permission resources always use forward slashes, including on Windows.
    const resource = directory.replaceAll("\\", "/")
    expect(approvals.assertions).toMatchObject([
      { action: "edit", resources: [resource], save: ["*"], sessionID: session.id },
      { action: "edit", resources: [resource], save: ["*"], sessionID: session.id },
      { action: "edit", resources: [resource], save: ["*"], sessionID: session.id },
    ])
    expect((yield* run("worktree_list", {})).worktrees).not.toContainEqual({ directory, strategy: "git" })

    // External git worktree changes are reconciled on list in both directions.
    const external = path.join(parent.path, "external")
    yield* Effect.promise(() => $`git worktree add --detach ${external} HEAD`.cwd(location.directory).quiet())
    expect((yield* run("worktree_list", {})).worktrees).toContainEqual({ directory: external, strategy: "git" })
    yield* Effect.promise(() => $`git worktree remove ${external}`.cwd(location.directory).quiet())
    yield* Effect.promise(() => $`git worktree prune`.cwd(location.directory).quiet())
    expect((yield* run("worktree_list", {})).worktrees).toEqual([{ directory: location.directory }])
  }),
)

const closedIt = testEffect(
  makePluginTestLayer(undefined, undefined, [PacerModels.node.replace(closedCatalog("shut-1").layer)]),
)

closedIt.effect("leaves out the models closed to agents, and names one a search meets", () =>
  Effect.gen(function* () {
    const catalog = yield* Provider.Service
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const pacer = Provider.ID.make("cliproxypacer")
    // The catalog calls one model of CLIProxyPacer's closed; another provider's of the same name isn't.
    yield* catalog.transform((editor) => {
      editor.models.update(pacer, Model.ID.make("shut-1"), (model) => {
        model.name = "Shut 1"
      })
      editor.models.update(pacer, Model.ID.make("open-1"), () => {})
      editor.models.update(Provider.ID.make("other"), Model.ID.make("shut-1"), () => {})
    })
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const registry = yield* Tool.Service
    const top = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const child = yield* sessions.create({ parentID: top.id })
    const run = (sessionID: Session.ID, input: Record<string, unknown>) =>
      executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: `call-${sessionID}-${JSON.stringify(input)}`,
          name: "execute",
          input: { code: `return await tools.openforge.models(${JSON.stringify(input)})` },
        },
      }).pipe(
        Effect.map((result) => JSON.parse(result.content?.[0]?.type === "text" ? result.content[0].text : "")),
        Effect.map(
          (answer: { providers: { models: { id: string }[] }[]; total: number; next: number | null; closed?: string[] }) => ({
            ids: answer.providers.flatMap((provider) => provider.models.map((model) => model.id)),
            total: answer.total,
            next: answer.next,
            closed: answer.closed,
          }),
        ),
      )

    expect(yield* run(top.id, {})).toEqual({
      ids: ["cliproxypacer/open-1", "other/shut-1"],
      total: 2,
      next: null,
      closed: undefined,
    })
    expect(yield* run(top.id, { limit: 1 })).toEqual({
      ids: ["cliproxypacer/open-1"],
      total: 2,
      next: 1,
      closed: undefined,
    })
    expect(yield* run(top.id, { limit: 1, offset: 1 })).toEqual({
      ids: ["other/shut-1"],
      total: 2,
      next: null,
      closed: undefined,
    })
    expect(yield* run(top.id, { query: "shut" })).toEqual({
      ids: ["other/shut-1"],
      total: 1,
      next: null,
      closed: ["Shut 1"],
    })

    // An image model is for the chat itself: a person's may use a closed one, a subagent may not.
    yield* catalog.transform((editor) =>
      editor.models.update(pacer, Model.ID.make("shut-1"), (model) => {
        model.type = "image"
      }),
    )
    expect((yield* run(top.id, { type: "image" })).ids).toEqual(["cliproxypacer/shut-1"])
    expect((yield* run(child.id, { type: "image" })).ids).toEqual([])
  }),
)

it.effect("adds nothing to a chat's system prompt", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const event = yield* hooks.trigger("session", "context", {
      sessionID: Session.ID.make("ses_opencode_hint"),
      agent: toolIdentity.agent,
      model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("alpha") }),
      system: [],
      messages: [],
      tools: { execute: { description: "execute", input: {} } },
      options: {},
    })
    expect(event.system).toEqual([])
  }),
)

it.effect("leaves a group out of Code Mode's catalog when the agent's rules deny all its tools", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const registry = yield* Tool.Service
    // openforge: since v2.6.7 the registry keeps a group whose tools are all denied; what counts is that the model
    // isn't shown it.
    const groups = (rules: Permission.Ruleset) =>
      registry
        .snapshot(Permission.Policy.fromRules(rules))
        .pipe(
          Effect.map((snapshot) =>
            CodeModeCatalog.build(snapshot.codeModeCatalog ?? { tools: [] }).blocks.flatMap((block) =>
              block._tag === "namespace" ? [block.path.join(".")] : [],
            ),
          ),
        )
    expect(yield* groups([])).toContain("openforge")
    expect(yield* groups([{ action: "openforge_*", resource: "*", effect: "deny" }])).not.toContain("openforge")
  }),
)

const confinedID = Workspace.ID.make("wrk_opencode_tools")
const confinedDirectory = AbsolutePath.make("/workspace")
const confined = testEffect(
  makePluginTestLayer(undefined, undefined, [
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of({
          directory: confinedDirectory,
          workspaceID: confinedID,
          project: {
            id: Project.ID.global,
            directory: confinedDirectory,
            canonical: confinedDirectory,
          },
        }),
      ),
    ),
    Environment.node.replace(
      Layer.succeed(Environment.Service, Environment.workspace(confinedID, Environment.makeMemoryDriver())),
    ),
  ]),
)

confined.effect("withholds session moves and worktrees from a confined workspace environment", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("alpha") })
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))

    const snapshot = yield* (yield* Tool.Service).snapshot()
    const paths = snapshot.codeModeCatalog ? codeModeListings(snapshot.codeModeCatalog).map((entry) => entry.path) : []
    expect(paths).toContain("openforge.session.rename")
    expect(paths).toContain("openforge.models")
    expect(paths).not.toContain("openforge.session.move")
    expect(paths).not.toContain("openforge.worktree_create")
    expect(paths).not.toContain("openforge.worktree_list")
    expect(paths).not.toContain("openforge.worktree_remove")

    // The worktree hint names tools this environment does not register.
    const event = yield* hooks.trigger("session", "context", {
      sessionID: Session.ID.make("ses_opencode_confined"),
      agent: toolIdentity.agent,
      model,
      system: [],
      messages: [],
      tools: { execute: { description: "execute", input: {} } },
      options: {},
    })
    expect(event.system).toEqual([])
  }),
)

it.effect("refuses to move a session that belongs to a workspace environment", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const caller = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const sandboxed = yield* sessions.create({
      location: Location.Ref.make({ directory: confinedDirectory, workspaceID: confinedID }),
    })
    const registry = yield* Tool.Service

    // A local caller may still name a workspace session, and moving it would strip its confinement.
    expect(
      yield* executeTool(registry, {
        sessionID: caller.id,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "call-move-workspace-session",
          name: "execute",
          input: {
            code: `return await tools.openforge.session.move({ sessionID: ${JSON.stringify(sandboxed.id)}, directory: ${JSON.stringify(location.directory)} })`,
          },
        },
      }),
    ).toMatchObject({
      content: [
        {
          type: "text",
          text: `Error: Unable to move session ${sandboxed.id}: a session in a workspace environment cannot change directories.\n    at <program>:1:14`,
        },
      ],
      metadata: { error: true },
    })
    expect((yield* sessions.get(sandboxed.id)).location.workspaceID).toBe(confinedID)
  }),
)
