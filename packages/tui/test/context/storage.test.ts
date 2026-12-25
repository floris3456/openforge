import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "fs"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import path from "path"
import { Flock } from "@opencode/util/flock"
import { createStorage } from "../../src/context/storage"

afterEach(() => {
  spyOn(fs, "watch").mockRestore()
  spyOn(Flock, "withLock").mockRestore()
})

test("createStorage degrades gracefully when fs.watch throws (e.g. ENOSPC)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-test-"))
  // fs.watch throws synchronously when inotify_add_watch fails (e.g. the watch
  // limit is exhausted). Simulate that scoped to this test only.
  spyOn(fs, "watch").mockImplementation(() => {
    throw Object.assign(new Error("ENOSPC: no space left on device, watch '/some/dir'"), { code: "ENOSPC" })
  })

  try {
    let result: ReturnType<typeof createStorage> | undefined
    expect(() => {
      result = createStorage(dir, "next")
    }).not.toThrow()

    // storage should still be usable even though the live-reload watcher failed to attach
    const [store, update] = result!.storage.store("kv", { initial: { count: 0 } })
    expect(store.count).toBe(0)
    await update((draft) => {
      draft.count = 1
    })
    expect(store.count).toBe(1)
    expect(() => result!.close()).not.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a store's writes in one process land in the order they were asked for, without waiting on their own lock", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-test-"))
  const waits: string[] = []
  const withLock = Flock.withLock
  spyOn(Flock, "withLock").mockImplementation((key, fn, input) =>
    withLock(key, fn, { ...input, onWait: (event) => void waits.push(event.key) }),
  )
  const created = createStorage(dir, "next")

  try {
    const [store, update] = created.storage.store("kv", { initial: { order: [] as number[] } })
    const failed = update(() => {
      throw new Error("this one fails")
    })
    const writes = Array.from({ length: 8 }, (_, index) =>
      update((draft) => {
        draft.order.push(index)
      }),
    )
    await expect(failed).rejects.toThrow("this one fails")
    await Promise.all(writes)
    expect(store.order).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(waits).toEqual([])
  } finally {
    created.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an immediate store shows its changes before they are written, over whatever the file holds, and drops one that fails", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "storage-test-"))
  const created = createStorage(dir, "next")
  const other = createStorage(dir, "next")

  try {
    const options = { initial: { order: [] as string[] }, immediate: true }
    const [store, update] = created.storage.store("kv", options)
    const [, updateOther] = other.storage.store("kv", options)
    await updateOther((draft) => void draft.order.push("other"))
    const first = update((draft) => void draft.order.push("first"))
    expect(store.order.at(-1)).toBe("first")
    const failed = update((draft) => {
      draft.order.push("fails")
      if (draft.order.includes("other")) throw new Error("this one fails")
    })
    const last = update((draft) => void draft.order.push("last"))
    expect(store.order.at(-1)).toBe("last")
    await expect(failed).rejects.toThrow("this one fails")
    await Promise.all([first, last])
    expect(store.order).toEqual(["other", "first", "last"])
  } finally {
    created.close()
    other.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
