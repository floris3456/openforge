export * as SessionPlaceStore from "./place-store.js"

import { SessionPlace } from "@opencode/schema/session-place"
import { eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { SessionSchema } from "./schema.js"
import { SessionTable } from "./sql.js"

// The folder a chat has entered (workspace spec `docs/specs/enter-remote-folder.md`), kept in session_v2.metadata under
// a hidden key: stripped from the public metadata, kept across `session.metadata.updated`, written only by the
// projector of `session.place.updated`. The retired cd tool's key is dropped wherever it is still found.
const KEY = "$openforge_inside"
const RETIRED = "$opencode_experimental_cwd"
const decode = Schema.decodeUnknownOption(SessionPlace.Inside)

export function readStored(metadata: SessionSchema.Metadata | null | undefined): {
  readonly inside: SessionPlace.Inside | undefined
  readonly metadata: SessionSchema.Metadata | undefined
} {
  if (!metadata) return { inside: undefined, metadata: undefined }
  if (!Object.hasOwn(metadata, KEY) && !Object.hasOwn(metadata, RETIRED)) return { inside: undefined, metadata }
  const inside = Object.hasOwn(metadata, KEY) ? Option.getOrUndefined(decode(metadata[KEY])) : undefined
  const rest = Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== KEY && key !== RETIRED))
  return { inside, metadata: Object.keys(rest).length > 0 ? rest : undefined }
}

export function writeStored(
  metadata: SessionSchema.Metadata | null | undefined,
  inside: SessionPlace.Inside | undefined,
): SessionSchema.Metadata | null {
  const clean = readStored(metadata).metadata ?? {}
  const next = inside ? { ...clean, [KEY]: inside } : clean
  return Object.keys(next).length > 0 ? next : null
}

export const read = Effect.fn("SessionPlaceStore.read")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ metadata: SessionTable.metadata })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return readStored(row?.metadata).inside
})
