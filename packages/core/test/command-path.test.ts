import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { CommandPath } from "@opencode/core/shell/command-path"
import { Directory, Document, Info, type Entry } from "@opencode/schema/config"
import { AbsolutePath } from "@opencode/core/schema"
import { git, initGit } from "./fixture/git"
import { tmpdir } from "./fixture/tmpdir"

// The workspace's spec `docs/specs/command-path.md`: which folders of a project come first on the PATH of its agents'
// commands, and which copy of them.

const config = (file: string | undefined, command_path?: string[]): Entry =>
  new Document({
    type: "document",
    ...(file ? { path: AbsolutePath.make(file) } : {}),
    info: new Info(command_path ? { command_path } : {}),
  })

const chat = { directory: "/work/project/packages/app", project: { directory: "/work/project" } }

describe("CommandPath.named", () => {
  test("nothing without the setting", () => {
    expect(CommandPath.named([], chat)).toBeUndefined()
    expect(CommandPath.named([config("/work/project/opencode.json")], chat)).toBeUndefined()
  })

  test("the nearest config that has it decides, an empty list too", () => {
    const outer = config("/work/opencode.json", ["outer"])
    const inner = config("/work/project/.opencode/opencode.jsonc", ["bin", "tools/bin"])
    expect(CommandPath.named([outer, inner, config("/work/project/packages/opencode.json")], chat)).toEqual({
      base: "/work/project",
      folders: ["bin", "tools/bin"],
      refused: [],
    })
    expect(CommandPath.named([outer, config("/work/project/opencode.json", [])], chat)).toBeUndefined()
  })

  test("is relative to the folder its config is for, and to the project when that isn't above the chat", () => {
    const base = (entry: Entry) => CommandPath.named([entry], chat)?.base
    expect(base(config("/work/.opencode/opencode.json", ["bin"]))).toBe("/work")
    expect(base(config("/work/project/packages/opencode.json", ["bin"]))).toBe("/work/project/packages")
    expect(base(config("/home/me/.config/openforge/opencode.json", ["bin"]))).toBe("/work/project")
    expect(base(config("/home/me/.config/openforge/project/abc/opencode.json", ["bin"]))).toBe("/work/project")
    expect(base(config("/work/project-two/opencode.json", ["bin"]))).toBe("/work/project")
    expect(base(config(undefined, ["bin"]))).toBe("/work/project")
  })

  test("refuses a path that is absolute, leaves the project, is empty or can't stand on a PATH, and keeps the rest", () => {
    const bad = ["/usr/evil", "../bin", "tools/../../bin", "..", "", `a${path.delimiter}b`]
    const file = "/work/project/opencode.json"
    expect(CommandPath.named([config(file, [...bad, "bin", "./tools/", "a/../b", "..bin"])], chat)).toEqual({
      base: "/work/project",
      folders: ["bin", "tools", "b", "..bin"],
      refused: bad,
    })
    expect(CommandPath.named([config(file, bad)], chat)).toEqual({ base: "/work/project", folders: [], refused: bad })
  })

  test("folders of configs without a file of settings count for nothing", () => {
    const directory = new Directory({ type: "directory", path: AbsolutePath.make("/work/project/.opencode") })
    expect(CommandPath.named([config("/work/project/opencode.json", ["bin"]), directory], chat)?.folders).toEqual([
      "bin",
    ])
  })
})

describe("CommandPath.resolve", () => {
  /** A project with `bin`, a worktree of it, and another repository inside it with a worktree and a `bin` of its own. */
  const project = async (root: string) => {
    const main = path.join(root, "main")
    await initGit(main)
    fs.mkdirSync(path.join(main, "bin"))
    fs.writeFileSync(path.join(main, "bin", "tool"), "main\n")
    fs.mkdirSync(path.join(main, "packages", "app", "tools"), { recursive: true })
    fs.writeFileSync(path.join(main, "packages", "app", "tools", "t"), "")
    await git(main, "add", ".")
    await git(main, "commit", "-m", "first")
    await git(main, "worktree", "add", "-q", "-b", "side", path.join(main, "worktrees", "side"))
    const other = path.join(main, "repos", "other")
    await initGit(other)
    fs.mkdirSync(path.join(other, "bin"))
    await git(other, "commit", "--allow-empty", "-m", "first")
    await git(other, "worktree", "add", "-q", "-b", "task", path.join(main, "worktrees", "task", "other"))
    return main
  }

  test("the project's folder, and in a worktree of the project the worktree's own", async () => {
    await using tmp = await tmpdir()
    const main = await project(tmp.path)
    const side = path.join(main, "worktrees", "side")
    const at = (cwd: string, base = main) => CommandPath.resolve({ base, folders: ["bin"], cwd })
    expect(at(main)).toEqual([path.join(main, "bin")])
    expect(at(path.join(main, "packages", "app"))).toEqual([path.join(main, "bin")])
    expect(at(side)).toEqual([path.join(side, "bin")])
    expect(at(path.join(side, "packages"))).toEqual([path.join(side, "bin")])
    // And the other way round: a chat whose project is the worktree, a command in the main checkout.
    expect(at(main, side)).toEqual([path.join(main, "bin")])
    // The worktree has none: the project's.
    fs.rmSync(path.join(side, "bin"), { recursive: true })
    expect(at(side)).toEqual([path.join(main, "bin")])
  })

  test("in another repository, its worktrees and outside any, the project's, never one that lies there", async () => {
    await using tmp = await tmpdir()
    const main = await project(tmp.path)
    for (const cwd of ["repos/other", "worktrees/task/other"].map((folder) => path.join(main, folder)))
      expect(CommandPath.resolve({ base: main, folders: ["bin"], cwd })).toEqual([path.join(main, "bin")])
    const elsewhere = path.join(tmp.path, "elsewhere", "bin")
    fs.mkdirSync(elsewhere, { recursive: true })
    expect(CommandPath.resolve({ base: main, folders: ["bin"], cwd: path.dirname(elsewhere) })).toEqual([
      path.join(main, "bin"),
    ])
  })

  test("a config inside the project keeps its place in the worktree", async () => {
    await using tmp = await tmpdir()
    const main = await project(tmp.path)
    const side = path.join(main, "worktrees", "side")
    expect(CommandPath.resolve({ base: path.join(main, "packages", "app"), folders: ["tools"], cwd: side })).toEqual([
      path.join(side, "packages", "app", "tools"),
    ])
  })

  test("passes over a folder that isn't there or is a file, in the order named, and follows a link", async () => {
    await using tmp = await tmpdir()
    fs.writeFileSync(path.join(tmp.path, "file"), "")
    fs.mkdirSync(path.join(tmp.path, "b"))
    fs.symlinkSync(path.join(tmp.path, "b"), path.join(tmp.path, "a"))
    const folders = ["gone", "file", "b", "a"]
    expect(CommandPath.resolve({ base: tmp.path, folders, cwd: tmp.path })).toEqual([
      path.join(tmp.path, "b"),
      path.join(tmp.path, "a"),
    ])
    expect(CommandPath.resolve({ base: tmp.path, folders, cwd: path.join(tmp.path, "nowhere") })).toHaveLength(2)
  })

  test("without a base, only the checkout the command runs in", async () => {
    await using tmp = await tmpdir()
    const main = await project(tmp.path)
    const cwd = path.join(main, "packages")
    expect(CommandPath.resolve({ within: "", folders: ["bin"], cwd })).toEqual([path.join(main, "bin")])
    expect(CommandPath.resolve({ within: "packages/app", folders: ["tools"], cwd })).toEqual([
      path.join(main, "packages", "app", "tools"),
    ])
    expect(CommandPath.resolve({ within: "", folders: ["bin"], cwd: tmp.path })).toEqual([])
  })
})

describe("CommandPath.first", () => {
  test("puts the folders before the rest of the PATH, in order, and leaves an environment without one alone", () => {
    const PATH = ["/usr/bin", "/bin"].join(path.delimiter)
    expect(CommandPath.first({ PATH, HOME: "/" }, ["/p/a", "/p/b"])).toEqual({
      PATH: ["/p/a", "/p/b", "/usr/bin", "/bin"].join(path.delimiter),
      HOME: "/",
    })
    const env = { PATH }
    expect(CommandPath.first(env, [])).toBe(env)
    expect(CommandPath.first({ HOME: "/" }, ["/p/a"])).toEqual({ HOME: "/" })
  })
})
