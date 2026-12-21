import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PacerInstall } from "@opencode/core/pacer/install"

/** A data folder of its own under the test's temporary folder. */
const folder = (root: string, name: string) => path.join(root, name, ".local", "share", "openforge")

describe("PacerInstall", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pacer-install-"))

  test("a home makes its id once and keeps it, with the folder and machine it was made for", () => {
    const data = folder(root, "kept")
    const id = PacerInstall.load(data, "machine-1")
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(PacerInstall.load(data, "machine-1")).toBe(id)
    expect(JSON.parse(fs.readFileSync(path.join(data, PacerInstall.FILE), "utf8"))).toEqual({
      id,
      data,
      machine: "machine-1",
    })
  })

  test("a home copied to another folder makes an id of its own, and the first home keeps its own", () => {
    const first = folder(root, "first")
    const id = PacerInstall.load(first, "machine-1")
    const copy = folder(root, "copy")
    fs.cpSync(first, copy, { recursive: true })
    const copied = PacerInstall.load(copy, "machine-1")
    expect(copied).not.toBe(id)
    expect(PacerInstall.load(copy, "machine-1")).toBe(copied)
    expect(PacerInstall.load(first, "machine-1")).toBe(id)
  })

  test("a home copied to another machine at the same folder makes an id of its own", () => {
    const data = folder(root, "moved")
    const id = PacerInstall.load(data, "machine-1")
    const there = PacerInstall.load(data, "machine-2")
    expect(there).not.toBe(id)
    expect(PacerInstall.load(data, "machine-2")).toBe(there)
  })

  test("a file that can't be read gives a new id, kept from then on", () => {
    const data = folder(root, "broken")
    fs.mkdirSync(data, { recursive: true })
    fs.writeFileSync(path.join(data, PacerInstall.FILE), "{not json")
    const id = PacerInstall.load(data, "machine-1")
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(PacerInstall.load(data, "machine-1")).toBe(id)
  })

  test("this machine has a name", () => {
    expect(PacerInstall.machine().length).toBeGreaterThan(0)
  })
})
