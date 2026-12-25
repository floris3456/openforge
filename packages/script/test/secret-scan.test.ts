import { $ } from "bun"
import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

// The pre-push secret scan on scratch repositories, with the repository's own .gitleaks.toml. `git log -p` shows a
// merge commit no diff, so a token that only a merge's conflict resolution adds went out unscanned.
const script = path.resolve(import.meta.dir, "../../../script/secret-scan.sh")
const config = path.resolve(import.meta.dir, "../../../.gitleaks.toml")
// The hook stops without gitleaks, which CI and the release gate's cleared PATH don't have.
const gitleaks = Bun.which("gitleaks")
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

// The hook and the stand-in tools are POSIX shell scripts.
describe.skipIf(process.platform === "win32")("secret-scan.sh", () => {
  test.skipIf(!gitleaks)("stops a push whose merge commit alone adds a token, in its conflict resolution", async () => {
    const repository = await create()
    await repository.git(["switch", "-q", "-c", "side"])
    await repository.commit({ "config.txt": "name = side\n" }, "side")
    await repository.git(["switch", "-q", "main"])
    await repository.commit({ "config.txt": "name = main\n" }, "main")
    await repository.git(["merge", "-q", "side"]).nothrow()
    const merge = await repository.commit({ "config.txt": `name = resolved\ntoken = ${token()}\n` }, "merge side")

    const result = await scan(repository.directory, "refs/heads/main")
    expect(result.stderr).toContain("push stopped")
    expect(result.stdout).toContain(`Commit:      ${merge}`)
    expect(result.stdout).toContain("RuleID:      forge-github-token")
    expect(result.code).toBe(1)
  })

  test.skipIf(!gitleaks)("lets through a merge that only brings in what a remote already has", async () => {
    // Reading a merge against each of its parents would flag the remote's token again, though its push scanned it.
    const repository = await create()
    const fixture = await repository.commit({ "fixture.txt": `${token()}\n` }, "fixture")
    await repository.git(["update-ref", "refs/remotes/origin/main", fixture])
    await repository.git(["switch", "-q", "-c", "work", repository.base])
    await repository.commit({ "work.txt": "work\n" }, "work")
    await repository.git(["merge", "-q", "--no-edit", "main"])

    const result = await scan(repository.directory, "refs/heads/work")
    expect(result.stderr).toBe("")
    expect(result.stdout).toContain("no leaks found")
    expect(result.code).toBe(0)
  })

  test.skipIf(!gitleaks)("reads a merge though the repository's own merge driver talks meanwhile", async () => {
    // Gitleaks stops at the first word on git's error output, reads 0 commits and says "no leaks found".
    const repository = await create()
    const driver = path.join(repository.directory, ".git/driver")
    await Bun.write(driver, `#!/bin/sh\necho "rows: 1 joined" >&2\necho joined > "$1"\n`)
    await chmod(driver, 0o755)
    await repository.git(["config", "merge.rows.driver", `${driver} %A`])
    await repository.commit({ ".gitattributes": "rows merge=rows\n", rows: "base\n" }, "rows")
    await repository.git(["switch", "-q", "-c", "side"])
    await repository.commit({ rows: "side\n" }, "side")
    await repository.git(["switch", "-q", "main"])
    await repository.commit({ rows: "main\n" }, "main")
    await repository.git(["merge", "-q", "--no-commit", "side"])
    const merge = await repository.commit({ "config.txt": `token = ${token()}\n` }, "merge side")

    const result = await scan(repository.directory, "refs/heads/main")
    expect(result.stdout).toContain(`Commit:      ${merge}`)
    expect(result.stderr).toContain("push stopped")
    expect(result.code).toBe(1)
  })

  test("stops a push of which gitleaks read fewer commits than change text, whatever it says", async () => {
    const repository = await create()
    await repository.commit({ "config.txt": "name = one\n" }, "one")
    await repository.commit({ "config.txt": "name = two\n" }, "two")
    await repository.git(["mv", "config.txt", "renamed.txt"])
    await repository.commit({}, "a rename, which gitleaks doesn't count")

    const none = await scan(repository.directory, "refs/heads/main", await standIn(0))
    expect(none.stderr).toContain("gitleaks read 0 of 2 commits that change text, push stopped")
    expect(none.code).toBe(1)
    const all = await scan(repository.directory, "refs/heads/main", await standIn(2))
    expect(all.stderr).toBe("")
    expect(all.code).toBe(0)
  })

  test("stops a push that adds a file over 5 MB, also when a later commit deletes it", async () => {
    const repository = await create()
    const added = await repository.commit({ "packages/cli/dist walk/bin/openforge": big(5_000_001) }, "a fix")
    await repository.git(["rm", "-q", "-r", "packages"])
    await repository.commit({ "config.txt": "name = next\n" }, "next")

    const result = await scan(repository.directory, "refs/heads/main", await standIn())
    expect(result.stderr).toContain(`packages/cli/dist walk/bin/openforge, 5.0 MB, in commit ${added}`)
    expect(result.stderr).toContain("push stopped")
    expect(result.code).toBe(1)
  })

  test("names each file over 5 MB, one that only a merge adds too", async () => {
    const repository = await create()
    await repository.git(["switch", "-q", "-c", "side"])
    const side = await repository.commit({ "side.bin": big(6_000_000) }, "side")
    await repository.git(["switch", "-q", "main"])
    await repository.commit({ "config.txt": "name = main\n" }, "main")
    await repository.git(["merge", "-q", "--no-commit", "--no-ff", "side"])
    const merge = await repository.commit({ "merged.bin": big(12_340_000) }, "merge side")

    const result = await scan(repository.directory, "refs/heads/main", await standIn())
    expect(result.stderr).toContain(`side.bin, 6.0 MB, in commit ${side}`)
    expect(result.stderr).toContain(`merged.bin, 12.3 MB, in commit ${merge}`)
    expect(result.code).toBe(1)
  })

  test("lets through 5 MB, the generated catalog, and a big file a remote already has", async () => {
    const repository = await create()
    const there = await repository.commit({ "there.bin": big(6_000_000) }, "there")
    await repository.git(["update-ref", "refs/remotes/origin/main", there])
    await repository.commit(
      {
        "packages/protocol/openapi.json": big(5_000_000),
        "packages/core/src/models-dev/snapshot.txt": big(11_000_000),
      },
      "generated",
    )

    const result = await scan(repository.directory, "refs/heads/main", await standIn())
    expect(result.stderr).toBe("")
    expect(result.code).toBe(0)
  })

  test("stops on a git older than 2.36, which can't show what a merge changes itself", async () => {
    const repository = await create()
    await repository.commit({ "config.txt": "name = next\n" }, "next")
    const bin = await mkdtemp(path.join(tmpdir(), "opencode-secret-scan-bin-"))
    cleanup.push(bin)
    await Bun.write(
      path.join(bin, "git"),
      `#!/bin/sh\n[ "$1" = --version ] && { echo "git version 2.35.1"; exit 0; }\nexec ${Bun.which("git")} "$@"\n`,
    )
    await Bun.write(path.join(bin, "gitleaks"), "#!/bin/sh\necho 'no leaks found'\n")
    await Promise.all(["git", "gitleaks"].map((name) => chmod(path.join(bin, name), 0o755)))

    const result = await scan(repository.directory, "refs/heads/main", { PATH: `${bin}:${process.env.PATH}` })
    expect(result.stderr).toContain("git version 2.35.1 is older than 2.36")
    expect(result.code).toBe(1)
  })
})

// A repository whose first commit a remote already has: the hook scans only what no remote-tracking ref holds.
async function create() {
  const directory = await mkdtemp(path.join(tmpdir(), "opencode-secret-scan-"))
  cleanup.push(directory)
  await $`git init -q -b main ${directory}`.quiet()
  const git = (args: string[]) =>
    $`git -c user.name=Test -c user.email=test@opencode.test -c commit.gpgsign=false ${args}`.cwd(directory).quiet()
  const commit = async (files: Record<string, string>, message: string) => {
    await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(directory, name), text)))
    await git(["add", "-A"])
    await git(["commit", "-q", "-m", message])
    return (await git(["rev-parse", "HEAD"])).text().trim()
  }
  const base = await commit({ ".gitleaks.toml": await Bun.file(config).text(), "config.txt": "name = base\n" }, "base")
  await git(["update-ref", "refs/remotes/origin/main", base])
  return { directory, base, git, commit }
}

const big = (bytes: number) => "0123456789abcde\n".repeat(Math.ceil(bytes / 16)).slice(0, bytes)

/** A PATH whose gitleaks finds nothing: these tests are about the files' sizes, and CI has no gitleaks. */
async function standIn(read = 99) {
  const bin = await mkdtemp(path.join(tmpdir(), "opencode-secret-scan-bin-"))
  cleanup.push(bin)
  await Bun.write(
    path.join(bin, "gitleaks"),
    `#!/bin/sh\necho '7:00PM INF ${read} commits scanned.'\necho 'no leaks found'\n`,
  )
  await chmod(path.join(bin, "gitleaks"), 0o755)
  return { PATH: `${bin}:${process.env.PATH}` }
}

// Runs the hook as git does, with the pushed ref's line on stdin.
async function scan(directory: string, ref: string, env: Record<string, string> = {}) {
  const head = (await $`git rev-parse HEAD`.cwd(directory).text()).trim()
  const child = Bun.spawn(["sh", script], {
    cwd: directory,
    env: { ...process.env, ...env },
    stdin: new Blob([`${ref} ${head} ${ref} ${"0".repeat(40)}\n`]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

// A GitHub token's shape, made up at run time so that no file holds one.
function token() {
  return "ghp_" + Array.from(crypto.getRandomValues(new Uint8Array(36)), (byte) => alphabet[byte % 62]).join("")
}
