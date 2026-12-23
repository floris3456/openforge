import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { it } from "../lib/effect"
import { settle, until } from "./fake-tools"

// Tests under either clock wait with these, and one whose first look already holds never sleeps: a sleep that needs
// the test clock would fail only the odd test under the real one.
describe("the waits for the fake server", () => {
  const waits = Effect.gen(function* () {
    const looks = { count: 0 }
    yield* until("a second look", () => ++looks.count === 2)
    expect(looks.count).toBe(2)
    yield* settle
  })
  it.live("wait in real time under the real clock", () => waits)
  it.effect("wait in real time under the test clock", () => waits)
})
