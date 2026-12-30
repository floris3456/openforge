export * as PushWatcher from "./watcher.js"

import { Context, Effect, Exit, Layer, Option, Schema, Scope } from "effect"
import type { PushSend } from "@opencode/plugin/effect/push"
import { Product } from "@opencode/schema/product"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ReplyHeader } from "@opencode/util/reply-header"
import { PhoneAttention } from "../attention/phone.js"
import type { Location } from "../location.js"
import { LocationServiceMap } from "../location-service-map.js"
import { PluginHooks } from "../plugin/hooks.js"
import { Session } from "../session.js"
import { PushSender } from "./sender.js"

// The tool call a form was asked from, as the asking tool records it.
const Tool = Schema.Struct({ messageID: Schema.String, id: Schema.String })

type HookableNotification = PushSender.Notification & { readonly type: PushSend["type"] }

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const sender = yield* PushSender.Service
    const phone = yield* PhoneAttention.Service
    const locations = yield* LocationServiceMap.Service
    const scope = yield* Scope.Scope
    // Notifications whose push hooks are still running. Nothing has been sent for them yet, so the sender can't clear
    // them; a clear marks them instead, and a marked one isn't sent when its hook returns.
    const hooking = new Set<{ readonly notification: HookableNotification; cleared: boolean }>()

    // Lets the push hooks of the session's Location edit or drop the notification, when that Location is running, then
    // sends it. A hook runs on its own fiber, so a slow one doesn't hold up other notifications, and keeps the Location
    // borrowed until it returns, like any other hook. A clear that comes while the hook runs stops the send. Without a
    // hook the send stays inline, so a clear that follows still finds what was sent.
    const sendThroughHooks = Effect.fnUntraced(function* (location: Location.Ref, notification: HookableNotification) {
      const borrow = yield* Scope.make()
      const services = yield* locations.contextEffectOption(location).pipe(
        Scope.provide(borrow),
        // A Location rebuilding after a reload fails here if the new boot fails; send as if it weren't running.
        Effect.catchCause(() => Effect.succeedNone),
      )
      const hooks = Option.map(services, (services) => Context.get(services, PluginHooks.Service))
      if (Option.isNone(hooks) || !(yield* hooks.value.has("push", "send"))) {
        yield* Scope.close(borrow, Exit.void)
        return yield* sender.send(notification)
      }
      const entry = { notification, cleared: false }
      hooking.add(entry)
      yield* hooks.value.trigger("push", "send", { ...notification, skip: false }).pipe(
        Scope.use(borrow),
        // Only these fields are the hook's to change; whatever it writes to the others is ignored.
        Effect.flatMap((event) =>
          event.skip || entry.cleared
            ? Effect.void
            : sender.send({
                ...notification,
                title: event.title,
                body: event.body,
                attention: event.attention,
                data: event.data,
              }),
        ),
        Effect.ignoreCause({ log: "Warn", message: "Failed to notify phones" }),
        Effect.ensuring(Effect.sync(() => hooking.delete(entry))),
        Effect.forkIn(scope),
      )
    })

    const deliver = Effect.fn("PushWatcher.deliver")(function* (notice: PhoneAttention.Notice) {
      const detail = notice.detail
      switch (detail.type) {
        case "turn": {
          const background = detail.running.reduce<Record<string, number>>(
            (counts, job) => ({ ...counts, [job.kind]: (counts[job.kind] ?? 0) + 1 }),
            {},
          )
          const label = detail.reply?.kind
          const [last] = detail.ran
            ? yield* sessions.messages({ sessionID: detail.session.id, type: "assistant", order: "desc", limit: 1 })
            : []
          const words = (last?.type === "assistant" ? last.content : [])
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n")
            .trim()
          const text = Array.from(detail.reply ? ReplyHeader.person(words).text.trim() || detail.reply.line : words)
            .slice(0, PushSender.TEXT_CHARS)
            .join("")
          yield* sendThroughHooks(detail.root.location, {
            // A reply for the person is one of its own: a later one doesn't replace a question that still waits.
            id: detail.reply?.messageID ?? detail.session.id,
            type: "turn",
            sessionID: detail.root.id,
            directory: detail.root.location.directory,
            time: notice.time,
            kind: notice.kind,
            key: notice.key,
            quiet: notice.quiet,
            title: notice.title,
            body: notice.message,
            data: {
              outcome: detail.outcome,
              ...(detail.session.id !== detail.root.id && {
                replySessionID: detail.session.id,
                chatTitle: detail.root.title || Product.name,
              }),
              ...(last && { messageID: last.id }),
              ...(detail.reply && { label, messageID: detail.reply.messageID }),
              idleMessageID: detail.idleMessageID,
              ...(text && { text }),
              ...(detail.error && {
                error: {
                  type: detail.error.type,
                  message: detail.error.message || undefined,
                  status: detail.error.status,
                  retryAfterMs: detail.error.retryAfterMs,
                },
              }),
              ...(detail.running.length > 0 && { background }),
            },
            attention: label === "question" || label === "blocked",
          })
          return
        }
        case "form": {
          const form = detail.form
          const field = form.fields[0]
          const choices = field && (field.type === "string" || field.type === "multiselect") ? field : undefined
          const options = choices?.options ?? []
          const tool = Schema.decodeUnknownOption(Tool)(form.metadata?.tool)
          const formKind = typeof form.metadata?.kind === "string" ? form.metadata.kind : undefined
          yield* sendThroughHooks(detail.root.location, {
            id: form.id,
            type: "form",
            sessionID: detail.root.id,
            directory: detail.root.location.directory,
            time: notice.time,
            kind: notice.kind,
            key: notice.key,
            quiet: notice.quiet,
            title: detail.root.title || Product.name,
            body: field?.description || field?.title || form.title || notice.message,
            data: {
              formID: form.id,
              replySessionID: form.sessionID,
              ...(formKind && { kind: formKind }),
              fieldCount: form.fields.length,
              ...(choices && form.fields.length === 1 && { inlineReply: true }),
              ...(Option.isSome(tool) && { source: { type: "tool", ...tool.value } }),
              ...(field && {
                fields: [
                  {
                    key: field.key,
                    type: field.type,
                    ...(field.title && { title: field.title }),
                    ...(field.description && { description: field.description }),
                    ...(choices?.custom && { custom: true }),
                    ...(options.length > 0 && {
                      options: options.map((option) => ({
                        label: option.label,
                        ...(option.value !== option.label && { value: option.value }),
                        ...(option.description && { description: option.description }),
                      })),
                    }),
                  },
                ],
              }),
            },
            attention: true,
          })
          return
        }
        case "permission": {
          const request = detail.request
          yield* sendThroughHooks(detail.root.location, {
            id: request.id,
            type: "permission",
            sessionID: detail.root.id,
            directory: detail.root.location.directory,
            time: notice.time,
            kind: notice.kind,
            key: notice.key,
            quiet: notice.quiet,
            title: detail.root.title || Product.name,
            body: `Needs permission: ${request.action}`,
            data: {
              requestID: request.id,
              replySessionID: request.sessionID,
              action: request.action,
              // Copied, so a hook that edits them in place can't change the pending request.
              resources: [...request.resources],
              ...(request.save?.length && { save: [...request.save] }),
              decisions: request.save?.length ? ["once", "always", "reject"] : ["once", "reject"],
              message: request.message,
              ...(request.source && { source: { ...request.source } }),
            },
            attention: true,
          })
          return
        }
        case "pacer": {
          yield* sender.send({
            id: notice.key,
            type: "pacer",
            sessionID: "",
            directory: "",
            time: notice.time,
            kind: notice.kind,
            key: notice.key,
            quiet: notice.quiet,
            title: notice.title,
            body: notice.message,
            data: {
              ...(notice.page && { page: notice.page }),
              ...(notice.params && { params: notice.params }),
            },
            attention: true,
          })
          return
        }
        case "review": {
          const waiting = detail.waiting
          yield* sender.send({
            id: waiting.key,
            type: "review",
            sessionID: "",
            directory: "",
            time: notice.time,
            kind: notice.kind,
            key: waiting.key,
            quiet: notice.quiet,
            title: notice.title,
            body: notice.message,
            data: {
              ref: waiting.ref,
              task: waiting.task,
              taskTitle: waiting.taskTitle,
              ...(waiting.kinds && { kinds: waiting.kinds }),
              ...(waiting.round !== undefined && { round: waiting.round }),
              ...(waiting.item !== undefined && { item: waiting.item }),
            },
            attention: true,
          })
          return
        }
      }
    })

    const clear = (stale: PhoneAttention.Clear) => {
      if ("chat" in stale) {
        for (const entry of hooking) {
          if (entry.notification.sessionID === stale.chat) entry.cleared = true
        }
        return sender.clearSession(stale.chat, stale.time)
      }
      if ("turns" in stale) {
        for (const entry of hooking) {
          if (PushSender.ofTurn(entry.notification.id, entry.notification.sessionID, stale.turns)) entry.cleared = true
        }
        return sender.clearTurns(stale.turns, stale.time)
      }
      if (stale.ids.length === 0) return Effect.void
      for (const entry of hooking) {
        if (stale.ids.includes(entry.notification.id)) entry.cleared = true
      }
      return sender.clear(stale.ids, stale.time)
    }

    const unsubscribe = yield* phone.onNotice((notice) =>
      deliver(notice).pipe(Effect.ignoreCause({ log: "Warn", message: "Failed to notify phones" })),
    )
    const unsubscribeClear = yield* phone.onClear((stale) =>
      clear(stale).pipe(Effect.ignoreCause({ log: "Warn", message: "Failed to clear phone notifications" })),
    )
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribe()
        unsubscribeClear()
      }),
    )
  }),
)

export const node = makeGlobalNode({
  name: "push-watcher",
  layer,
  deps: [LocationServiceMap.node, PhoneAttention.node, PushSender.node, Session.node],
})
