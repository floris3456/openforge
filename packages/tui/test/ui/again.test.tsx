/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, test } from "bun:test"
import { ManualClock } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createAgain } from "../../src/ui/again"

// A key that sends is pressed twice, and one held down sends nothing, in a terminal that doesn't tell the two apart
// (workspace task vqn9sem7tvzm: "one slip of a finger would send everything").

let setup: Awaited<ReturnType<typeof testRender>> | undefined
afterEach(() => {
  setup?.renderer.destroy()
  setup = undefined
})

/** S, L and Enter ask for themselves; every other key does nothing here. */
async function keys() {
  const clock = new ManualClock()
  const done: string[] = []
  let again!: ReturnType<typeof createAgain<string>>
  setup = await testRender(
    () => {
      again = createAgain<string>(() => true)
      return <box />
    },
    { clock },
  )
  setup.renderer.keyInput.on("keypress", (event) => {
    if (["s", "l", "return"].includes(event.name)) again.press(event.name, event, () => done.push(event.name))
  })
  const { mockInput } = setup
  return {
    done,
    asks: () => again.what(),
    wait: (ms: number) => clock.advance(ms),
    press: (key: string) => mockInput.pressKey(key),
    enter: () => mockInput.pressEnter(),
    down: () => mockInput.pressArrow("down"),
    /** A key held down for `ms`, its first repeat after `first`, the others `every` after it. */
    hold(key: string, first: number, every: number, ms: number) {
      mockInput.pressKey(key)
      clock.advance(first)
      for (let at = first; at <= ms; at += every) {
        mockInput.pressKey(key)
        clock.advance(every)
      }
    },
    type(word: string, every: number) {
      for (const letter of word) {
        mockInput.pressKey(letter)
        clock.advance(every)
      }
    },
  }
}

describe("a key that is pressed again", () => {
  test.each([
    [600, 40],
    [250, 30],
  ])("held down, repeating after %i ms and every %i ms, does nothing and still asks", async (first, every) => {
    const { hold, wait, done, asks, press } = await keys()
    hold("s", first, every, 2_600)
    wait(5_000)
    expect(done).toEqual([])
    expect(asks()).toBe("s")
    // Once it was quiet a press counts again.
    press("s")
    expect(done).toEqual([])
    wait(150)
    expect(done).toEqual(["s"])
    expect(asks()).toBeUndefined()
  })

  test.each([100, 300, 2_000])("twice, %i ms apart, it is done once, when no key followed", async (apart) => {
    const { press, wait, done } = await keys()
    wait(1_000)
    press("s")
    wait(apart)
    press("s")
    wait(149)
    expect(done).toEqual([])
    wait(1)
    expect(done).toEqual(["s"])
    wait(5_000)
    expect(done).toEqual(["s"])
  })

  test("another key right after the second press drops it", async () => {
    const { press, wait, done, asks } = await keys()
    wait(1_000)
    press("s")
    wait(300)
    press("s")
    wait(100)
    press("x")
    expect(asks()).toBeUndefined()
    wait(5_000)
    expect(done).toEqual([])
  })

  test.each(["pass", "less", "passes", "sell"])("%s typed fast does nothing", async (word) => {
    for (const every of [60, 100, 140]) {
      const { type, wait, done } = await keys()
      wait(1_000)
      type(word, every)
      wait(5_000)
      expect(done).toEqual([])
      setup!.renderer.destroy()
    }
  })

  test("right after typing or an arrow two quick presses count: only letters make a word", async () => {
    const { type, enter, down, press, wait, done } = await keys()
    wait(1_000)
    type("hold", 100)
    enter()
    wait(100)
    enter()
    wait(150)
    expect(done).toEqual(["return"])
    wait(1_000)
    down()
    wait(100)
    press("s")
    wait(100)
    press("s")
    wait(150)
    expect(done).toEqual(["return", "s"])
  })

  test("a letter right after another one asks; pressed again after a moment it is done", async () => {
    const { press, wait, done, asks } = await keys()
    wait(1_000)
    press("l")
    wait(100)
    press("s")
    expect(asks()).toBe("s")
    wait(400)
    press("s")
    wait(150)
    expect(done).toEqual(["s"])
  })
})
