// The checkout a cloud command runs in, read with git.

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
