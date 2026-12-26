#!/usr/bin/env bun
// `bun run lint` for the files this branch changed, uncommitted and new ones included. It reads the parts of `lint` in
// package.json and gives each that can judge a file by itself only the changed files. A part that reads more than that,
// as sdk-docs.ts compares the guide with its sources, is named at the end, and so is any part added later.
// Warnings, which `lint` lets pass, fail here on the lines the branch wrote.
// Usage: bun run lint:changed [base] [--committed]   (default: the merge base with main, else origin/main)
// --committed (the pre-push hook): only what the commits changed, not work in progress beside them.
import path from "node:path"

type Result = { problems: string[]; older?: number }
type Diagnostic = {
  message: string
  code: string
  severity: string
  filename: string
  labels: { span: { line: number; column: number } }[]
}
type Match = {
  file: string
  range: { start: { line: number; column: number } }
  ruleId: string
  severity: string
  message: string
}
type Grey = { file: string; line: number; hex: string; text: string; outcome: string }

const root = (await git("rev-parse", "--show-toplevel")).trim()
// Git names files from the folder it runs in.
process.chdir(root)
const committed = process.argv.includes("--committed")
const base = await resolveBase(process.argv.slice(2).find((arg) => !arg.startsWith("--")))
const changes = committed ? [base, "HEAD"] : [base]
const untracked = committed ? [] : list(await git("ls-files", "-z", "--others", "--exclude-standard"))
const files = [...list(await git("diff", "-z", "--name-only", "-M", "--diff-filter=d", ...changes)), ...untracked]
const since = base.slice(0, 10)

if (files.length === 0) {
  console.log(`lint:changed: no changed files since ${since}`)
  process.exit(0)
}

const lint: string = (await Bun.file(path.join(root, "package.json")).json()).scripts.lint
const parts = lint.split("&&").map((part) => part.trim())
const results = await Promise.all(parts.map(judge))
const problems = results.flatMap((result) => result?.problems ?? [])
const older = results.reduce((sum, result) => sum + (result?.older ?? 0), 0)
const left = parts.filter((_, index) => !results[index])
const rules = files.filter((file) => file === ".oxlintrc.json" || /^script\/(ast-grep|oxlint|check-greys)/.test(file))

problems.forEach((problem) => console.log(problem))
console.log(
  `lint:changed: ${count(problems.length, "problem")} in ${count(files.length, "changed file")} since ${since}` +
    (older ? `; ${count(older, "older warning")} on lines the branch didn't write` : ""),
)
if (left.length) console.log(`Not checked, as it reads more than the changed files: ${left.join(", ")}`)
if (rules.length) console.log(`Changed rules also judge unchanged files, so run the whole lint: ${rules.join(", ")}`)
process.exit(problems.length > 0 ? 1 : 0)

/** The problems of one part of `lint` in the changed files, or undefined for a part that can't be asked about them. */
async function judge(part: string): Promise<Result | undefined> {
  const [program, ...args] = part.split(/\s+/)
  if (program === "oxlint") return oxlint(args)
  if (program === "ast-grep") return astGrep(args)
  if (part === "bun script/check-greys.ts") return greys()
}

async function oxlint(args: string[]): Promise<Result> {
  const result = await tool("oxlint", ...args, "--format=json", "--no-error-on-unmatched-pattern", ...files)
  const diagnostics = parse<{ diagnostics: Diagnostic[] }>("oxlint", result).diagnostics
  const written = diagnostics.some((one) => one.severity !== "error") ? await writtenLines() : undefined
  const counted = diagnostics.filter((one) => {
    const line = one.labels[0]?.span.line
    return one.severity === "error" || line === undefined || written?.(one.filename, line)
  })
  return {
    problems: counted.map((one) => {
      const span = one.labels[0]?.span
      return `${one.filename}:${span?.line}:${span?.column}  ${one.code}  ${one.message}`
    }),
    older: diagnostics.length - counted.length,
  }
}

async function astGrep(args: string[]): Promise<Result> {
  // `-c <file>` and `--rule <file>` keep their value; what else has no dash is a folder to scan.
  const folder = (arg: string, index: number) => index > 0 && !arg.startsWith("-") && !/^-[^=]*$/.test(args[index - 1])
  const folders = args.filter(folder)
  const inside = files.filter((file) => !folders.length || folders.some((one) => file.startsWith(`${one}/`)))
  if (inside.length === 0) return { problems: [] }
  const options = args.filter((arg, index) => !folder(arg, index))
  const result = parse<Match[]>("ast-grep", await tool("ast-grep", ...options, "--json=compact", ...inside))
  return {
    problems: result
      .filter((one) => one.severity === "error")
      .map(
        (one) => `${one.file}:${one.range.start.line + 1}:${one.range.start.column + 1}  ${one.ruleId}  ${one.message}`,
      ),
  }
}

async function greys(): Promise<Result> {
  const result = await run(process.execPath, path.join(root, "script/check-greys.ts"), "--json")
  const changed = new Set(files)
  return {
    problems: parse<{ entries: Grey[] }>("check-greys.ts", result)
      .entries.filter((one) => one.outcome.startsWith("problem") && changed.has(one.file))
      .map((one) => `${one.file}:${one.line}  check-greys  ${one.hex} ${one.outcome}  (${one.text})`),
  }
}

/** Whether the branch wrote a line of a file: one it added or changed, or any of a new file. */
async function writtenLines() {
  const fresh = new Set(untracked)
  const lines = new Map<string, [from: number, to: number][]>()
  const diff = await git(
    "-c",
    "core.quotePath=false",
    "diff",
    "-U0",
    "-M",
    "--no-color",
    "--no-ext-diff",
    "--dst-prefix=b/",
    ...changes,
  )
  let ranges: [number, number][] = []
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) lines.set(line.slice(6).trimEnd(), (ranges = []))
    const hunk = line.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/)
    if (hunk) ranges.push([Number(hunk[1]), Number(hunk[1]) + Number(hunk[2] ?? 1) - 1])
  }
  return (file: string, line: number) =>
    fresh.has(file) || (lines.get(file) ?? []).some(([from, to]) => line >= from && line <= to)
}

/** A tool of node_modules, run by this Bun: a pinned Bun has no `bunx`, and a shell may have no Node. */
function tool(name: string, ...args: string[]) {
  return run(process.execPath, path.join(root, "node_modules/.bin", name), ...args)
}

function parse<T>(name: string, result: { stdout: string; stderr: string; code: number }): T {
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`lint:changed: ${name} gave no result (exit ${result.code}):\n${result.stdout}${result.stderr}`)
  }
}

async function run(...command: string[]) {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

async function git(...args: string[]) {
  const result = await run("git", ...args)
  if (result.code !== 0) throw new Error(`lint:changed: git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}

async function resolveBase(explicit: string | undefined) {
  if (explicit) return (await git("rev-parse", "--verify", explicit)).trim()
  for (const ref of ["main", "origin/main"])
    if (await git("rev-parse", "--verify", "--quiet", ref).catch(() => ""))
      return (await git("merge-base", "HEAD", ref)).trim()
  throw new Error("lint:changed: no main here; pass a base")
}

function list(output: string) {
  return output.split("\0").filter(Boolean)
}

function count(amount: number, name: string) {
  return `${amount} ${name}${amount === 1 ? "" : "s"}`
}
