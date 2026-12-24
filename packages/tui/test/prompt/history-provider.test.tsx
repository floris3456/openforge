/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { createEffect } from "solid-js"
import { TuiPathsProvider } from "../../src/context/runtime"
import { PromptHistoryProvider, usePromptHistory } from "../../src/prompt/history"
import { PromptStashProvider, usePromptStash } from "../../src/prompt/stash"
import { tmpdir } from "../fixture/fixture"

const entry = { text: "", files: [], agents: [], pasted: [] }

async function renderStash(state: string) {
  const ready = Promise.withResolvers<ReturnType<typeof usePromptStash>>()
  const visible = Promise.withResolvers<void>()
  function Consumer() {
    const stash = usePromptStash()
    ready.resolve(stash)
    createEffect(() => {
      if (stash.list().length) visible.resolve()
    })
    return <box />
  }
  const app = await testRender(
    () => (
      <TuiPathsProvider value={{ cwd: state, home: state, state, worktree: state }}>
        <PromptStashProvider>
          <Consumer />
        </PromptStashProvider>
      </TuiPathsProvider>
    ),
    { width: 80, height: 24 },
  )
  const stash = await ready.promise
  await stash.loaded
  return { ...stash, visible: visible.promise, [Symbol.asyncDispose]: async () => app.renderer.destroy() }
}

test("popping in one terminal keeps the other terminal's stashed prompt", async () => {
  await using tmp = await tmpdir()
  await using a = await renderStash(tmp.path)
  await using b = await renderStash(tmp.path)
  await a.push({ prompt: { ...entry, text: "alpha" } })
  await b.visible
  expect(b.list()[0]?.prompt.text).toBe("alpha")
  await b.push({ prompt: { ...entry, text: "beta" } })
  expect((await b.pop())?.prompt.text).toBe("beta")
  expect(b.list().map((item) => item.prompt.text)).toEqual(["alpha"])
  await using reopened = await renderStash(tmp.path)
  expect(reopened.list().map((item) => item.prompt.text)).toEqual(["alpha"])
})

test("concurrent stash edits cannot remove another terminal's selection", async () => {
  await using tmp = await tmpdir()
  await using a = await renderStash(tmp.path)
  await using b = await renderStash(tmp.path)
  await Promise.all([a.push({ prompt: { ...entry, text: "one" } }), b.push({ prompt: { ...entry, text: "two" } })])

  await using other = await renderStash(tmp.path)
  const [first, second] = other.list()
  expect(
    other
      .list()
      .map((item) => item.prompt.text)
      .sort(),
  ).toEqual(["one", "two"])
  if (!first) throw new Error("Expected a stashed prompt")
  expect(await a.remove(first)).toEqual(first)
  expect(await b.remove(first)).toBeUndefined()
  expect(await b.pop()).toEqual(second)
})

test("down rejects at the newest history item with an empty prompt", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "previous", files: [], agents: [], pasted: [] })

    expect(setup.history.move(1, "")).toBeUndefined()
    expect(setup.history.move(-1, "")?.text).toBe("previous")
    expect(setup.history.move(1, "previous")?.text).toBe("")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("shares prompt history across sessions and the home composer", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "a-one", files: [], agents: [], pasted: [] })
    setup.history.append({ text: "b-one", files: [], agents: [], pasted: [] })
    setup.history.append({ text: "a-two", files: [], agents: [], pasted: [] })

    expect(setup.history.move(-1, "")?.text).toBe("a-two")
    expect(setup.history.move(-1, "a-two")?.text).toBe("b-one")
    expect(setup.history.move(-1, "b-one")?.text).toBe("a-one")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("keeps legacy unscoped history on the home composer", async () => {
  await using tmp = await tmpdir()
  const legacy = JSON.stringify({ text: "legacy", files: [], agents: [], pasted: [] }) + "\n"
  const setup = await renderHistory(tmp.path, legacy)
  try {
    expect((await waitForHistory(setup.history))?.text).toBe("legacy")

    expect(setup.history.move(1, "legacy")?.text).toBe("")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("reset clears browsing position and live draft, and move returns a deep copy", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({
      text: "[Pasted ~3 lines] ",
      files: [],
      agents: [],
      pasted: [{ text: "a\nb\nc", source: { start: 0, end: 17, text: "[Pasted ~3 lines]" } }],
    })

    const recalled = setup.history.move(-1, "unsent draft")
    expect(recalled?.text).toBe("[Pasted ~3 lines] ")
    recalled!.pasted[0]!.source.start = 99
    recalled!.pasted.push({ text: "extra", source: { start: 0, end: 5, text: "extra" } })

    setup.history.reset()
    expect(setup.history.move(1, "")).toBeUndefined()

    const again = setup.history.move(-1, "fresh draft")
    expect(again?.pasted).toEqual([{ text: "a\nb\nc", source: { start: 0, end: 17, text: "[Pasted ~3 lines]" } }])
    expect(setup.history.move(1, "[Pasted ~3 lines] ")?.text).toBe("fresh draft")
  } finally {
    setup.app.renderer.destroy()
  }
})

async function renderHistory(root: string, persisted?: string) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  if (persisted) await Bun.write(path.join(state, "prompt-history.jsonl"), persisted)
  let history: ReturnType<typeof usePromptHistory>

  function Consumer() {
    history = usePromptHistory()
    return <box />
  }

  const app = await testRender(() => (
    <TuiPathsProvider value={{ cwd: root, home: root, state, worktree: root }}>
      <PromptHistoryProvider>
        <Consumer />
      </PromptHistoryProvider>
    </TuiPathsProvider>
  ))
  await app.renderOnce()
  return { app, history: history! }
}

async function waitForHistory(history: ReturnType<typeof usePromptHistory>) {
  for (const _ of Array.from({ length: 100 })) {
    const item = history.move(-1, "")
    if (item) return item
    await Bun.sleep(1)
  }
}
