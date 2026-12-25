import { expect, test } from "bun:test"
import { RESTING, transitionPlace, type PlaceEffect, type PlaceEvent, type PlaceState } from "./place-machine"

const place = { key: "row", block: 3, offset: 12 }

const found: PlaceEvent = { type: "sampled", sample: { type: "found", off: 0 } }

const pending: PlaceEvent = { type: "sampled", sample: { type: "pending", off: 0 } }

const missing: PlaceEvent = { type: "sampled", sample: { type: "missing" } }

function run(...events: readonly PlaceEvent[]) {
  return events.reduce<{ state: PlaceState; effects: readonly PlaceEffect["type"][] }>(
    (at, event) => {
      const next = transitionPlace(at.state, event)

      return { state: next.state, effects: [...at.effects, ...next.effects.map((effect) => effect.type)] }
    },
    { state: RESTING, effects: [] },
  )
}

const opened: PlaceEvent = { type: "opened", place }

test("a chat without a place is left as it opens", () => {
  expect(run({ type: "opened", place: undefined }, found)).toEqual({ state: RESTING, effects: [] })
})

test("the end never takes the view back while it returns", () => {
  const ways: readonly PlaceEvent[] = [
    missing,
    { type: "sampled", sample: { type: "found", off: -400 } },
    found,
    pending,
  ]

  ways.forEach((event) => {
    const state = run(opened).state
    expect(transitionPlace(state, event).effects[0]).toEqual({ type: "detach" })
  })
})

test("a row that is not drawn yet is looked for further up, unseen", () => {
  const way = run(opened, missing, missing)
  expect(way.effects.filter((effect) => effect === "page.up")).toHaveLength(2)
  expect(way.effects).not.toContain("show")
})

test("the view is shown once the place holds, and left alone after some more frames", () => {
  const moved: PlaceEvent = { type: "sampled", sample: { type: "found", off: 60 } }
  expect(run(opened, moved, found).effects).not.toContain("show")
  expect(run(opened, moved, found, found).effects.at(-2)).toBe("show")

  const way = run(opened, moved, ...Array.from({ length: 8 }, () => found))
  expect(way.state).toBe(RESTING)
  expect(way.effects.filter((effect) => effect === "show")).toHaveLength(1)
})

test("a reply that is still being written is shown and held in place", () => {
  const way = run(opened, ...Array.from({ length: 30 }, () => pending))
  expect(way.state.type).toBe("returning")
  expect(way.effects).toContain("show")
})

test("a late change of height above the place is made good", () => {
  const way = run(opened, pending, pending, pending, { type: "sampled", sample: { type: "pending", off: 66 } })
  expect(way.effects.slice(-3)).toEqual(["detach", "scroll", "sample"])
})

test("time runs out: a place found stays, a row that is gone gives way to the end", () => {
  expect(run(opened, pending, { type: "timeout" }).effects.at(-1)).toBe("show")
  expect(run(opened, missing, { type: "timeout" }).effects.slice(-2)).toEqual(["show", "to.end"])
})

test("a finger or another chat ends it at once, visible", () => {
  const ends: readonly PlaceEvent[] = [{ type: "touched" }, { type: "left" }]

  ends.forEach((event) => {
    const way = run(opened, missing, event)
    expect(way.state).toBe(RESTING)
    expect(way.effects.at(-1)).toBe("show")
  })
})
