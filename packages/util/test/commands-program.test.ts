import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { CommandsProgram } from "../src/commands-program.js"

let root = ""
let program = ""
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "commands-program-")))
  program = release("0.0.2")
  fs.mkdirSync(path.join(root, "bin"))
  fs.symlinkSync(path.join("releases", "0.0.2"), path.join(root, "current"))
  fs.symlinkSync(path.join(root, "current", "openforge"), path.join(root, "bin", "openforge"))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const release = (version: string) => {
  const file = path.join(root, "releases", version, "openforge")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 })
  return file
}
const own = (version: string) => path.join(root, "releases", version, "commands", "openforge")

const clones = (() => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "commands-program-clones-"))
  try {
    fs.writeFileSync(path.join(folder, "a"), "a")
    fs.copyFileSync(path.join(folder, "a"), path.join(folder, "b"), fs.constants.COPYFILE_FICLONE_FORCE)
    return process.platform === "linux"
  } catch {
    return false
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
})()

describe("the commands' own file of a release's program", () => {
  const at = () => CommandsProgram.place(program, "linux")!

  test.skipIf(!clones)("is a file of its own, made once and again for another build", async () => {
    expect(at()).toEqual({ file: own("0.0.2"), program })
    expect(CommandsProgram.ready(at())).toBe(false)
    expect(await CommandsProgram.make(at())).toBe(true)
    expect(CommandsProgram.ready(at())).toBe(true)
    const made = fs.statSync(own("0.0.2"))
    expect(made.ino).not.toBe(fs.statSync(program).ino)
    expect(Bun.spawnSync([own("0.0.2")]).stdout.toString()).toBe("0.0.2\n")

    expect(await CommandsProgram.make(at())).toBe(true)
    expect(fs.statSync(own("0.0.2")).ino).toBe(made.ino)

    fs.writeFileSync(program, "#!/bin/sh\necho another\n")
    expect(CommandsProgram.ready(at())).toBe(false)
    expect(await CommandsProgram.make(at())).toBe(true)
    expect(Bun.spawnSync([own("0.0.2")]).stdout.toString()).toBe("another\n")
    expect(fs.readdirSync(path.dirname(own("0.0.2")))).toEqual(["openforge"])
  })

  test("holds nothing up while the copy takes long, and isn't ready before it is whole", async () => {
    const copied = Promise.withResolvers<void>()
    const copy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to) => {
      fs.writeFileSync(to as string, "half")
      await copied.promise
      fs.copyFileSync(from as string, to as string)
    })
    try {
      const making = CommandsProgram.make(at())
      while (!copy.mock.calls.length) await Bun.sleep(1)
      expect(CommandsProgram.ready(at())).toBe(false)
      expect(fs.existsSync(own("0.0.2"))).toBe(false)
      copied.resolve()
      expect(await making).toBe(true)
      expect(CommandsProgram.ready(at())).toBe(true)
    } finally {
      copy.mockRestore()
    }
  })

  test("a copy that fails leaves nothing behind", async () => {
    const copy = spyOn(fs.promises, "copyFile").mockImplementation(async (_, to) => {
      fs.writeFileSync(to as string, "half")
      throw new Error("no clones here")
    })
    try {
      expect(await CommandsProgram.make(at())).toBe(false)
      expect(CommandsProgram.ready(at())).toBe(false)
      expect(fs.readdirSync(path.dirname(own("0.0.2")))).toEqual([])
    } finally {
      copy.mockRestore()
    }
  })

  test.skipIf(clones)("isn't made where files can't be cloned", async () => {
    expect(await CommandsProgram.make(at())).toBe(false)
    expect(fs.existsSync(own("0.0.2"))).toBe(false)
  })

  test("belongs to an installed release on Linux alone", () => {
    expect(CommandsProgram.place(path.join(root, "bin", "built"), "linux")).toBeUndefined()
    expect(CommandsProgram.place(program, "darwin")).toBeUndefined()
  })
})

describe("a command's PATH", () => {
  const search = (...folders: string[]) => folders.join(path.delimiter)
  const first = (PATH: string) => CommandsProgram.first({ PATH }, { file: own("0.0.2"), program }).PATH

  test("finds the own file where it found the program, by its links", () => {
    expect(first(search("/usr/bin", path.join(root, "bin")))).toBe(
      search(path.dirname(own("0.0.2")), "/usr/bin", path.join(root, "bin")),
    )
  })

  test("stays as it is with another openforge first, with none, or without an own file", () => {
    const other = path.join(root, "other")
    fs.mkdirSync(other)
    fs.writeFileSync(path.join(other, "openforge"), "")
    expect(first(search(other, path.join(root, "bin")))).toBe(search(other, path.join(root, "bin")))
    expect(first("/nowhere")).toBe("/nowhere")
    expect(CommandsProgram.first({ PATH: "/usr/bin" }, undefined)).toEqual({ PATH: "/usr/bin" })
    expect(CommandsProgram.first({ HOME: "/" }, { file: own("0.0.2"), program })).toEqual({ HOME: "/" })
  })

  test("drops the file of another release, which a service started from a chat may inherit", () => {
    release("0.0.1")
    fs.mkdirSync(path.dirname(own("0.0.1")))
    fs.copyFileSync(program, own("0.0.1"))
    expect(first(search(path.dirname(own("0.0.1")), path.join(root, "bin")))).toBe(
      search(path.dirname(own("0.0.2")), path.join(root, "bin")),
    )
  })
})

describe("at its start", () => {
  const started = (execPath: string, PATH: string) => {
    const process = { execPath, env: { PATH } as Record<string, string | undefined> }
    CommandsProgram.stand(process)
    return { execPath: process.execPath, PATH: process.env.PATH }
  }

  test("the commands' file stands for the program, and hands its folder on to nobody", () => {
    const PATH = [path.dirname(own("0.0.2")), path.dirname(own("0.0.1")), "/usr/bin"].join(path.delimiter)
    expect(started(own("0.0.2"), PATH)).toEqual({ execPath: program, PATH: "/usr/bin" })
    expect(started(program, PATH)).toEqual({ execPath: program, PATH: "/usr/bin" })
  })

  test("any other program is left alone, as is a folder of that name elsewhere", () => {
    expect(started("/opt/commands/openforge", "/opt/commands:/usr/bin")).toEqual({
      execPath: "/opt/commands/openforge",
      PATH: "/opt/commands:/usr/bin",
    })
  })
})
