import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { fail } from "../inspect"
import { call, print, printJson, textOf } from "./call"
import { bundleOf, git, githubRepo } from "./git"

// A new session on the account named (or `auto`: one CLIProxyPacer chooses), from this folder's GitHub repository and
// branch unless --repo and --branch say otherwise; it clones from GitHub, so a branch it starts from must be pushed.
// With --bundle it starts from this folder's own commits instead, sent as a git bundle as Claude Code sends one.
export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.start,
  Effect.fn("cli.cpp.cloud.start")(function* (input) {
    const account = Option.getOrUndefined(input.account)
    if (!account)
      return fail(
        "Name the account: --account, or --account auto for CLIProxyPacer to choose (openforge cpp cloud accounts lists them).",
        input.json,
      )
    const given = Option.getOrUndefined(input.repo)
    if (input.bundle && given) return fail("Either --repo or --bundle, not both.", input.json)
    const common = {
      account,
      environment: Option.getOrUndefined(input.env),
      model: Option.getOrUndefined(input.model),
      title: Option.getOrUndefined(input.title),
      prompt: input.prompt,
    }
    const source = input.bundle ? bundled() : fromGithub(given, Option.getOrUndefined(input.branch))
    if ("error" in source) return fail(source.error, input.json)
    const answer = yield* call("POST", "sessions", {}, input.json, { ...common, ...source })
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    const chosen = typeof answer === "object" && answer !== null && "chosen" in answer ? answer.chosen : undefined
    const why = textOf(chosen, "why")
    print([
      `Started ${textOf(answer, "id")} on ${textOf(answer, "account")}${account === "auto" && why ? ` (${why})` : ""}.`,
      textOf(answer, "url"),
    ])
  }),
)

type Source = { error: string } | { bundle: string } | { repo: string; branch: string | undefined }

function bundled(): Source {
  const made = bundleOf()
  if ("error" in made) return made
  return { bundle: Buffer.from(made.bytes).toString("base64") }
}

function fromGithub(given: string | undefined, branch: string | undefined): Source {
  const remote = given ? undefined : git(["remote", "get-url", "origin"])
  const repo = given ?? (remote ? githubRepo(remote) : undefined)
  if (!repo)
    return {
      error:
        "This folder has no GitHub remote named origin: name the repository with --repo owner/name, or send this folder with --bundle.",
    }
  const at = branch ?? (given ? undefined : git(["rev-parse", "--abbrev-ref", "HEAD"]))
  return { repo, branch: at === "HEAD" ? undefined : at }
}
