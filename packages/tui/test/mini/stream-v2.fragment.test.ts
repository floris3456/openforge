import { expect, test } from "bun:test"
import { createFragmentReconciler, fragmentRef } from "../../src/mini/stream-v2.fragment"

// openforge (workspace task qjf58xqfnp2n): a message read while its text is written holds the text so far.
const text = fragmentRef("msg_a", "text", 0)
const added = (update: { readonly previous: string; readonly text: string } | undefined) =>
  update?.text.slice(update.previous.length)

test("after a read, a text's pieces show once, also when each says the same", () => {
  const fragments = createFragmentReconciler()
  fragments.project(text, "ha ha ", true)
  expect(added(fragments.delta(text, "ha ", 3))).toBeUndefined()
  expect(added(fragments.delta(text, "ha ha ", 3))).toBe("ha ")
  expect(added(fragments.delta(text, "ha ", 9))).toBe("ha ")
  expect(added(fragments.end(text, "ha ha ha ha !"))).toBe("!")
})

test("after a gap a text waits for its end, which brings all of it", () => {
  const fragments = createFragmentReconciler()
  expect(fragments.delta(text, "later", 6)).toBeUndefined()
  expect(added(fragments.end(text, "First later"))).toBe("First later")
})
