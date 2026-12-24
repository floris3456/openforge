import { describe, expect } from "bun:test"
import { Effect } from "effect"
import fs from "fs"
import os from "os"
import path from "path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { promptLocationNode } from "./fixture/prompt-location"
import { globalProjectNode } from "./lib/project"
import { testEffect } from "./lib/effect"

// The snooze of an end-of-turn check (workspace spec `docs/specs/check-snooze.md`): kept in the chat's metadata, and
// changed only by its own event, so no other metadata write takes it away or brings it back.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      InstructionEntry.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)

// A subagent starts only where its parent's folder exists.
const local = Location.Ref.make({
  directory: AbsolutePath.make(fs.mkdtempSync(path.join(os.tmpdir(), "session-snooze-"))),
})
const later = Date.now() + 3_600_000
const place = { memory: { task: "t1" } }

describe("Session snooze", () => {
  it.effect("keeps one check's snooze in the metadata, and ends it", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const created = yield* sessions.create({ location: local, metadata: place })
      yield* sessions.snooze({ sessionID: created.id, source: "task-check", until: later })
      yield* sessions.snooze({ sessionID: created.id, source: "other-check", until: later + 1 })
      expect((yield* sessions.get(created.id)).metadata).toEqual({
        ...place,
        snoozed: { "task-check": later, "other-check": later + 1 },
      })
      yield* sessions.snooze({ sessionID: created.id, source: "task-check", until: null })
      expect((yield* sessions.get(created.id)).metadata).toEqual({ ...place, snoozed: { "other-check": later + 1 } })
      yield* sessions.snooze({ sessionID: created.id, source: "other-check", until: null })
      expect((yield* sessions.get(created.id)).metadata).toEqual(place)
    }),
  )

  it.effect("changes only its one entry while a task place is written from an earlier read", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const created = yield* sessions.create({ location: local })
      // Both read the chat before either writes, as a task call and a press of the button at the same moment do.
      const read = yield* sessions.get(created.id)
      yield* Effect.all(
        [
          sessions.snooze({ sessionID: created.id, source: "task-check", until: later }),
          sessions.setMetadata({ sessionID: created.id, metadata: { ...read.metadata, ...place } }),
        ],
        { concurrency: "unbounded" },
      )
      expect((yield* sessions.get(created.id)).metadata).toEqual({ ...place, snoozed: { "task-check": later } })

      // Either order: the stale write after the snooze keeps it, and a snooze keeps the place written before it.
      yield* sessions.setMetadata({ sessionID: created.id, metadata: { memory: { task: "t2" } } })
      yield* sessions.snooze({ sessionID: created.id, source: "task-check", until: later + 1 })
      expect((yield* sessions.get(created.id)).metadata).toEqual({
        memory: { task: "t2" },
        snoozed: { "task-check": later + 1 },
      })
    }),
  )

  it.effect("a metadata write can neither set nor clear a snooze", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const created = yield* sessions.create({ location: local })
      yield* sessions.setMetadata({ sessionID: created.id, metadata: { snoozed: { "task-check": later } } })
      expect((yield* sessions.get(created.id)).metadata).toBeUndefined()
      yield* sessions.snooze({ sessionID: created.id, source: "task-check", until: later })
      yield* sessions.setMetadata({ sessionID: created.id, metadata: { ...place, snoozed: {} } })
      expect((yield* sessions.get(created.id)).metadata).toEqual({ ...place, snoozed: { "task-check": later } })
    }),
  )

  it.effect("a child inherits its parent's metadata but not its snooze", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ location: local, metadata: place })
      yield* sessions.snooze({ sessionID: parent.id, source: "task-check", until: later })
      const child = yield* sessions.create({ parentID: parent.id })
      expect((yield* sessions.get(child.id)).metadata).toEqual(place)
    }),
  )

  it.live("drops snoozes that ran out when another is set", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const created = yield* sessions.create({ location: local })
      yield* sessions.snooze({ sessionID: created.id, source: "old-check", until: 1 })
      yield* sessions.snooze({ sessionID: created.id, source: "task-check", until: later })
      expect((yield* sessions.get(created.id)).metadata).toEqual({ snoozed: { "task-check": later } })
    }),
  )

  it.effect("fails for an unknown session", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const failed = yield* sessions
        .snooze({ sessionID: Session.ID.make("ses_missing_snooze"), source: "task-check", until: later })
        .pipe(Effect.flip)
      expect(failed._tag).toBe("Session.NotFoundError")
    }),
  )
})
