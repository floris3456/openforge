import { describe, expect, test } from "bun:test"
import { initial, transition, type Event, type State } from "./machine"

const run = (events: readonly Event[], from: State = initial) =>
  events.reduce(
    (acc, event) => {
      const next = transition(acc.state, event)
      return { state: next.state, effects: [...acc.effects, ...next.effects] }
    },
    { state: from, effects: [] as ReturnType<typeof transition>["effects"][number][] },
  )

describe("snooze control", () => {
  test("a preset saves at once and the control is idle once saved", () => {
    const chosen = run([{ type: "chosen", until: 5_000 }])
    expect(chosen.state).toEqual({ type: "saving", attempt: 1 })
    expect(chosen.effects).toEqual([{ type: "save", attempt: 1, until: 5_000 }])
    expect(run([{ type: "saved", attempt: 1 }], chosen.state).state).toEqual({ type: "idle", attempt: 1 })
  })

  test("End snooze saves null", () => {
    expect(run([{ type: "chosen", until: null }]).effects).toEqual([{ type: "save", attempt: 1, until: null }])
  })

  test("a typed time that can't be used keeps the field open and saves nothing", () => {
    const wrong = run([{ type: "custom.opened" }, { type: "typed", text: "1.5h" }, { type: "submitted", now: 0 }])
    expect(wrong.state).toEqual({ type: "custom", attempt: 0, text: "1.5h", wrong: true })
    expect(wrong.effects).toEqual([])
    // Typing again clears the hint; a good time saves from the moment it is sent.
    const typed = run([{ type: "typed", text: "2m" }], wrong.state)
    expect(typed.state).toEqual({ type: "custom", attempt: 0, text: "2m", wrong: false })
    expect(run([{ type: "submitted", now: 1_000 }], typed.state).effects).toEqual([
      { type: "save", attempt: 1, until: 1_000 + 120_000 },
    ])
  })

  test("the limits: 1 minute up to 30 days", () => {
    for (const [text, saved] of [
      ["1m", true],
      ["30d", true],
      ["0m", false],
      ["31d", false],
    ] as const) {
      const result = run([{ type: "custom.opened" }, { type: "typed", text }, { type: "submitted", now: 0 }])
      expect({ text, saved: result.effects.length === 1 }).toEqual({ text, saved })
    }
  })

  test("Escape closes the field without saving", () => {
    const cancelled = run([{ type: "custom.opened" }, { type: "typed", text: "3h" }, { type: "cancelled" }])
    expect(cancelled).toEqual({ state: { type: "idle", attempt: 0 }, effects: [] })
  })

  test("a failure is a toast, and a stale result changes nothing", () => {
    const saving = run([{ type: "chosen", until: 5_000 }]).state
    expect(run([{ type: "saved", attempt: 0 }], saving).state).toBe(saving)
    expect(run([{ type: "failed", attempt: 1, message: "offline" }], saving)).toEqual({
      state: { type: "idle", attempt: 1 },
      effects: [{ type: "toast", message: "offline" }],
    })
    // While one saves, another choice waits for it.
    expect(run([{ type: "chosen", until: 6_000 }], saving).state).toBe(saving)
  })
})
