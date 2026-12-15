import path from "node:path"
import { Effect, Option } from "effect"
import { Global } from "@opencode/util/global"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { fail } from "../inspect"
import { call, items, print, printJson, sequence, textOf } from "./call"
import { git, githubRepo, gitRun } from "./git"

/** The most transcript pages a teleport reads. */
const MOST_PAGES = 50

// Brings a session here (workspace spec claude-cloud-sessions.md, decision 1): in a clean checkout of its repository,
// fetches and checks out its branch, and saves its events, oldest first, one JSON object a line, under openforge's
// data folder. Continuing it as a local chat is not part of it.
export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.teleport,
  Effect.fn("cli.cpp.cloud.teleport")(function* (input) {
    const account = Option.getOrUndefined(input.account)
    const where = `sessions/${encodeURIComponent(input.id)}`
    const session = yield* call("GET", where, { account }, input.json)
    if (session === undefined) return
    const repo = textOf(session, "repo")
    const branch = textOf(session, "branch")
    if (!repo || !branch) return fail(`${input.id} names no repository and branch to bring here.`, input.json)
    const remote = git(["remote", "get-url", "origin"])
    const here = remote ? githubRepo(remote) : undefined
    if (!here || here.toLowerCase() !== repo.toLowerCase())
      return fail(
        `${input.id} works on ${repo}, but this folder is ${here ? `a checkout of ${here}` : "no checkout of a GitHub repository"}: run it in a checkout of ${repo}.`,
        input.json,
      )
    if (git(["status", "--porcelain"]) !== "")
      return fail("This checkout has changes: commit or stash them first.", input.json)
    const fetched = gitRun(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
    if (!fetched.ok)
      return fail(`The session's branch ${branch} could not be fetched (is it pushed?): ${fetched.said}`, input.json)
    const local = git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) !== undefined
    const moved = local
      ? gitRun(["switch", branch])
      : gitRun(["switch", "--create", branch, "--track", `origin/${branch}`])
    if (!moved.ok) return fail(`git could not check out ${branch}: ${moved.said}`, input.json)
    if (local) {
      const merged = gitRun(["merge", "--ff-only", `origin/${branch}`])
      if (!merged.ok) return fail(`${branch} here has commits the session's lacks: ${merged.said}`, input.json)
    }
    const events: unknown[] = []
    let cursor: string | undefined
    for (let page = 0; page < MOST_PAGES; page++) {
      const answer = yield* call("GET", `${where}/transcript`, { account, cursor, limit: 1000 }, input.json)
      if (answer === undefined) return
      events.push(...items(answer, "events"))
      cursor = textOf(answer, "next") || undefined
      if (!cursor) break
    }
    events.sort((a, b) => sequence(a) - sequence(b))
    const global = yield* Global.Service
    const file = path.join(global.data, "cloud", `${input.id}.jsonl`)
    yield* Effect.promise(() => Bun.write(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n"))
    if (input.json) return printJson({ id: input.id, repo, branch, events: events.length, file })
    print([`Checked out ${branch} of ${repo}.`, `${events.length} events of ${input.id} saved to ${file}`])
  }),
)
