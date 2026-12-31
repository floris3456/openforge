import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { BoxRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { AGAIN_MS, createFront } from "../src/attention-front"

// One sound per reply (the workspace's task fjc9tkekv053): when the person counts as being at the PC.

beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }))
afterEach(() => jest.useRealTimers())

async function setup(awayMs = 60_000) {
  const terminal = await createTestRenderer({ width: 10, height: 4, useMouse: true })
  const said: boolean[] = []
  const front = createFront({ renderer: terminal.renderer, say: (front) => said.push(front), awayMs: () => awayMs })
  return { ...terminal, said, front }
}

test("they are from the first use on, said again at most every ten seconds, until long enough after the last", async () => {
  const { renderer, said, front } = await setup()
  front.again()
  expect(said).toEqual([])
  renderer.keyInput.emit("keypress", {} as never)
  renderer.keyInput.emit("keypress", {} as never)
  expect(said).toEqual([true])
  jest.advanceTimersByTime(AGAIN_MS)
  expect(said).toEqual([true])
  renderer.emit("blur")
  expect(said).toEqual([true, true])
  jest.advanceTimersByTime(59_999)
  expect(said).toEqual([true, true])
  jest.advanceTimersByTime(1)
  expect(said).toEqual([true, true, false])
  // Gone: a new stream isn't told that they are here, and the next use says so at once.
  front.again()
  renderer.emit("focus")
  expect(said).toEqual([true, true, false, true])
  front.again()
  expect(said).toHaveLength(5)
  front.dispose()
  jest.advanceTimersByTime(600_000)
  expect(said).toHaveLength(5)
  renderer.destroy()
})

test("a new stream hears when they used it last, not that they use it now", async () => {
  const terminal = await createTestRenderer({ width: 10, height: 4 })
  const ages: (number | undefined)[] = []
  const front = createFront({
    renderer: terminal.renderer,
    say: (_front, ago) => ages.push(ago),
    awayMs: () => 60_000,
  })
  terminal.renderer.keyInput.emit("keypress", {} as never)
  jest.advanceTimersByTime(30_000)
  front.again()
  expect(ages).toEqual([0, 30_000])
  front.dispose()
  terminal.renderer.destroy()
})

test("the mouse counts as use", async () => {
  const { renderer, said, front, mockMouse, renderOnce } = await setup()
  renderer.root.add(new BoxRenderable(renderer, { width: "100%", height: "100%" }))
  await renderOnce()
  await mockMouse.moveTo(2, 2)
  expect(said).toEqual([true])
  front.dispose()
  renderer.destroy()
})
