// The checkout a cloud command runs in, read with git.

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** git's output in `cwd`, trimmed, or `undefined` when it fails. */
export function git(args: readonly string[], cwd = process.cwd()) {
  const run = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return run.exitCode === 0 ? run.stdout.toString().trim() : undefined
}

/** git's result in `cwd`: whether it worked and what it said on stderr. */
export function gitRun(args: readonly string[], cwd = process.cwd()) {
  const run = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return { ok: run.exitCode === 0, said: run.stderr.toString().trim() }
}

/** `owner/name` of a GitHub remote URL (https, ssh or scp form), lower-cased for comparing. */
export function githubRepo(url: string) {
  const match = /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return match ? `${match[1]}/${match[2]}` : undefined
}

/**
 * The repository in `cwd` as Claude Code bundles it for a cloud session (recorded from Claude Code 2.1.347 under
 * `CCR_FORCE_BUNDLE=1`): the branch checked out and `HEAD`, and uncommitted changes to tracked files as
 * `refs/seed/stash` (a `git stash create` commit, its ref made only for the bundle). Its bytes and branch, or why not.
 */
export function bundleOf(cwd = process.cwd()): { bytes: Uint8Array; branch: string } | { error: string } {
  if (!git(["rev-parse", "--verify", "HEAD"], cwd)) return { error: "This folder is not a git repository with a commit." }
  const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd) ?? ""
  const stash = git(["stash", "create"], cwd)
  const dir = mkdtempSync(join(tmpdir(), "openforge-bundle-"))
  const file = join(dir, "seed.bundle")
  try {
    if (stash) gitRun(["update-ref", "refs/seed/stash", stash], cwd)
    const refs = [...(branch ? [`refs/heads/${branch}`] : []), "HEAD", ...(stash ? ["refs/seed/stash"] : [])]
    const made = gitRun(["bundle", "create", "--quiet", file, ...refs], cwd)
    if (!made.ok) return { error: `git bundle create failed: ${made.said}` }
    return { bytes: new Uint8Array(readFileSync(file)), branch }
  } finally {
    if (stash) gitRun(["update-ref", "-d", "refs/seed/stash"], cwd)
    rmSync(dir, { recursive: true, force: true })
  }
}
