import path from "node:path"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { Effect, Layer } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { it } from "../../core/test/lib/effect"
import { chat } from "./fixture/turns"

// openforge (task e6satmz6yr7f): what reaches a chat while its prompt and the turn's start wait to be stored with the
// prompt's delivery finds them as if each had been stored when it came.
const during = (act: { now?: Effect.Effect<unknown> }) =>
  Bus.node.replace(
    Bus.node.mapLayer((layer) =>
      Layer.effect(
        Bus.Service,
        Effect.map(
          Bus.Service,
          (bus): Bus.Interface => ({
            ...bus,
            publish: (definition, data, options) =>
              Effect.suspend(() => {
                const now = definition.type === SessionEvent.InboxDelivered.type ? act.now : undefined
                if (now) act.now = undefined
                return Effect.andThen(now ?? Effect.void, bus.publish(definition, data, options))
              }),
          }),
        ),
      ).pipe(Layer.provide(layer)),
    ),
  )

for (const thread of ["1", "0"]) {
  const held = Effect.gen(function* () {
    const act: { now?: Effect.Effect<unknown> } = {}
    const asked = new Array<string>()
    const heard = new Array<string>()
    const it = yield* chat(
      (tmp) => path.join(tmp, "store.db"),
      "fake",
      (text) => asked.push(text),
      { overrides: [during(act)], heard: (type) => heard.push(type) },
    )
    yield* it.turn("before")
    yield* it.settled
    asked.length = heard.length = 0
    const rows = (sql: string) => {
      const store = new Database(it.store, { readonly: true })
      const found = store.query(sql).all(it.sessionID)
      store.close()
      return found.map((row) => (row as { text: string }).text)
    }
    return {
      ...it,
      act,
      asked,
      heard,
      waiting: () => rows("select json_extract(payload, '$.text') text from session_inbox where session_id = ?"),
      prompts: () =>
        rows(
          "select json_extract(data, '$.text') text from session_message where session_id = ? and type = 'user' order by seq",
        ),
    }
  })
  const name = `thread ${thread === "1" ? "on" : "off"}`

  it.live(
    `a stop finds the held prompt and its turn stored, ${name}`,
    () =>
      withEnv({ OPENFORGE_STORE_THREAD: thread }, () =>
        Effect.gen(function* () {
          const { act, asked, heard, post, prompts, sessionID, settled, turn, waiting } = yield* held
          act.now = post(`/api/session/${sessionID}/interrupt`, {})
          yield* turn("stopped")
          yield* settled
          expect(asked).toEqual([])
          expect(heard.filter((type) => /inbox|execution/.test(type)).slice(0, 2)).toEqual([
            "session.inbox.enqueued",
            "session.execution.started",
          ])
          expect(heard.filter((type) => type.startsWith("session.execution."))).toEqual([
            "session.execution.started",
            "session.execution.interrupted",
          ])
          // It is kept once, wherever the stop found it.
          expect([...prompts(), ...waiting()]).toEqual(["before", "stopped"])
        }).pipe(Effect.scoped),
      ),
    60_000,
  )

  it.live(
    `a second prompt comes after the held one, in one turn, ${name}`,
    () =>
      withEnv({ OPENFORGE_STORE_THREAD: thread }, () =>
        Effect.gen(function* () {
          const { act, asked, heard, post, prompts, sessionID, settled, turn, waiting } = yield* held
          act.now = post(`/api/session/${sessionID}/prompt`, { text: "second" })
          yield* turn("first")
          yield* settled
          expect(prompts()).toEqual(["before", "first", "second"])
          expect(waiting()).toEqual([])
          expect(asked.at(-1)).toMatch(/first.*second/)
          expect(heard.filter((type) => type === "session.execution.started")).toHaveLength(1)
        }).pipe(Effect.scoped),
      ),
    60_000,
  )
}
