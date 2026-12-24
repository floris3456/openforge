import { afterEach, beforeEach, mock } from "bun:test"
import { NativeError, NativeStatus, OptimizedBuffer } from "@opentui/core"
import { stashedDrafts, takeDraft } from "../src/component/prompt/draft-stash"
import { closeLeft, endWaits, keepShared, patient } from "./fixture/renderer"

// openforge: every test gets its renderer from here, by OpenTUI's own `createTestRenderer` and `testRender`, with waits that
// last as long as they need (`patient`). OpenTUI has no setting for it.
const testing = await import("@opentui/core/testing")
const create = testing.createTestRenderer
mock.module("@opentui/core/testing", () => ({
  ...testing,
  createTestRenderer: async (options: Parameters<typeof create>[0]) => patient(await create(options)),
}))
afterEach(async () => {
  endWaits()
  await closeLeft()
})

beforeEach(keepShared)

// openforge: the process keeps each chat's unsent draft (draft-stash), and the next app with that chat's ID, in another
// test or file, had it typed in its composer.
beforeEach(() => {
  for (const draft of stashedDrafts()) takeDraft(draft.sessionID)
})

// Tests set feature flags through the TUI config; a developer's OPENCODE_FLAGS, such as `all`, would override them.
delete process.env.OPENCODE_FLAGS

// Workaround: OpenTUI's test renderer can read a frame while the native writer is still flushing
// output, which throws OutputBusy until the event loop runs. Frame reads poll, so fall back to the
// last frame read from the buffer. Remove once captureCharFrame waits for output idle upstream.
const frames = new WeakMap<OptimizedBuffer, Uint8Array>()
const getRealCharBytes = OptimizedBuffer.prototype.getRealCharBytes
OptimizedBuffer.prototype.getRealCharBytes = function (addLineBreaks) {
  try {
    const bytes = getRealCharBytes.call(this, addLineBreaks)
    frames.set(this, bytes)
    return bytes
  } catch (error) {
    if (!(error instanceof NativeError) || error.status !== NativeStatus.OutputBusy) throw error
    return frames.get(this) ?? new Uint8Array()
  }
}
