import { beforeEach, describe, expect } from "bun:test"
import { createECDH } from "node:crypto"
import { Context, DateTime, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { PhoneAttention } from "@opencode/core/attention/phone"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Job } from "@opencode/core/job"
import type { Recovery } from "@opencode/core/job/recovery"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerReviews } from "@opencode/core/pacer/reviews"
import { PushList } from "@opencode/core/push/list"
import { PushRelays } from "@opencode/core/push/relays"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Form } from "@opencode/schema/form"
import { Money } from "@opencode/schema/money"
import { Pacer } from "@opencode/schema/pacer"
import { Permission } from "@opencode/schema/permission"
import { Push } from "@opencode/schema/push"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

let active = new Set<Session.ID>()
let background: Recovery[] = []

const parentID = Session.ID.make("ses_phone_parent")
const otherID = Session.ID.make("ses_phone_other")
const childID = Session.ID.make("ses_phone_child")
const grandchildID = Session.ID.make("ses_phone_grandchild")

const makeSession = (id: Session.ID, title: string, parent?: Session.ID) =>
  Session.Info.make({
    id,
    parentID: parent,
    projectID: Project.ID.global,
    title,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/tmp/phone") }),
  })

const sessions = new Map([
  [parentID, makeSession(parentID, "Fix the login bug")],
  [otherID, makeSession(otherID, "Another chat")],
  [childID, makeSession(childID, "Subagent task", parentID)],
  [grandchildID, makeSession(grandchildID, "Nested worker", childID)],
])

const baseReplacements = () => [
  PushRelays.node.replace(PushRelays.fixed(PushRelays.defaults)),
  Session.node.replace(
    Layer.mock(Session.Service, {
      get: (id) => Effect.succeed(sessions.get(id)!),
      active: Effect.sync(() => active),
      messages: () => Effect.succeed([]),
      revert: {
        stage: () => Effect.die(new Error("unused")),
        clear: () => Effect.die(new Error("unused")),
        commit: () => Effect.die(new Error("unused")),
      },
    }),
  ),
  Job.node.replace(
    Layer.mock(Job.Service, {
      get: () => Effect.succeed(undefined),
      runningBackground: Effect.sync(() => background),
    }),
  ),
]

const it = testEffect(
  LayerNode.compile(LayerNode.group([PhoneAttention.node, PacerReviews.node, PushList.node, KV.node, Bus.node]), {
    replacements: baseReplacements(),
  }),
)

const registerPhone = Effect.fn(function* (list: PushList.Interface) {
  const keys = createECDH("prime256v1")
  keys.generateKeys()
  yield* list.register(Push.DeviceID.make("00000000-0000-4000-8000-000000000009"), {
    callbackURL: `${PushRelays.defaults[0]}/v2/notify/phone`,
    expiresAt: Date.now() + 86_400_000,
    publicKey: keys.getPublicKey("base64"),
    platform: "android",
    name: "Phone",
  })
})

const step = (bus: Bus.Interface, sessionID: Session.ID) =>
  Effect.gen(function* () {
    yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: SessionMessage.ID.create(),
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
      started: 0,
    })
  })

const flush = Effect.gen(function* () {
  for (let i = 0; i < 6; i++) yield* Effect.yieldNow
})

beforeEach(() => {
  active = new Set()
  background = []
})

describe("PhoneAttention", () => {
  it.effect("notifies only watched chats by the five desktop rules plus pacer", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const list = yield* PushList.Service
      const phone = yield* PhoneAttention.Service
      yield* registerPhone(list)

      const got: PhoneAttention.Notice[] = []
      yield* phone.onNotice((notice) => Effect.sync(() => void got.push(notice)))

      // Unwatched chat produces nothing.
      yield* step(bus, parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* flush
      expect(got).toEqual([])

      // Watch via two streams: still emits once per event.
      yield* phone.openStream("s1")
      yield* phone.openStream("s2")
      yield* phone.watch({ stream: "s1", sessionIDs: [parentID] })
      yield* phone.watch({ stream: "s2", sessionIDs: [parentID] })

      // 1. Done (top-level idle)
      yield* step(bus, parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* flush
      expect(got.map((n) => [n.kind, n.sessionID, n.message])).toEqual([["done", parentID, "Session done"]])

      // 2. Reply (top-level with a running shell)
      background = [{ kind: "shell", sessionID: parentID, shellID: "sh_1", command: "bun test" }]
      yield* step(bus, parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* flush
      expect(got.at(-1)).toMatchObject({ kind: "reply", sessionID: parentID, message: "Session replied" })
      background = []

      // 3. Subagent done (depth 1 idle; depth 2 ignored)
      yield* step(bus, childID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: childID })
      yield* step(bus, grandchildID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: grandchildID })
      yield* flush
      expect(got.at(-1)).toMatchObject({
        kind: "subagent_done",
        sessionID: childID,
        rootSessionID: parentID,
        message: "Subagent done",
      })
      expect(got).toHaveLength(3)

      // 4. Question (form at any depth)
      yield* bus.publish(Form.Event.Created, {
        form: {
          id: Form.ID.make("frm_1"),
          sessionID: grandchildID,
          title: "Pick one",
          fields: [{ key: "q0", title: "Choice", type: "string" }],
        },
      })
      yield* flush
      expect(got.at(-1)).toMatchObject({
        kind: "question",
        sessionID: grandchildID,
        rootSessionID: parentID,
        formID: "frm_1",
      })

      // 5. Permission: answered within grace is suppressed; unanswered fires after PERMISSION_GRACE.
      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_auto"),
        sessionID: childID,
        action: "bash",
        resources: ["ls"],
      })
      yield* flush
      yield* bus.publish(Permission.Event.Replied, {
        sessionID: childID,
        requestID: Permission.ID.make("per_auto"),
        reply: "once",
      })
      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_wait"),
        sessionID: childID,
        action: "bash",
        resources: ["git push"],
      })
      yield* flush
      expect(got).toHaveLength(4)
      yield* TestClock.adjust(PhoneAttention.PERMISSION_GRACE)
      yield* flush
      expect(got.at(-1)).toMatchObject({
        kind: "permission",
        sessionID: childID,
        rootSessionID: parentID,
        permissionID: "per_wait",
      })

      // 6. Error: skips free-limit and go-limit, notifies real errors.
      yield* bus.publish(SessionEvent.Execution.Started, { sessionID: parentID })
      yield* bus.publish(SessionEvent.Execution.Failed, {
        sessionID: parentID,
        error: { type: "provider.free-limit", message: "free" },
      })
      yield* bus.publish(SessionEvent.Execution.Started, { sessionID: parentID })
      yield* bus.publish(SessionEvent.Execution.Failed, {
        sessionID: parentID,
        error: { type: "provider.rate-limit", message: "too fast" },
      })
      yield* flush
      expect(got.at(-1)).toMatchObject({ kind: "error", sessionID: parentID, message: "too fast" })
      expect(got).toHaveLength(6)

      // 7. CLIProxyPacer attention keeps page, params and cross-server key even when no chat is watched.
      yield* phone.unwatchStream("s1")
      yield* phone.unwatchStream("s2")
      const pacerKey = `pacer/${"0".repeat(16)}`
      yield* bus.publish(Pacer.Event.AttentionRaised, {
        batch: "b1",
        key: pacerKey,
        title: "CLIProxyPacer",
        message: "Claude: no account ready",
        link: "https://cpp.example/management.html#/providers?f=provider%3Aclaude",
        page: "providers",
        params: { f: "provider:claude" },
        items: [{ id: "noready:claude", tone: "bad", what: "Claude: no account ready" }],
      })
      yield* flush
      expect(got.at(-1)).toMatchObject({
        kind: "pacer",
        key: pacerKey,
        page: "providers",
        params: { f: "provider:claude" },
      })

      // 8. Waiting review round notifies once with its cross-server key and ref.
      const reviews = yield* PacerReviews.Service
      const endpoint = PacerEndpoint.resolve({ baseURL: "https://cpp.example/v1", apiKey: "key-one" }, undefined)!
      yield* reviews.read(endpoint, [])
      yield* reviews.read(endpoint, [
        {
          project: { id: "proj_1", name: "QuettaForge" },
          task: { id: "revtask12345", title: "Review test" },
          round: 1,
          items: 2,
          waiting: 2,
          first_item: 2,
          since: 1_798_200_000_000,
        },
      ])
      yield* flush
      expect(got.at(-1)).toMatchObject({
        kind: "review",
        key: "review/revtask12345/round-1",
        ref: "review:QuettaForge/revtask12345/round-1/item-2",
      })

      // Unwatched after both streams closed: no longer notifies, nor by a write resent for a stream that is gone.
      yield* phone.watch({ stream: "s1", sessionIDs: [parentID] })
      yield* step(bus, parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* flush
      expect(got).toHaveLength(8)
    }),
  )

  it.effect("a task that waits for review tells once however much of it waits, and anew once it was answered", () =>
    Effect.gen(function* () {
      const phone = yield* PhoneAttention.Service
      const reviews = yield* PacerReviews.Service
      yield* registerPhone(yield* PushList.Service)
      const told: string[] = []
      yield* phone.onNotice((notice) => Effect.sync(() => void told.push(`${notice.key} ${notice.ref}`)))
      yield* phone.onClear((stale) => Effect.sync(() => void told.push(`clear ${"ids" in stale ? stale.ids : ""}`)))
      const endpoint = PacerEndpoint.resolve({ baseURL: "https://cpp.example/v1", apiKey: "key-one" }, undefined)!
      const waits = (waiting: number) => [
        { project: { id: "proj_1", name: "QuettaForge" }, task: { id: "revtask12345", title: "Review test" }, waiting },
      ]
      yield* reviews.read(endpoint, [])
      yield* reviews.read(endpoint, waits(1))
      yield* reviews.read(endpoint, waits(5))
      yield* reviews.read(endpoint, [])
      yield* reviews.read(endpoint, waits(2))
      yield* flush
      const notice = "review/revtask12345 review:QuettaForge/revtask12345"
      expect(told).toEqual([notice, "clear review/revtask12345", notice])
    }),
  )

  it.effect("a client watch replaces that client's whole list and persists across restarts", () =>
    Effect.gen(function* () {
      const base = yield* Layer.build(
        AppNodeBuilder.build(
          LayerNode.group([Database.node, KV.node, Bus.node, PacerReviews.node, PushList.node]),
          baseReplacements(),
        ),
      )
      const bus = Context.get(base, Bus.Service)
      const list = Context.get(base, PushList.Service)
      yield* registerPhone(list)

      const startPhone = () =>
        Layer.build(
          AppNodeBuilder.build(LayerNode.group([PhoneAttention.node]), [
            ...baseReplacements(),
            Database.node.replace(Layer.succeed(Database.Service, Context.get(base, Database.Service))),
            KV.node.replace(Layer.succeed(KV.Service, Context.get(base, KV.Service))),
            Bus.node.replace(Layer.succeed(Bus.Service, bus)),
            PacerReviews.node.replace(Layer.succeed(PacerReviews.Service, Context.get(base, PacerReviews.Service))),
            PushList.node.replace(Layer.succeed(PushList.Service, list)),
          ]),
        ).pipe(Effect.map((ctx) => Context.get(ctx, PhoneAttention.Service)))

      const before = yield* startPhone()
      yield* before.watch({ client: "phone-1", sessionIDs: [parentID, otherID] })
      // Replacing the whole list drops parentID and keeps otherID.
      yield* before.watch({ client: "phone-1", sessionIDs: [otherID] })

      const after = yield* startPhone()
      const got: PhoneAttention.Notice[] = []
      yield* after.onNotice((notice) => Effect.sync(() => void got.push(notice)))

      yield* step(bus, parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* step(bus, otherID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: otherID })
      yield* flush

      expect(got.map((n) => n.sessionID)).toEqual([otherID])
    }),
  )
})
