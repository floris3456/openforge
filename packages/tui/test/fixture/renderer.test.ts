import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import { TextRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"

// openforge: OpenTUI's waits gave up after 20 frames, however little of its work a busy machine had done by then (0.0.161's
// suites: "Timed out waiting for frame predicate after 20 passes" on a blank frame, 815 ms into a test).

const makes = {
  createTestRenderer: () => createTestRenderer({ width: 40, height: 4 }),
  testRender: () => testRender(() => null, { width: 40, height: 4 }),
}

test.each(["createTestRenderer", "testRender"] as const)(
  "%s: a wait lasts until what it waits for is there, however many frames that takes",
  async (name) => {
    await using setup = await makes[name]()
    const state = { frames: 0, idle: false }
    setup.renderer.on("frame", () => {
      if (++state.frames !== 45) return
      setup.renderer.root.add(new TextRenderable(setup.renderer, { content: "the late answer" }))
    })
    setup.renderer.start()
    expect(await setup.waitForFrame((frame) => frame.includes("the late answer"))).toContain("the late answer")
    await setup.waitFor(() => state.frames > 90)
  },
)

test("a wait for a renderer to come to rest lasts as long as it draws", async () => {
  await using setup = await createTestRenderer({ width: 40, height: 4 })
  const text = new TextRenderable(setup.renderer, { content: "0" })
  setup.renderer.root.add(text)
  const state = { frames: 0 }
  setup.renderer.on("frame", () => {
    if (++state.frames < 45) text.content = String(state.frames)
  })
  setup.renderer.start()
  await setup.waitForVisualIdle()
  expect(state.frames).toBeGreaterThanOrEqual(45)
})

test("a wait that nothing can end any more fails at once and shows the last frame", async () => {
  await using setup = await createTestRenderer({ width: 40, height: 4 })
  setup.renderer.root.add(new TextRenderable(setup.renderer, { content: "the last words" }))
  await setup.renderOnce()
  await expect(setup.waitForFrame((frame) => frame.includes("never"))).rejects.toThrow(
    /^Nothing can end the wait for frame predicate any more[^]*the last words/,
  )
  setup.renderer.start()
  const wait = setup.waitForFrame((frame) => frame.includes("never"))
  setTimeout(() => setup.renderer.destroy(), 50)
  await expect(wait).rejects.toThrow(/^Nothing can end the wait for frame predicate any more[^]*the last words/)
})

const left = { open: undefined as Awaited<ReturnType<typeof createTestRenderer>>["renderer"] | undefined }

test("a test may end with its renderer open, as one that fails before it holds what it has to close", async () => {
  left.open = (await createTestRenderer({ width: 40, height: 4 })).renderer
  expect(left.open.isDestroyed).toBe(false)
})

test("it is closed before the next test", () => {
  expect(left.open?.isDestroyed).toBe(true)
})

const shared = await createTestRenderer({ width: 40, height: 4 })
afterAll(() => shared.renderer.destroy())

test.each([1, 2])("a renderer made outside a test stays open for each of them (%i)", () => {
  expect(shared.renderer.isDestroyed).toBe(false)
})

test("a wait still going at its test's time limit ends there and shows the last frame", async () => {
  const child = Bun.spawn([process.execPath, "test", "./test/fixture/endless-wait.ts"], {
    cwd: path.join(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = out + error
  expect(output).toContain("the last words")
  expect(output).toContain("cleaned up")
  expect(output).toContain(" 1 pass")
  expect(output).toContain(" 1 fail")
  expect(code).toBe(1)
})
