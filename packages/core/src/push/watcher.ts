export * as PushWatcher from "./watcher.js"

import { Effect, Layer, Option, Schema } from "effect"
import { Product } from "@opencode/schema/product"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { PhoneAttention } from "../attention/phone.js"
import { Session } from "../session.js"
import { PushSender } from "./sender.js"

// The tool call a question form was asked from, as the question tool records it.
const Tool = Schema.Struct({ messageID: Schema.String, id: Schema.String })

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const sender = yield* PushSender.Service
    const phone = yield* PhoneAttention.Service

    const deliver = Effect.fn("PushWatcher.deliver")(function* (notice: PhoneAttention.Notice) {
      const detail = notice.detail
      switch (detail.type) {
        case "turn": {
          const background = detail.running.reduce<Record<string, number>>(
            (counts, job) => ({ ...counts, [job.kind]: (counts[job.kind] ?? 0) + 1 }),
            {},
          )
          const [last] = detail.ran
            ? yield* sessions.messages({ sessionID: detail.session.id, type: "assistant", order: "desc", limit: 1 })
            : []
          const text = Array.from(
            (last?.type === "assistant" ? last.content : [])
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n")
              .trim(),
          )
            .slice(-500)
            .join("")
          yield* sender.send({
            id: detail.session.id,
            type: "turn",
            sessionID: detail.root.id,
            directory: detail.root.location.directory,
            time: notice.time,
            kind: notice.kind,
            key: notice.key,
            title: notice.title,
            body: notice.message,
            data: {
              outcome: detail.outcome,
              ...(detail.session.id !== detail.root.id && { replySessionID: detail.session.id }),
              ...(last && { messageID: last.id }),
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
            attention: false,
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
          yield* sender.send({
            id: form.id,
            type: "form",
            sessionID: detail.root.id,
            directory: detail.root.location.directory,
            time: notice.time,
            kind: notice.kind,
            key: notice.key,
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
          yield* sender.send({
            id: request.id,
            type: "permission",
            sessionID: detail.root.id,
            directory: detail.root.location.directory,
            time: notice.time,
            kind: notice.kind,
            key: notice.key,
            title: detail.root.title || Product.name,
            body: `Needs permission: ${request.action}`,
            data: {
              requestID: request.id,
              replySessionID: request.sessionID,
              action: request.action,
              resources: request.resources,
              ...(request.save?.length && { save: request.save }),
              decisions: request.save?.length ? ["once", "always", "reject"] : ["once", "reject"],
              message: request.message,
              source: request.source,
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
            title: notice.title,
            body: notice.message,
            data: {
              ref: waiting.ref,
              task: waiting.task,
              ...(waiting.round !== undefined && { round: waiting.round }),
              ...(waiting.item !== undefined && { item: waiting.item }),
            },
            attention: true,
          })
          return
        }
      }
    })

    const unsubscribe = yield* phone.onNotice((notice) =>
      deliver(notice).pipe(Effect.ignoreCause({ log: "Warn", message: "Failed to notify phones" })),
    )
    const unsubscribeClear = yield* phone.onClear((stale) =>
      ("chat" in stale ? sender.clearSession(stale.chat, stale.time) : sender.clear(stale.ids, stale.time)).pipe(
        Effect.ignoreCause({ log: "Warn", message: "Failed to clear phone notifications" }),
      ),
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
  deps: [PhoneAttention.node, PushSender.node, Session.node],
})
