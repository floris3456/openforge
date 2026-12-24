import { describe, expect } from "bun:test"
import { EventLoop } from "@opencode/ai/openforge"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionEvent } from "@opencode/core/session/event"
import { ReadUnsettledError } from "@opencode/core/session/error"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInPieces } from "@opencode/core/session/in-pieces"
import type { SessionMessage } from "@opencode/core/session/message"
import { SessionKept } from "@opencode/core/session/kept-history"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq, sql } from "drizzle-orm"
import { Effect, Exit, Fiber, Layer } from "effect"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"
import { KeptHistory } from "./lib/kept-history"

// All messages of a chat are read in pieces while the service goes on (workspace task yznrr8cybvac). What comes out must be
// what one read gives, as of one moment, whatever happens to the chat meanwhile. Each change is made at the end of a
// round, when every message was read already, so none of it is seen by luck.

const statements: string[] = []
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
    Database.node.replace(Layer.suspend(() => TestDatabase.recording(statements))),
  ]),
)
const { changes, numbers, reply, seed, sessionID } = KeptHistory
type Db = Database.Interface["db"]

/** What makes, copies or removes the chat itself. */
const ITS_OWN = new Set(["session.created", "session.deleted", "session.forked"])

const settled = (message: SessionMessage.Info) =>
  message.type === "assistant"
    ? message.time.completed !== undefined
    : message.type === "shell" || message.type === "compaction"
      ? message.status !== "running"
      : true
const each = (message: SessionMessage.Info) => (settled(message) ? message : undefined)
const title = (db: Db) =>
  Effect.map(
    db.select({ title: SessionTable.title }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
    (row) => row?.title,
  )

/** The settled messages in one read. */
const whole = (db: Db) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, sessionID))
      .orderBy(asc(SessionMessageTable.seq))
      .all()
    return (yield* SessionHistory.decodeMessageRows(db, rows)).filter(settled)
  })

/** Reads the chat in pieces, and at the end of each round makes the next of `meanwhile`. How many rounds it took. */
const reading = <E>(db: Db, meanwhile: ReadonlyArray<Effect.Effect<unknown, E>>) =>
  Effect.gen(function* () {
    const rounds = { count: 0 }
    const read = yield* SessionInPieces.read(
      db,
      sessionID,
      each,
      Effect.suspend(() => (meanwhile[rounds.count++] ?? Effect.void).pipe(Effect.andThen(title(db)))),
    )
    return { ...read, rounds: rounds.count }
  })

const long = Effect.gen(function* () {
  const db = yield* seed
  for (let index = 0; index < 50; index++) yield* reply(`old_${index}`)
  return db
})

describe("all messages of a chat, read in pieces", () => {
  it.live("a long chat comes whole and in order, few rows a statement", () =>
    Effect.gen(function* () {
      const db = yield* long
      const expected = yield* whole(db)
      statements.length = 0
      const read = yield* reading(db, [])
      const sent = statements.filter((text) => /^select .*\bfrom "session_(message|part)"/is.test(text))
      expect(read).toEqual({ messages: expected, beside: "kept", rounds: 1 })
      expect(read.messages).toHaveLength(50)
      expect(sent.length).toBeGreaterThan(6)
      for (const text of sent)
        if (text.includes('from "session_message"')) expect(text).toMatch(/ limit \?$/)
        else expect(text.match(/\?/g)!.length).toBeLessThanOrEqual(16)
    }),
  )

  // Named here, as the list is made on a database; the last test holds the two against each other.
  const kinds = [
    ...SessionEvent.DurableDefinitions.map((item) => item.type).filter((type) => !ITS_OWN.has(type)),
    "two events in one commit",
    "a chat's old pictures removed",
  ]
  for (const kind of kinds)
    it.live(`${kind} while it reads: what comes is the chat after it`, () =>
      Effect.gen(function* () {
        const db = yield* long
        const bus = yield* Bus.Service
        const list = changes(db, bus, numbers(7))
        // Something of each that a change may settle.
        for (const open of ["session.shell.started", "session.compaction.started", "session.step.started"])
          yield* list[open]!
        const read = yield* reading(db, [list[kind]!, list[kind]!])
        expect(read.messages).toEqual(yield* whole(db))
        expect(read.beside).toBe(yield* title(db))
      }),
    )

  it.live("a chat at work: changes of every kind, in any order, at the end of every round", () =>
    Effect.gen(function* () {
      const db = yield* long
      const list = changes(db, yield* Bus.Service, numbers(11))
      const random = numbers(23)
      for (let time = 0; time < 12; time++) {
        const some = Array.from({ length: 6 }, () => list[kinds[Math.floor(random() * kinds.length)]!]!)
        expect((yield* reading(db, some)).messages).toEqual(yield* whole(db))
      }
    }),
  )

  it.live("only what changed is read again", () =>
    Effect.gen(function* () {
      const db = yield* long
      const bus = yield* Bus.Service
      const rewrite = bus.publish(SessionEvent.MessageContentUpdated, {
        sessionID,
        messageID: "msg_old_3" as SessionMessage.ID,
        content: [{ type: "text", text: "rewritten" }],
      })
      const decoded: string[] = []
      const rounds = { count: 0 }
      const read = yield* SessionInPieces.read(
        db,
        sessionID,
        (message) => {
          decoded.push(message.id)
          return message
        },
        Effect.suspend(() => (rounds.count++ === 0 ? rewrite : Effect.void)),
      )
      expect(decoded.slice(50)).toEqual(["msg_old_3"])
      expect(read.messages[3]).toMatchObject({ id: "msg_old_3", content: [{ type: "text", text: "rewritten" }] })
    }),
  )

  it.live("a change that no event of this process tells of is in it too", () =>
    Effect.gen(function* () {
      const db = yield* long
      const unseen = db
        .run(
          sql`update session_part set data = json_set(data, '$.text', 'elsewhere') where message_id = 'msg_old_3' and ordinal = 0`,
        )
        .pipe(Effect.andThen(db.run(sql`update event_sequence set seq = seq + 1 where aggregate_id = ${sessionID}`)))
      const read = yield* reading(db, [unseen])
      expect(read.messages).toEqual(yield* whole(db))
      expect(JSON.stringify(read.messages[3])).toContain("elsewhere")
    }),
  )

  /** Reads a chat in which `change` happens at the end of every round, and tells how it ended and after how many. */
  const restless = <E>(db: Db, change: Effect.Effect<unknown, E>) =>
    Effect.gen(function* () {
      const rounds = { count: 0 }
      const error = yield* SessionInPieces.read(
        db,
        sessionID,
        each,
        Effect.suspend(() => {
          rounds.count++
          return change
        }),
      ).pipe(Effect.flip)
      return { error, rounds: rounds.count, watching: SessionKept.watching(db, sessionID) }
    })
  const unsettled = expect.any(ReadUnsettledError)

  it.live("a chat reverted again and again ends the read, in words", () =>
    Effect.gen(function* () {
      const db = yield* long
      const revert = changes(db, yield* Bus.Service, numbers(7))["session.revert.committed"]!
      const read = yield* restless(db, revert)
      expect(read).toEqual({ error: unsettled, rounds: SessionInPieces.STARTS, watching: 0 })
      expect((read.error as ReadUnsettledError).message).toContain("Try again")
    }),
  )

  it.live("so does a chat that never rests, though nothing of it has to be read again", () =>
    Effect.gen(function* () {
      const db = yield* long
      const bus = yield* Bus.Service
      const read = yield* restless(db, bus.publish(SessionEvent.Viewed, { sessionID, idle: 1 }))
      expect(read).toEqual({ error: unsettled, rounds: SessionInPieces.ROUNDS, watching: 0 })
    }),
  )

  it.live("and one whose number goes on without an event of this process", () =>
    Effect.gen(function* () {
      const db = yield* long
      const read = yield* restless(
        db,
        db.run(sql`update event_sequence set seq = seq + 1 where aggregate_id = ${sessionID}`),
      )
      expect(read).toMatchObject({ error: unsettled, watching: 0 })
      expect(read.rounds).toBeLessThan(SessionInPieces.ROUNDS)
    }),
  )

  it.live("a reader that goes away in the middle: it reads no further, and nothing of it stays", () =>
    Effect.gen(function* () {
      const db = yield* long
      const made: WeakRef<object>[] = []
      const fiber = yield* SessionInPieces.read(
        db,
        sessionID,
        (message) => {
          const value = { text: JSON.stringify(message) }
          made.push(new WeakRef(value))
          // As long as decoding takes in a long chat, so the event loop has its turn after each.
          const until = performance.now() + EventLoop.SLICE_MS
          while (performance.now() < until);
          return value
        },
        Effect.void,
      ).pipe(Effect.forkChild)
      while (made.length < 10) yield* Effect.sleep(1)
      expect(SessionKept.watching(db, sessionID)).toBe(1)
      expect(Exit.isFailure(yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))))).toBe(true)
      const count = made.length
      expect(count).toBeLessThan(50)
      expect(SessionKept.watching(db, sessionID)).toBe(0)
      yield* Effect.sleep(100)
      expect(made).toHaveLength(count)
      Bun.gc(true)
      // The engine may still see one or two on its stack.
      expect(made.filter((ref) => ref.deref() !== undefined).length).toBeLessThan(5)
    }),
  )

  it.live("the list of changes is the one of the tests of what a chat at work keeps", () =>
    Effect.gen(function* () {
      const list = changes(yield* seed, yield* Bus.Service, numbers(1))
      expect(Object.keys(list).toSorted()).toEqual(kinds.toSorted())
    }),
  )
})
