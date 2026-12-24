export * as SessionExport from "./session-export"

import type { Session } from "@opencode/core/session"
import { SessionInPieces } from "@opencode/core/session/in-pieces"
import type { SessionMessage } from "@opencode/core/session/message"
import { PublicSessionMessage } from "@opencode/protocol/groups/message"
import { PublicSessionTransfer } from "@opencode/protocol/groups/session"
import { Schema, Stream } from "effect"
import { HttpServerResponse } from "effect/http"

// openforge (workspace task yznrr8cybvac): the answer of `session.export`, the bytes the API's own encoder writes, but made
// a message at a time while the chat is read, and sent in pieces: a long chat's 283 MB in one go held the service for
// seconds.

const encodeMessage = Schema.encodeSync(Schema.toCodecJson(PublicSessionMessage))
const encodeInfo = Schema.encodeSync(Schema.toCodecJson(PublicSessionTransfer.fields.info))
const COMMA = Buffer.from(",")
/** How much is sent at a time. */
const CHUNK = 256 * 1024

/** A message as it stands in the answer. */
export const message = (value: SessionMessage.Info) => Buffer.from(JSON.stringify(encodeMessage(value)))

export const response = (read: { readonly info: Session.Info; readonly messages: ReadonlyArray<Buffer> }) => {
  const head = Buffer.from(`{"data":{"info":${JSON.stringify(encodeInfo(read.info))},"messages":[`)
  const tail = Buffer.from("]}}")
  return HttpServerResponse.stream(
    Stream.fromIterable(chunks(head, read.messages, tail), { chunkSize: 1 }).pipe(
      Stream.tap(() => SessionInPieces.giveWay),
    ),
    {
      contentType: "application/json",
      contentLength:
        head.length +
        read.messages.reduce((sum, item) => sum + item.length, 0) +
        Math.max(0, read.messages.length - 1) +
        tail.length,
    },
  )
}

function* chunks(head: Buffer, messages: ReadonlyArray<Buffer>, tail: Buffer) {
  const waiting = { parts: [head], size: head.length }
  for (const [index, item] of messages.entries()) {
    if (index > 0) waiting.parts.push(COMMA)
    waiting.parts.push(item)
    waiting.size += item.length + 1
    if (waiting.size < CHUNK) continue
    yield Buffer.concat(waiting.parts)
    waiting.parts = []
    waiting.size = 0
  }
  yield Buffer.concat([...waiting.parts, tail])
}
