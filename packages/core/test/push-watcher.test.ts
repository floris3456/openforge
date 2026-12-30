import { beforeEach, describe, expect } from "bun:test"
import { createECDH, createDecipheriv, hkdfSync } from "node:crypto"
import { Context, DateTime, Deferred, Duration, Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { PhoneAttention } from "@opencode/core/attention/phone"
import { Bus } from "@opencode/core/bus"
import type { Instance } from "@opencode/core/instance"
import { Job } from "@opencode/core/job"
import type { Recovery } from "@opencode/core/job/recovery"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerReviews } from "@opencode/core/pacer/reviews"
import { PushCrypto } from "@opencode/core/push/crypto"
import { PushList } from "@opencode/core/push/list"
import { PushRelays } from "@opencode/core/push/relays"
import { PushSender } from "@opencode/core/push/sender"
import { PushWatcher } from "@opencode/core/push/watcher"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Form } from "@opencode/schema/form"
import { Money } from "@opencode/schema/money"
import { Pacer } from "@opencode/schema/pacer"
import { Permission } from "@opencode/schema/permission"
import type { PersonReply } from "@opencode/schema/person-reply"
import { Push } from "@opencode/schema/push"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import { testEffect } from "./lib/effect"
import { waitUntil } from "./lib/eventually"

let boxes: string[] = []
/** The directories of Locations that have shut down. */
let closed: string[] = []
let silent: unknown[] = []
let active = new Set<Session.ID>()
let background: Recovery[] = []

const relay = async (input: Request | string | URL, init?: RequestInit) => {
  const text = input instanceof Request ? await input.text() : String(init?.body)
  const body = JSON.parse(text)
  boxes.push(body.box)
  silent.push(body.silent)
  return new Response('{"status":"accepted"}', { status: 202 })
}

const parentID = Session.ID.make("ses_push_parent")
const unwatchedID = Session.ID.make("ses_push_unwatched")
const childID = Session.ID.make("ses_push_child")
const grandchildID = Session.ID.make("ses_push_grandchild")
const messageID = SessionMessage.ID.create()

const idleID = Session.ID.make("ses_push_idle")
const running = Location.Ref.make({ directory: AbsolutePath.make("/tmp/push") })
const idle = Location.Ref.make({ directory: AbsolutePath.make("/tmp/push-idle") })

const session = (id: Session.ID, title: string, parent?: Session.ID, location = running) =>
  Session.Info.make({
    id,
    parentID: parent,
    projectID: Project.ID.global,
    title,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location,
  })

const sessions = new Map([
  [parentID, session(parentID, "Fix the login bug")],
  [unwatchedID, session(unwatchedID, "Background chat")],
  [childID, session(childID, "Look for the cause", parentID, idle)],
  [grandchildID, session(grandchildID, "Read the logs", childID)],
  [idleID, session(idleID, "Tidy the docs", undefined, idle)],
])

const nodes = LayerNode.group([
  PushWatcher.node,
  PhoneAttention.node,
  PacerReviews.node,
  PushSender.node,
  PushList.node,
  KV.node,
  Bus.node,
  LocationServiceMap.node,
])
const it = testEffect(
  LayerNode.compile(nodes, {
    replacements: [
      LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(relay)),
      PushRelays.node.replace(PushRelays.fixed(PushRelays.defaults)),
      Session.node.replace(
        Layer.mock(Session.Service, {
          get: (id) => Effect.succeed(sessions.get(id)!),
          active: Effect.sync(() => active),
          messages: () =>
            Effect.succeed([
              SessionMessage.Assistant.make({
                id: messageID,
                type: "assistant",
                agent: Agent.ID.make("build"),
                model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
                content: [
                  { type: "reasoning", text: "Check the session code", time: { created: DateTime.makeUnsafe(0) } },
                  { type: "text", text: "Fixed the login bug." },
                ],
                time: { created: DateTime.makeUnsafe(0) },
              }),
            ]),
          revert: {
            stage: () => Effect.die(new Error("unused")),
            clear: () => Effect.die(new Error("unused")),
            commit: () => Effect.die(new Error("unused")),
          },
        }),
      ),
      // Each Location has only its plugin hooks, kept until invalidated like in production.
      LocationServiceMap.node.replace(
        Layer.effect(
          LocationServiceMap.Service,
          makeLocationServiceMap(
            (ref) =>
              Layer.merge(
                LayerNode.compile(PluginHooks.node),
                Layer.effectDiscard(Effect.addFinalizer(() => Effect.sync(() => closed.push(ref.directory)))),
              ) as unknown as Layer.Layer<Instance.Services, Instance.Error>,
            { idleTimeToLive: Duration.infinity },
          ),
        ),
      ),
      Job.node.replace(
        Layer.mock(Job.Service, {
          get: () => Effect.succeed(undefined),
          runningBackground: Effect.sync(() => background),
        }),
      ),
    ],
  }),
)

const id = "00000000-0000-4000-8000-000000000001"

const phone = Effect.fn(function* () {
  const list = yield* PushList.Service
  const watch = yield* PhoneAttention.Service
  const keys = createECDH("prime256v1")
  keys.generateKeys()
  const registered = yield* list.register(Push.DeviceID.make(id), {
    callbackURL: `${PushRelays.defaults[0]}/v2/notify/ok`,
    expiresAt: Date.now() + 86_400_000,
    publicKey: keys.getPublicKey("base64"),
    platform: "android",
    name: "Pixel",
  })
  yield* watch.openStream("tui-1")
  yield* watch.watch({ stream: "tui-1", sessionIDs: [parentID] })
  const shared = keys.computeSecret(Buffer.from(registered.publicKey, "base64"))
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(id, "utf8"), PushCrypto.context, 32))
})

const open = (key: Buffer, box: string) => {
  const bytes = Buffer.from(box, "base64")
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(`${PushCrypto.context}:${id}`, "utf8"))
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  return JSON.parse(
    Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString(),
  )
}

const step = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: SessionMessage.ID.create(),
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
      started: 0,
    })
  })

beforeEach(() => {
  boxes = []
  closed = []
  silent = []
  active = new Set()
  background = []
})

describe("PushWatcher", () => {
  it.live("the push of what made a sound at the PC says that it is quiet", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      const watch = yield* PhoneAttention.Service
      yield* watch.front({ stream: "tui-1", at: "pc", front: true })
      yield* step(parentID)
      const event = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* watch.sounded(`${parentID}/${event.id}`)
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      yield* watch.front({ stream: "tui-1", at: "pc", front: false })
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      expect(boxes.map((box) => open(key, box).quiet)).toEqual([true, undefined])
    }),
  )

  it.live("pushes watched chats by the five rules with kind and key, and ignores unwatched chats", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()

      // Unwatched chat, depth-2 subagent, no-step turn, and interrupted turn push nothing.
      yield* step(unwatchedID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: unwatchedID })
      yield* step(grandchildID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: grandchildID })
      yield* bus.publish(SessionEvent.Execution.Started, { sessionID: parentID })
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID: parentID, reason: "user" })
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })

      // Watched top-level done, depth-1 subagent done, and top-level failure.
      yield* step(parentID)
      const succeeded = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      yield* step(childID)
      const subagent = yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: childID })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      yield* bus.publish(SessionEvent.Execution.Started, { sessionID: parentID })
      const failed = yield* bus.publish(SessionEvent.Execution.Failed, {
        sessionID: parentID,
        error: { type: "provider.rate-limit", message: "x", status: 429, retryAfterMs: 30_000 },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 3))

      expect(boxes.map((box) => open(key, box))).toEqual([
        {
          v: 1,
          type: "turn",
          id: parentID,
          time: succeeded.created,
          sessionID: parentID,
          directory: "/tmp/push",
          kind: "done",
          key: `${parentID}/${succeeded.id}`,
          title: "Fix the login bug",
          body: "Session done",
          data: {
            outcome: "succeeded",
            messageID,
            idleMessageID: SessionMessage.ID.fromEvent(succeeded.id),
            text: "Fixed the login bug.",
          },
        },
        {
          v: 1,
          type: "turn",
          id: childID,
          time: subagent.created,
          sessionID: parentID,
          directory: "/tmp/push",
          kind: "subagent_done",
          key: `${childID}/${subagent.id}`,
          title: "Look for the cause",
          body: "Subagent done",
          data: {
            outcome: "succeeded",
            replySessionID: childID,
            chatTitle: "Fix the login bug",
            messageID,
            idleMessageID: SessionMessage.ID.fromEvent(subagent.id),
            text: "Fixed the login bug.",
          },
        },
        {
          v: 1,
          type: "turn",
          id: parentID,
          time: failed.created,
          sessionID: parentID,
          directory: "/tmp/push",
          kind: "error",
          key: `${parentID}/${failed.id}`,
          title: "Fix the login bug",
          body: "x",
          data: {
            outcome: "failed",
            idleMessageID: SessionMessage.ID.fromEvent(failed.id),
            error: { type: "provider.rate-limit", message: "x", status: 429, retryAfterMs: 30_000 },
          },
        },
      ])
    }),
  )

  it.live("a reply for the person goes out under its own message, and all of a chat's clear together", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      active = new Set([parentID, childID])
      const say = Effect.fnUntraced(function* (kind: PersonReply.Kind, line: string) {
        const reply = { kind, messageID: SessionMessage.ID.create(), line }
        yield* step(parentID)
        return { reply, end: yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID, reply }) }
      })
      const first = yield* say("question", "Two ways, I'd take the first")
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      const second = yield* say("look", "")
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      // Nothing new after a done.
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID, told: true })

      const sent = boxes.map((box) => open(key, box))
      expect(sent[0]).toEqual({
        v: 1,
        type: "turn",
        id: first.reply.messageID,
        time: first.end.created,
        sessionID: parentID,
        directory: "/tmp/push",
        kind: "question",
        key: `${parentID}/${first.reply.messageID}`,
        title: "Fix the login bug",
        body: "Two ways, I'd take the first",
        attention: true,
        data: {
          label: "question",
          outcome: "succeeded",
          messageID: first.reply.messageID,
          idleMessageID: SessionMessage.ID.fromEvent(first.end.id),
          text: "Fixed the login bug.",
          background: { subagent: 1 },
        },
      })
      expect(sent[1]).toMatchObject({ id: second.reply.messageID, kind: "look", body: "Look" })
      expect(sent[1].attention).toBeFalsy()

      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: parentID,
        inboxID: SessionMessage.ID.create(),
        item: { type: "user", payload: { text: "Next" }, delivery: "steer" },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 4))
      const cleared = boxes.slice(2).map((box) => open(key, box))
      expect(cleared.map((item) => item.type)).toEqual(["clear", "clear"])
      expect(cleared.flatMap((item) => item.ids).toSorted()).toEqual(
        [first.reply.messageID, second.reply.messageID].toSorted(),
      )
    }),
  )

  it.live("distinguishes reply from done while a subagent or shell still runs", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()

      active = new Set([parentID, childID])
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      active = new Set()
      background = [{ kind: "shell", sessionID: parentID, shellID: "sh_1", command: "bun dev" }]
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      expect(boxes.map((box) => open(key, box))).toMatchObject([
        { kind: "reply", body: "Session replied", data: { outcome: "succeeded", background: { subagent: 1 } } },
        { kind: "reply", body: "Session replied", data: { outcome: "succeeded", background: { shell: 1 } } },
      ])
    }),
  )

  it.live("pushes questions, permissions after grace, and CLIProxyPacer attention with page and params", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      const form = (formID: string, sessionID: string, kind: string): Form.Info => ({
        id: Form.ID.make(formID),
        sessionID,
        title: "Questions",
        metadata: { kind, tool: { messageID: "msg_1", id: "call_1" } },
        fields: [
          {
            key: "q0",
            title: "Database",
            description: "Which database?",
            type: "string",
            options: [
              { value: "Postgres", label: "Postgres", description: "The production database" },
              { value: "sqlite", label: "SQLite" },
            ],
            custom: true,
          },
          { key: "q1", title: "Seed", type: "boolean" },
        ],
      })

      yield* bus.publish(Form.Event.Created, { form: form("frm_global", "global", "question") })
      const created = yield* bus.publish(Form.Event.Created, { form: form("frm_1", grandchildID, "question") })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      const raised = yield* bus.publish(Pacer.Event.AttentionRaised, {
        batch: "b42",
        title: "CLIProxyPacer",
        message: "Claude: no account ready",
        link: "https://cpp.example/management.html#/providers?f=provider%3Aclaude",
        page: "providers",
        params: { f: "provider:claude" },
        items: [{ id: "noready:claude", tone: "bad", what: "Claude: no account ready" }],
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      const asked = yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_1"),
        sessionID: childID,
        action: "bash",
        resources: ["git push"],
        save: ["git push *"],
        source: { type: "tool", messageID: "msg_2", id: "call_2" },
        message: "Pushes to main",
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 3))

      expect(boxes.map((box) => open(key, box))).toEqual([
        {
          v: 1,
          type: "form",
          id: "frm_1",
          time: created.created,
          sessionID: parentID,
          directory: "/tmp/push",
          attention: true,
          kind: "question",
          key: `${grandchildID}/frm_1`,
          title: "Fix the login bug",
          body: "Which database?",
          data: {
            formID: "frm_1",
            replySessionID: grandchildID,
            kind: "question",
            fieldCount: 2,
            source: { type: "tool", messageID: "msg_1", id: "call_1" },
            fields: [
              {
                key: "q0",
                type: "string",
                title: "Database",
                description: "Which database?",
                custom: true,
                options: [
                  { label: "Postgres", description: "The production database" },
                  { label: "SQLite", value: "sqlite" },
                ],
              },
            ],
          },
        },
        {
          v: 1,
          type: "pacer",
          id: "pacer/b42",
          time: raised.created,
          sessionID: "",
          directory: "",
          attention: true,
          kind: "pacer",
          key: "pacer/b42",
          title: "CLIProxyPacer",
          body: "Claude: no account ready",
          data: {
            page: "providers",
            params: { f: "provider:claude" },
          },
        },
        {
          v: 1,
          type: "permission",
          id: "per_1",
          time: asked.created,
          sessionID: parentID,
          directory: "/tmp/push",
          attention: true,
          kind: "permission",
          key: `${childID}/per_1`,
          title: "Fix the login bug",
          body: "Needs permission: bash",
          data: {
            requestID: "per_1",
            replySessionID: childID,
            action: "bash",
            resources: ["git push"],
            save: ["git push *"],
            decisions: ["once", "always", "reject"],
            message: "Pushes to main",
            source: { type: "tool", messageID: "msg_2", id: "call_2" },
          },
        },
      ])
    }),
  )

  it.live("clears notifications once answered, cancelled, prompted, viewed, archived or deleted", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      const cleared = () => boxes.filter((_, index) => silent[index] === true).map((box) => open(key, box))
      const prompt = (type: "user" | "synthetic") =>
        bus.publish(SessionEvent.InboxEnqueued, {
          sessionID: parentID,
          inboxID: SessionMessage.ID.create(),
          item: { type, payload: { text: "Next" }, delivery: "steer" },
        })

      yield* bus.publish(Form.Event.Created, {
        form: {
          id: Form.ID.make("frm_1"),
          sessionID: childID,
          title: "Questions",
          metadata: { kind: "question" },
          fields: [{ key: "q0", title: "Database", type: "string", custom: true }],
        },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      const cancelled = yield* bus.publish(Form.Event.Cancelled, { id: Form.ID.make("frm_1"), sessionID: childID })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 3))
      yield* prompt("synthetic")
      const prompted = yield* prompt("user")
      yield* waitUntil(Effect.sync(() => boxes.length === 4))

      // A view right after the turn ends does not clear; a later view does.
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 5))
      yield* bus.publish(SessionEvent.Viewed, { sessionID: parentID, idle: Date.now() })
      yield* bus.publish(SessionEvent.Viewed, { sessionID: parentID, idle: Date.now() - 60_000 })
      yield* waitUntil(Effect.sync(() => boxes.length === 6))

      // Archiving clears everything sent for the session.
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 7))
      yield* bus.publish(SessionEvent.Archived, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 8))

      expect(silent).toEqual([undefined, true, undefined, true, undefined, true, undefined, true])
      expect(cleared().slice(0, 2)).toEqual([
        { v: 1, type: "clear", ids: ["frm_1"], time: cancelled.created },
        { v: 1, type: "clear", ids: [parentID], time: prompted.created },
      ])
    }),
  )

  it.live("clears a permission once it is answered, and asks for none that is answered at once", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      const ask = (id: string) =>
        bus.publish(Permission.Event.Asked, {
          id: Permission.ID.make(id),
          sessionID: childID,
          action: "bash",
          resources: ["git push"],
        })

      yield* ask("per_1")
      yield* bus.publish(Permission.Event.Replied, {
        sessionID: childID,
        requestID: Permission.ID.make("per_1"),
        reply: "once",
      })
      yield* ask("per_2")
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      const replied = yield* bus.publish(Permission.Event.Replied, {
        sessionID: childID,
        requestID: Permission.ID.make("per_2"),
        reply: "once",
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      expect(boxes.map((box) => open(key, box))).toMatchObject([
        // Nothing to save, so "always" isn't offered.
        { type: "permission", id: "per_2", data: { decisions: ["once", "reject"] } },
        { type: "clear", ids: ["per_2"], time: replied.created },
      ])
    }),
  )

  it.live("deleting a chat clears all that was sent for it, its subagents' requests too", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_1"),
        sessionID: childID,
        action: "bash",
        resources: ["git push"],
      })
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      yield* bus.publish(SessionEvent.Deleted, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 4))
      expect(
        boxes
          .slice(2)
          .map((box) => open(key, box).ids[0])
          .sort(),
      ).toEqual([parentID, "per_1"].sort())
    }),
  )

  it.live("a request the stopping service keeps stays on the phone, and so does one its turn's end leaves open", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_1"),
        sessionID: parentID,
        action: "bash",
        resources: ["git push"],
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID: parentID, reason: "shutdown" })
      // The turn after it: whatever the stop had cleared would have come before this.
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length >= 2))
      expect(boxes.map((box) => open(key, box).type)).toEqual(["permission", "turn"])
    }),
  )

  it.live("a prompt right after a finished turn clears its notification, as does a question's end right after it", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const key = yield* phone()
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID: parentID,
        inboxID: SessionMessage.ID.create(),
        item: { type: "user", payload: { text: "Next" }, delivery: "steer" },
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      yield* bus.publish(Form.Event.Created, {
        form: {
          id: Form.ID.make("frm_1"),
          sessionID: childID,
          title: "Questions",
          fields: [{ key: "q0", title: "Database", type: "string", custom: true }],
        },
      })
      yield* bus.publish(Form.Event.Cancelled, { id: Form.ID.make("frm_1"), sessionID: childID })
      yield* waitUntil(Effect.sync(() => boxes.length === 4))
      expect(boxes.map((box) => open(key, box).type)).toEqual(["turn", "clear", "form", "clear"])
    }),
  )

  it.live("pushes a waiting review once per round and clears it when settled", () =>
    Effect.gen(function* () {
      const reviews = yield* PacerReviews.Service
      const key = yield* phone()
      const endpoint = PacerEndpoint.resolve({ baseURL: "https://cpp.example/v1", apiKey: "key-one" }, undefined)!

      yield* reviews.read(endpoint, [])
      yield* reviews.read(endpoint, [
        {
          project: { id: "proj_1", name: "QuettaForge" },
          task: { id: "revtask12345", title: "Fix login redirect" },
          round: 2,
          items: 3,
          waiting: 3,
          kinds: { picture: 2, video: 1, text: 1 },
          first_item: 1,
          since: 1_798_200_035_000,
        },
      ])
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      // Settling the review sends a silent clear for its cross-server key.
      yield* reviews.read(endpoint, [])
      yield* waitUntil(Effect.sync(() => boxes.length === 2))

      expect(open(key, boxes[0]!)).toEqual({
        v: 1,
        type: "review",
        id: "review/revtask12345/round-2",
        time: 1_798_200_035_000,
        sessionID: "",
        directory: "",
        attention: true,
        kind: "review",
        key: "review/revtask12345/round-2",
        title: "Review waiting",
        body: "Fix login redirect · 3 items",
        data: {
          ref: "review:QuettaForge/revtask12345/round-2/item-1",
          task: "revtask12345",
          taskTitle: "Fix login redirect",
          kinds: { picture: 2, video: 1, text: 1 },
          round: 2,
          item: 1,
        },
      })
      expect(silent[1]).toBe(true)
      expect(open(key, boxes[1]!)).toMatchObject({
        v: 1,
        type: "clear",
        ids: ["review/revtask12345/round-2"],
      })
    }),
  )

  it.live("lets a running Location's push hooks edit or drop a notification, each on its own fiber", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const list = yield* PushList.Service
      const locations = yield* LocationServiceMap.Service
      const key = yield* phone()
      const ask = (id: string) =>
        bus.publish(Permission.Event.Asked, {
          id: Permission.ID.make(id),
          sessionID: childID,
          action: "bash",
          resources: ["git push"],
        })
      // Boot the Location without holding it.
      const hooks = Context.get(yield* Effect.scoped(locations.contextEffect(running)), PluginHooks.Service)

      yield* ask("per_0")
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      const release = yield* Deferred.make<void>()
      const seen: string[] = []
      yield* hooks.register("push", "send", (event) =>
        Effect.gen(function* () {
          seen.push(event.id)
          if (event.id === "per_slow") yield* Deferred.await(release)
          if (event.id === "per_skip") event.skip = true
          if (event.id === "per_throw") throw new Error("boom")
          event.title = `${event.type}: ${event.title}`
          event.body = "Edited"
          if (event.type === "turn") event.attention = true
          if (event.id === "per_1") {
            event.data = { ...event.data, action: "deploy" }
            // An in-place edit, as a JavaScript plugin could make, changes only the notification.
            ;(event.data.resources as string[])[0] = "redacted"
            // Read-only, so ignored.
            Object.assign(event, { id: "per_forged", sessionID: "ses_forged", time: 0 })
          }
        }),
      )
      yield* ask("per_slow")
      yield* ask("per_skip")
      yield* ask("per_throw")
      const asked = yield* ask("per_1")
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      // A promoted turn reaches a phone that only wants what needs the person.
      yield* list.setSessionBell(parentID, { level: "attention" })
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 3))
      // The slow hook keeps its Location until it returns.
      yield* locations.invalidate(running)
      expect(closed).toEqual([])
      yield* Deferred.succeed(release, undefined)
      yield* waitUntil(Effect.sync(() => boxes.length === 4 && closed.length === 1))

      expect(seen.toSorted()).toEqual(["per_1", "per_skip", "per_slow", "per_throw", parentID])
      expect(asked.data.resources).toEqual(["git push"])
      expect(boxes.map((box) => open(key, box))).toMatchObject([
        { id: "per_0", title: "Fix the login bug", body: "Needs permission: bash" },
        {
          id: "per_1",
          sessionID: parentID,
          time: asked.created,
          title: "permission: Fix the login bug",
          body: "Edited",
          data: { requestID: "per_1", action: "deploy", resources: ["redacted"] },
        },
        { type: "turn", id: parentID, attention: true },
        { id: "per_slow", title: "permission: Fix the login bug", body: "Edited" },
      ])
    }),
  )

  it.live("does not send a notification that is cleared while its hook runs", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      const key = yield* phone()
      const ask = (id: string) =>
        bus.publish(Permission.Event.Asked, {
          id: Permission.ID.make(id),
          sessionID: childID,
          action: "bash",
          resources: ["git push"],
        })
      const hooks = Context.get(yield* Effect.scoped(locations.contextEffect(running)), PluginHooks.Service)
      const gates = new Map<string, Deferred.Deferred<void>>([
        ["per_slow", yield* Deferred.make<void>()],
        [parentID, yield* Deferred.make<void>()],
      ])
      const started: string[] = []
      const returned: string[] = []
      yield* hooks.register("push", "send", (event) =>
        Effect.gen(function* () {
          started.push(event.id)
          const gate = gates.get(event.id)
          if (gate) yield* Deferred.await(gate)
          returned.push(event.id)
        }),
      )

      const reply = (id: string) =>
        bus.publish(Permission.Event.Replied, { sessionID: childID, requestID: Permission.ID.make(id), reply: "once" })

      // A request answered while its hook runs, cleared by id. The clear of per_1, answered next, shows the answer landed.
      yield* ask("per_1")
      yield* waitUntil(Effect.sync(() => boxes.length === 1))
      yield* ask("per_slow")
      yield* waitUntil(Effect.sync(() => started.includes("per_slow")))
      yield* reply("per_slow")
      yield* reply("per_1")
      yield* waitUntil(Effect.sync(() => boxes.length === 2))
      yield* Deferred.succeed(gates.get("per_slow")!, undefined)
      yield* waitUntil(Effect.sync(() => returned.includes("per_slow")))
      yield* ask("per_2")
      yield* waitUntil(Effect.sync(() => boxes.length === 3))

      // A finished turn whose session is archived while its hook runs, cleared by session. The archive also clears per_2
      // and unwatches parentID, so re-watch before per_3.
      const watch = yield* PhoneAttention.Service
      yield* step(parentID)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => started.includes(parentID)))
      yield* bus.publish(SessionEvent.Archived, { sessionID: parentID })
      yield* waitUntil(Effect.sync(() => boxes.length === 4))
      yield* Deferred.succeed(gates.get(parentID)!, undefined)
      yield* waitUntil(Effect.sync(() => returned.includes(parentID)))
      yield* watch.watch({ stream: "tui-1", sessionIDs: [parentID] })
      yield* ask("per_3")
      yield* waitUntil(Effect.sync(() => boxes.length === 5))

      expect(boxes.map((box) => open(key, box)).map((item) => [item.type, item.id ?? item.ids[0]])).toEqual([
        ["permission", "per_1"],
        ["clear", "per_1"],
        ["permission", "per_2"],
        ["clear", "per_2"],
        ["permission", "per_3"],
      ])
    }),
  )

  it.live("sends a notification unchanged when its session's Location is not running", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      const watch = yield* PhoneAttention.Service
      const key = yield* phone()
      yield* watch.watch({ stream: "tui-1", sessionIDs: [parentID, idleID] })

      yield* bus.publish(Permission.Event.Asked, {
        id: Permission.ID.make("per_1"),
        sessionID: idleID,
        action: "bash",
        resources: ["git push"],
      })
      yield* waitUntil(Effect.sync(() => boxes.length === 1))

      expect(open(key, boxes[0]!)).toMatchObject({ title: "Tidy the docs", body: "Needs permission: bash" })
      expect(yield* locations.has(idle)).toBe(false)
    }),
  )
})
