import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { FolderID } from "@opencode/core/filesystem/folder-id"
import { tmpdir } from "../fixture/tmpdir"

describe("which folder stands at a path", () => {
  test("on Linux a new one that got the number of the one just deleted is another", () => {
    // As ext4 gives them; the tests' own folders are often on a file system that counts on.
    const first = { dev: 2_049n, ino: 11n, birthtimeNs: 1_000n }
    expect(FolderID.of({ ...first, birthtimeNs: 2_000n }, "linux")).not.toBe(FolderID.of(first, "linux"))
    expect(FolderID.of({ ...first }, "linux")).toBe(FolderID.of(first, "linux"))
  })

  test.each(["darwin", "win32"] as const)("on %s its number alone tells, whatever its creation time", (platform) => {
    // On a Mac an old date moves the creation time back with it.
    const first = { dev: 2_049n, ino: 11n, birthtimeNs: 2_000n }
    expect(FolderID.of({ ...first, birthtimeNs: 1_000n }, platform)).toBe(FolderID.of(first, platform))
    expect(FolderID.of({ ...first, ino: 12n }, platform)).not.toBe(FolderID.of(first, platform))
  })

  test("where no creation time is known, its number alone tells", () => {
    const unknown = { dev: 2_049n, ino: 11n, birthtimeNs: 0n }
    expect(FolderID.of({ ...unknown }, "linux")).toBe(FolderID.of(unknown, "linux"))
    expect(FolderID.of({ ...unknown, ino: 12n }, "linux")).not.toBe(FolderID.of(unknown, "linux"))
  })

  test("stays the same through changes in it, and changes when it is made again", async () => {
    await using tmp = await tmpdir()
    const folder = path.join(tmp.path, "folder")
    expect(FolderID.at(folder)).toBeUndefined()
    fs.mkdirSync(folder)
    const first = FolderID.at(folder)
    expect(first).toBeString()
    await Bun.sleep(20)
    fs.writeFileSync(path.join(folder, "a"), "")
    fs.chmodSync(folder, 0o700)
    fs.utimesSync(folder, 1, 1)
    expect(FolderID.at(folder)).toBe(first)
    fs.rmSync(folder, { recursive: true })
    fs.mkdirSync(folder)
    expect(FolderID.at(folder)).not.toBe(first)
  })
})
