import { describe, expect, test } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionKept } from "@opencode/core/session/kept-history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionPartTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { and, eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import fs from "node:fs"
import path from "node:path"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"
import { KeptHistory } from "./lib/kept-history"

// A chat's every step read its whole history from the database: on a PC short of memory from the disk, 13 ms more a
// step (QuettaForge task 22prhtnc2hy0). A chat at work now keeps what it read and reads only what changed since
// (`SessionKept`). What it keeps decides what the model reads, so each kind of change is held against a full read.

const statements: string[] = []
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
    Database.node.replace(Layer.suspend(() => TestDatabase.recording(statements))),
  ]),
)

const { changes, model, numbers, other, reply, seed, sessionID, step, unchecked, whole } = KeptHistory

/** How many messages the history's statements read whole, and how many messages' parts. */
const reads = (sent: ReadonlyArray<string>) => {
  const history = sent.filter((sql) => /^select .*\bfrom "session_(message|part)"/is.test(sql))
  return {
    // Every message the statement names by its id; one that names none reads a stretch of the chat.
    parts: history
      .filter((sql) => sql.includes('from "session_part"'))
      .reduce((count, sql) => count + (sql.match(/\?/g)?.length ?? 0), 0),
    statements: history.length,
  }
}

describe("a chat at work keeps the history it read", () => {
  it.live("a step of a long chat reads no part it read before", () =>
    unchecked(
      Effect.gen(function* () {
        const db = yield* seed
        for (let index = 0; index < 120; index++) yield* reply(`old_${index}`)
        yield* SessionKept.during(
          db,
          sessionID,
          Effect.gen(function* () {
            expect(yield* step(db)).toHaveLength(120)
            for (let index = 0; index < 3; index++) {
              yield* reply(`new_${index}`)
              statements.length = 0
              const messages = yield* step(db)
              const seen = reads(statements)
              expect(messages).toHaveLength(121 + index)
              expect(seen.parts).toBe(1)
              expect(messages).toEqual(yield* whole(db))
            }
            // Nothing changed: no message is read at all.
            statements.length = 0
            yield* step(db)
            expect(reads(statements)).toEqual({ parts: 0, statements: 0 })
          }),
        )
        // The turn is over: nothing is kept.
        statements.length = 0
        yield* step(db)
        expect(reads(statements).parts).toBeGreaterThanOrEqual(123)
      }),
    ),
  )

  it.live("what a step was given can be changed in place without changing the next step's", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* reply("first")
      yield* SessionKept.during(
        db,
        sessionID,
        Effect.gen(function* () {
          const ruin = (value: unknown): void => {
            if (typeof value !== "object" || value === null) return
            for (const item of Object.values(value)) ruin(item)
            if (Array.isArray(value)) value.length = 0
            else for (const key of Object.keys(value)) delete (value as Record<string, unknown>)[key]
          }
          ruin(yield* step(db))
          ruin(yield* step(db))
          expect(yield* step(db)).toEqual(yield* whole(db))
        }),
      )
    }),
  )

  it.live("a change whose event isn't known here leads to a full read", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* reply("first")
      yield* reply("second")
      yield* SessionKept.during(
        db,
        sessionID,
        Effect.gen(function* () {
          yield* step(db)
          // Another process on the same database: its change raises the chat's number, and nothing here notes it.
          const elsewhere = Effect.fnUntraced(function* (text: string) {
            const seq = yield* Bus.latestSequence(db, sessionID)
            yield* db.transaction(() =>
              Effect.gen(function* () {
                yield* db
                  .update(SessionPartTable)
                  .set({ data: { type: "text", text } })
                  .where(
                    and(
                      eq(SessionPartTable.message_id, SessionMessage.ID.make("msg_first")),
                      eq(SessionPartTable.ordinal, 0),
                    ),
                  )
                  .run()
                yield* Bus.reserveSequence(db, sessionID, seq + 1)
              }),
            )
          })
          yield* elsewhere("written elsewhere")
          const messages = yield* step(db)
          expect(JSON.stringify(messages)).toContain("written elsewhere")
          expect(messages).toEqual(yield* whole(db))
          // Events noted again after it count again.
          yield* reply("third")
          expect(yield* step(db)).toEqual(yield* whole(db))
          // One noted right after it doesn't hide it.
          yield* elsewhere("written elsewhere again")
          yield* reply("fourth")
          const next = yield* step(db)
          expect(JSON.stringify(next)).toContain("written elsewhere again")
          expect(next).toEqual(yield* whole(db))
        }),
      )
    }),
  )

  it.live("an event undone with a wider transaction leaves its number to the next one", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const bus = yield* Bus.Service
      yield* reply("first")
      yield* reply("second")
      const rewrite = (name: string, text: string) =>
        bus.publish(SessionEvent.MessageContentUpdated, {
          sessionID,
          messageID: SessionMessage.ID.make(`msg_${name}`),
          content: [{ type: "text", text }],
        })
      yield* SessionKept.during(
        db,
        sessionID,
        Effect.gen(function* () {
          yield* step(db)
          const before = yield* Bus.latestSequence(db, sessionID)
          yield* db
            .transaction(() => rewrite("first", "undone").pipe(Effect.andThen(Effect.fail("undo"))))
            .pipe(Effect.flip)
          expect(yield* Bus.latestSequence(db, sessionID)).toBe(before)
          yield* rewrite("second", "done")
          expect(yield* Bus.latestSequence(db, sessionID)).toBe(before + 1)
          const messages = yield* step(db)
          expect(JSON.stringify(messages)).toContain("done")
          expect(JSON.stringify(messages)).not.toContain("undone")
          expect(messages).toEqual(yield* whole(db))
        }),
      )
    }),
  )

  it.live("a write without an event drops what is kept, also while a step reads beside it", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* reply("first")
      yield* SessionKept.during(
        db,
        sessionID,
        Effect.gen(function* () {
          yield* step(db)
          const write = (text: string) =>
            db
              .update(SessionPartTable)
              .set({ data: { type: "text", text } })
              .where(
                and(
                  eq(SessionPartTable.message_id, SessionMessage.ID.make("msg_first")),
                  eq(SessionPartTable.ordinal, 0),
                ),
              )
              .run()
          yield* SessionKept.unrecorded(
            db,
            Effect.gen(function* () {
              yield* step(db)
              yield* write("silent")
              expect(yield* step(db)).toEqual(yield* whole(db))
              yield* write("silent again")
            }),
          )
          const messages = yield* step(db)
          expect(JSON.stringify(messages)).toContain("silent again")
          expect(messages).toEqual(yield* whole(db))
        }),
      )
    }),
  )

  it.live("what a step read before a write without an event isn't kept after it", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const read = Effect.sync(() => SessionKept.reading<string>(db, sessionID, "model")!)
      yield* SessionKept.during(
        db,
        sessionID,
        Effect.gen(function* () {
          const before = yield* read
          yield* SessionKept.unrecorded(db, Effect.void)
          before.keep(1, "read before the write", 1)
          const after = yield* read
          expect(after.since).toBeUndefined()
          after.keep(1, "read after the write", 1)
          expect((yield* read).since?.window).toBe("read after the write")
        }),
      )
    }),
  )

  it.live(
    "all chats together keep no more than the limit, and one in turn with others takes none of their places",
    () =>
      Effect.gen(function* () {
        const db = yield* seed
        // Just over a third: two of them fit, three don't.
        const third = Math.floor(SessionKept.LIMIT / 3) + 1
        const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => Session.ID.make(`ses_limit_${name}`)) as [
          Session.ID,
          Session.ID,
          Session.ID,
          Session.ID,
        ]
        /** One step of a chat: whether it found its history kept. */
        const stepOf = (id: Session.ID, chars = third) => {
          const reading = SessionKept.reading<string>(db, id, "model")!
          reading.keep(1, id, chars)
          return reading.since !== undefined
        }
        const work = Effect.sync(() => {
          expect([a, b, c, d].map((id) => stepOf(id))).toEqual([false, false, false, false])
          // In turn: with the place of whoever read longest ago given away, none of them would find its own again.
          for (let round = 0; round < 3; round++)
            expect([a, b, c, d].map((id) => stepOf(id))).toEqual([true, true, false, false])
          expect(SessionKept.held(db)).toEqual({ chats: 2, chars: 2 * third })
          // One that read nothing between two steps of another gives its place to that one.
          expect([stepOf(b), stepOf(c), stepOf(b), stepOf(c), stepOf(b)]).toEqual([true, false, true, true, true])
          expect(SessionKept.held(db)).toEqual({ chats: 2, chars: 2 * third })
          expect(stepOf(a)).toBe(false)
          // One too large for the limit takes no other's place.
          expect(stepOf(d, SessionKept.LIMIT + 1)).toBe(false)
          expect(stepOf(d, SessionKept.LIMIT + 1)).toBe(false)
          expect(SessionKept.held(db).chats).toBe(2)
        })
        yield* [a, b, c, d].reduce<Effect.Effect<void>>((turn, id) => SessionKept.during(db, id, turn), work)
        expect(SessionKept.held(db)).toEqual({ chats: 0, chars: 0 })
      }),
  )

  it.live("another model's history isn't taken from what is kept for this one", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const bus = yield* Bus.Service
      yield* reply("first")
      yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "auto" })
      yield* bus.publish(SessionEvent.Compaction.Ended, {
        sessionID,
        reason: "auto",
        text: "",
        model,
        native: { messages: [] },
      })
      yield* reply("second")
      yield* SessionKept.during(
        db,
        sessionID,
        Effect.gen(function* () {
          for (const boundary of [model, other, model, other]) {
            expect(yield* step(db, boundary)).toEqual(yield* whole(db, boundary))
            yield* reply(`${boundary.id}_${yield* Bus.latestSequence(db, sessionID)}`)
          }
        }),
      )
    }),
  )
})

// These make or end the chat itself.
const ITS_OWN = new Set(["session.created", "session.deleted", "session.forked"])

describe("the history a chat keeps is the one a full read gives", () => {
  it.live("after each kind of change", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const random = numbers(7)
      const list = changes(db, yield* Bus.Service, random)
      expect(
        SessionEvent.DurableDefinitions.map((item) => item.type).filter((type) => !ITS_OWN.has(type) && !list[type]),
      ).toEqual([])
      yield* SessionKept.during(
        db,
        sessionID,
        Effect.gen(function* () {
          yield* reply("first")
          yield* reply("second")
          yield* step(db)
          for (const [kind, change] of Object.entries(list)) {
            // An open reply with a call beside the finished ones, so that every change finds something to change.
            yield* list["session.step.started"]!
            yield* list["session.reasoning.started"]!
            yield* list["session.tool.input.started"]!
            yield* step(db)
            yield* change
            expect({ kind, messages: yield* step(db) }).toEqual({ kind, messages: yield* whole(db) })
          }
        }),
      )
    }),
  )

  for (const start of [1, 2, 3, 4, 5, 6, 7, 8])
    it.live(`after changes in a random order (${start})`, () =>
      Effect.gen(function* () {
        const db = yield* seed
        const random = numbers(start)
        const list = Object.entries(changes(db, yield* Bus.Service, random))
        yield* SessionKept.during(
          db,
          sessionID,
          Effect.gen(function* () {
            const done: string[] = []
            for (let round = 0; round < 250; round++) {
              for (let count = Math.floor(random() * 6); count >= 0; count--) {
                // Steps make up most of a chat; a compaction or a revert comes seldom.
                const [kind, change] = list[Math.floor(random() * list.length)]!
                if (/compaction|revert|pictures/.test(kind) && random() < 0.7) continue
                yield* change
                done.push(kind)
              }
              if (random() < 0.3) yield* list.find(([kind]) => kind === "session.step.started")![1]
              const boundary = random() < 0.9 ? model : other
              expect({ after: done.slice(-6), round, messages: yield* step(db, boundary) }).toEqual({
                after: done.slice(-6),
                round,
                messages: yield* whole(db, boundary),
              })
            }
          }),
        )
      }),
    )
})

// A statement that writes these rows without an event leaves a chat at work with what they held before. So each place
// that does is named here with what keeps it right.
const WRITERS: Record<string, string> = {
  "src/session/projector.ts": "the events' own changes, noted as they are committed",
  "src/session/transfer.ts": "an import, in the commit of session.created, which leads to a full read",
  "src/media/expiry.ts": "through MediaGate's write, which drops what is kept",
  "src/media/move.ts": "through MediaGate's write, which drops what is kept",
  "src/database/v1-migration.bun.ts": "each chat in SessionKept.unrecorded",
}

test("every place that writes messages or parts is known", () => {
  const root = path.join(import.meta.dir, "..")
  const writes =
    /\.(insert|update|delete)\(\s*(schema\.)?Session(Message|Part)Table\s*\)|\b(insert (or \w+ )?into|update|delete from|replace into)\s+["`]?session_(message|part)\b/i
  const found = fs
    .readdirSync(path.join(root, "src"), { recursive: true, encoding: "utf8" })
    .map((file) => `src/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".ts") && !file.startsWith("src/database/migration/"))
    .filter((file) => writes.test(fs.readFileSync(path.join(root, file), "utf8")))
  expect(found.toSorted()).toEqual(Object.keys(WRITERS).toSorted())
})
