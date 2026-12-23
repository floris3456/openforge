import { expect, test } from "bun:test"
import { TextRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"

// Run by renderer.test.ts in a process of its own: a test whose wait never ends, and the one after it.
const state = { cleaned: false }

test("waits for what never comes", async () => {
  const setup = await createTestRenderer({ width: 40, height: 4 })
  try {
    setup.renderer.root.add(new TextRenderable(setup.renderer, { content: "the last words" }))
    setup.renderer.start()
    await setup.waitForFrame((frame) => frame.includes("never"))
  } finally {
    setup.renderer.destroy()
    state.cleaned = true
    console.log("cleaned up")
  }
}, 1_500)

test("the test after it finds it cleaned up", () => {
  expect(state.cleaned).toBe(true)
})
