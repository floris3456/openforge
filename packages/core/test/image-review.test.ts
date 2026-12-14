import { describe, expect } from "bun:test"
import { Effect, Layer, SubscriptionRef } from "effect"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ImageBank } from "@opencode/core/image/bank"
import { ImageFit } from "@opencode/core/image/fit"
import { Location } from "@opencode/core/location"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerTools } from "@opencode/core/pacer/tools"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { ImageTool } from "@opencode/core/tool/plugin/image"
import { definition } from "@opencode/core/tool/runtime"
import { Document, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { noToolCalls, registerToolPlugin, toolIdentity } from "./lib/tool"
import { catalogOf } from "./memory/fixture"
import { endpointOf, fakeCpp, startTools } from "./pacer/fake-tools"

// Spec agent-notes, section 1, item 11, as changed on 2026-12-14: a review item is read with CLIProxyPacer's task tool,
// `task({ id, item })`, whose picture arrives as an image (the pacer tools' plugin). image.show shows the chat's own images
// only, the same whatever the server says it has.

const opus = ImageFit.MODELS["claude-opus-5-5"]
const deepseek = ImageFit.MODELS["deepseek-v4.1-flash"]
const TASK = "t4sk00000001"

const registryLayer = Layer.merge(
  Config.testLayer([new Document({ type: "document", info: new Info({ media: { image: { optimize: true } } }) })]),
  AppNodeBuilder.build(LayerNode.group([Tool.node, Database.node]), [
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  ]),
)
const it = testEffect(registryLayer)

const chat = (id: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const sessionID = Session.ID.make(id)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
    return { db, sessionID }
  })

/** CLIProxyPacer's catalog in the test's hands, with or without review items; PacerModels over it. */
const catalogs = (reviewItems: boolean) =>
  Effect.gen(function* () {
    const at = (on: boolean) => catalogOf(true, { tools: true, goals: true, later: true, reviewItems: on })
    const ref = yield* SubscriptionRef.make<PacerModels.Catalog | undefined>(at(reviewItems))
    return {
      set: (on: boolean) => SubscriptionRef.set(ref, at(on)),
      layer: Layer.succeed(
        PacerModels.Service,
        PacerModels.Service.of({
          get: () => SubscriptionRef.get(ref),
          changes: () => SubscriptionRef.changes(ref),
          refresh: () => Effect.void,
        }),
      ),
    }
  })

/** image.show's definitions, each as SHA-256 of its JSON: as registered, and as a chat on Opus or DeepSeek gets it. */
const offered = Effect.gen(function* () {
  const registry = yield* Tool.Service
  const tool = (yield* registry.list()).find((item) => item.id === "image_show")!
  const shaped = {
    plain: tool,
    opus: ImageTool.variant(opus)!.tool(tool),
    deepseek: ImageTool.variant(deepseek)!.tool(tool),
  }
  return Object.fromEntries(
    Object.entries(shaped).map(([name, info]) => [
      name,
      new Bun.CryptoHasher("sha256").update(JSON.stringify(definition(info))).digest("hex"),
    ]),
  )
})

/** image.show's definitions on 3331bf5d6c, before review items: the tool without them is these, byte for byte. */
const BEFORE = {
  plain: "04a44bb4f936974b8686003fc9da46ef81745cba3d01d797635cce1e2929ac44",
  opus: "da32a3bd836b5c4f7b019668f92309f61d1fbb9e51071f1bc984cf21ceb21d45",
  deepseek: "c3521d80111211785ce377ae92f76242e4749483602200d681a8a87edee768c9",
}

/** The input fields image.show offers, as registered and as a chat on Opus gets it. */
const fields = Effect.gen(function* () {
  const registry = yield* Tool.Service
  const tool = (yield* registry.list()).find((item) => item.id === "image_show")!
  const keys = (info: typeof tool) => Object.keys(definition(info).inputSchema.properties ?? {})
  return { plain: keys(tool), opus: keys(ImageTool.variant(opus)!.tool(tool)), description: tool.description }
})

/** image.show's answer for `input` in the chat, its picture arriving in the bank as a request has it arrive. */
const show = Effect.fnUntraced(function* (
  bank: { readonly db: Database.Interface["db"]; readonly sessionID: Session.ID },
  model: ImageFit.Model,
  input: Record<string, unknown>,
) {
  const registry = yield* Tool.Service
  const tool = (yield* registry.list()).find((item) => item.id === "image_show")!
  const result = yield* tool
    .execute(input, {
      ...toolIdentity,
      sessionID: bank.sessionID,
      id: Tool.CallID.make("call_review"),
      progress: () => Effect.void,
      tool: noToolCalls,
    })
    .pipe(Effect.provideService(ImageBank.Current, { db: bank.db, sessionID: bank.sessionID, model }), Effect.result)
  if (result._tag === "Failure") return { error: result.failure.message }
  // the list's answer is a plain text
  if (typeof result.success.content === "string") return { text: result.success.content }
  const content = result.success.content ?? []
  const arrived = yield* ImageBank.arriveContent(bank.db, bank.sessionID, model, "image_show", content)
  return {
    text: content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n"),
    file: content.find((item) => item.type === "file"),
    arrived: JSON.stringify(arrived),
  }
})

describe("image.show shows this chat's images only", () => {
  it.live("with or without the server's review items, image.show is the same, byte for byte, and asks nothing", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const started = yield* startTools(endpointOf(cpp.origin))
      const bank = yield* chat("ses_review_with")
      const catalog = yield* catalogs(true)
      yield* registerToolPlugin(ImageTool.Plugin).pipe(
        Effect.provideService(PacerTools.Service, started.tools),
        Effect.provide(catalog.layer),
      )
      expect(yield* offered).toEqual(BEFORE)
      expect((yield* fields).plain).toEqual(["id", "zoom"])
      expect((yield* fields).opus).toEqual(["id", "zoom"])
      expect((yield* fields).description).not.toContain("task")
      // A review item is the task tool's now: asked here all the same, the list, and nothing asked of the server.
      expect((yield* show(bank, opus, { task: TASK, item: 1 })).text).toBe("This chat has no images yet.")
      expect(cpp.received.some((request) => request.path.includes("/items/"))).toBe(false)
      yield* catalog.set(false)
      expect(yield* offered).toEqual(BEFORE)
    }).pipe(Effect.scoped),
  )

  it.live("in a host without CLIProxyPacer, image.show is as it was before", () =>
    Effect.gen(function* () {
      const bank = yield* chat("ses_review_none")
      yield* registerToolPlugin(ImageTool.Plugin)
      expect(yield* offered).toEqual(BEFORE)
      expect((yield* show(bank, opus, { task: TASK, item: 1 })).text).toBe("This chat has no images yet.")
    }).pipe(Effect.scoped),
  )
})
