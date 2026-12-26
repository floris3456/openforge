import { afterEach, expect, test } from "bun:test"
import { cp, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

// `bun run lint:changed` in scratch repositories that hold the repository's own rules. Its PATH holds git and nothing of
// Bun or Node: a pinned Bun comes without `bunx`, and a shell may have no Node.
const root = path.resolve(import.meta.dir, "../../..")
const script = path.join(root, "script/openforge/lint-changed.ts")
const cleanup: string[] = []

const restricted = `export const get = Reflect.get\n`
const limit = `import { test } from "bun:test"\n\ntest("waits", () => {}, 5000)\n`
const dialog = `[data-slot="dialog-container"] {\n  width: 10px;\n}\n`
const grey = `.menu {\n  color: #777777;\n}\n`
const state = `let count = 1\n\nexport { count }\n`
const assertion = (name: string) => `export const ${name} = JSON.parse("1") as number\n`

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

test("finds each rule's fault in the files a branch changed, committed or not, and none in the others", async () => {
  const repository = await create({
    "packages/core/src/old.ts": restricted,
    "packages/core/test/old.test.ts": limit,
    "packages/app/src/old.css": dialog,
    "services/site/src/old.css": grey,
    "packages/gui-plugins/src/old/index.ts": state,
    "packages/core/src/edited.ts": "export const edited = 1\n",
  })
  await repository.write({ "packages/core/src/committed.ts": restricted, "packages/app/src/new.css": dialog })
  await repository.commit("work")
  await repository.write({
    "packages/core/src/edited.ts": restricted,
    "packages/core/test/new file.test.ts": limit,
    "packages/gui-plugins/src/new/index.ts": state,
  })
  await repository.write({ "services/site/src/staged.css": grey })
  await repository.git("add", "services/site/src/staged.css")

  const result = await repository.lint()
  expect(result.output).toContain("packages/core/src/committed.ts:1")
  expect(result.output).toContain("packages/core/src/edited.ts:1")
  expect(result.output).toContain("packages/app/src/new.css:2")
  expect(result.output).toContain("packages/core/test/new file.test.ts:3")
  expect(result.output).toContain("packages/gui-plugins/src/new/index.ts:1")
  expect(result.output).toContain("services/site/src/staged.css:2")
  expect(result.output).not.toContain("old")
  expect(result.code).toBe(1)
})

test("passes on a clean change, and names what only the whole lint checks", async () => {
  const repository = await create({ "packages/core/src/old.ts": restricted })
  await repository.write({ "packages/core/src/new.ts": "export const one = 1\n", "notes.md": "Notes\n" })

  const result = await repository.lint()
  expect(result.output).toContain("0 problems in 2 changed files")
  expect(result.output).toContain("bun script/sdk-docs.ts")
  expect(result.output).not.toContain("check-greys")
  expect(result.code).toBe(0)
})

test("leaves what main got since the branch began out of it", async () => {
  const repository = await create({ "packages/core/src/old.ts": "export const old = 1\n" })
  await repository.git("switch", "-q", "main")
  await repository.write({ "packages/core/src/others.ts": restricted })
  await repository.commit("another's")
  await repository.git("switch", "-q", "work")
  expect((await repository.lint()).code).toBe(0)

  await repository.git("merge", "-q", "--no-edit", "main")
  const merged = await repository.lint()
  expect(merged.output).not.toContain("others.ts")
  expect(merged.code).toBe(0)
  expect((await repository.lint("HEAD~1")).output).toContain("others.ts")
})

test("fails on a warning in a line the branch wrote, not on an older one in the same file", async () => {
  const repository = await create({ "packages/app/src/values.ts": assertion("old") })
  await repository.write({ "packages/app/src/values.ts": assertion("old") + "\nexport const two = 2\n" })
  const older = await repository.lint()
  expect(older.output).toContain("1 older warning")
  expect(older.code).toBe(0)

  await repository.write({ "packages/app/src/values.ts": assertion("old") + "\n" + assertion("fresh") })
  const fresh = await repository.lint()
  expect(fresh.output).toContain("packages/app/src/values.ts:3")
  expect(fresh.output).not.toContain("packages/app/src/values.ts:1")
  expect(fresh.code).toBe(1)

  await repository.git("checkout", "-q", "--", ".")
  await repository.git("mv", "packages/app/src/values.ts", "packages/app/src/moved.ts")
  expect((await repository.lint()).code).toBe(0)
})

test("with --committed, as the pre-push hook asks, judges the commits alone", async () => {
  const repository = await create({ "packages/core/src/edited.ts": "export const edited = 1\n" })
  await repository.write({ "packages/core/src/edited.ts": restricted, "packages/core/src/untracked.ts": restricted })
  const beside = await repository.lint("--committed")
  expect(beside.output).toContain("no changed files")
  expect(beside.code).toBe(0)

  await repository.git("commit", "-q", "-m", "work", "packages/core/src/edited.ts")
  const committed = await repository.lint("--committed")
  expect(committed.output).toContain("packages/core/src/edited.ts:1")
  expect(committed.output).not.toContain("untracked.ts")
  expect(committed.code).toBe(1)
})

test("says that a changed rule needs the whole lint, and names a part it doesn't know", async () => {
  const repository = await create({})
  const manifest = await Bun.file(path.join(repository.directory, "package.json")).json()
  manifest.scripts.lint += " && bun script/new-check.ts"
  await repository.write({
    "package.json": JSON.stringify(manifest),
    "script/ast-grep/test-limit.yml": (await Bun.file(path.join(root, "script/ast-grep/test-limit.yml")).text()) + "\n",
  })

  const result = await repository.lint()
  expect(result.output).toContain("bun script/new-check.ts")
  expect(result.output).toContain("script/ast-grep/test-limit.yml")
  expect(result.code).toBe(0)
})

test("stops when a rule can't run, instead of passing", async () => {
  const repository = await create({})
  await repository.write({ ".oxlintrc.json": "{ broken", "packages/core/src/new.ts": "export const one = 1\n" })

  const result = await repository.lint()
  expect(result.output).toContain("oxlint")
  expect(result.code).not.toBe(0)
})

/** A repository with this one's rules and `files` on `main`, and the branch `work` checked out. */
async function create(files: Record<string, string>) {
  const directory = await mkdtemp(path.join(tmpdir(), "openforge-lint-changed-"))
  // Bun writes its cache into the home, which would count as a new file inside the repository.
  const home = await mkdtemp(path.join(tmpdir(), "openforge-lint-changed-home-"))
  cleanup.push(directory, home)

  for (const file of ["package.json", ".oxlintrc.json", "script/ast-grep", "script/oxlint", "script/check-greys.ts"])
    await cp(path.join(root, file), path.join(directory, file), { recursive: true })
  await symlink(path.join(root, "node_modules"), path.join(directory, "node_modules"))

  const env = {
    PATH: path.dirname(Bun.which("git")!),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  }
  const run = async (...command: string[]) => {
    const child = Bun.spawn(command, { cwd: directory, env, stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { output: stdout + stderr, code }
  }
  const git = async (...args: string[]) => {
    const result = await run("git", ...args)
    if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.output}`)
  }
  const write = async (contents: Record<string, string>) => {
    for (const [file, content] of Object.entries(contents)) await Bun.write(path.join(directory, file), content)
  }
  const commit = async (message: string) => {
    await git("add", "-A")
    await git("commit", "-q", "-m", message)
  }

  await write({ ".gitignore": "node_modules\n", ...files })
  await git("init", "-q", "-b", "main")
  await commit("base")
  await git("switch", "-q", "-c", "work")

  return { directory, git, write, commit, lint: (...args: string[]) => run(process.execPath, script, ...args) }
}
