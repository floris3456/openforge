import { Effect, Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { fail } from "../inspect"
import { call, print, printJson, textOf } from "./call"
import { git, githubRepo } from "./git"

// A new session on the account named, from this folder's GitHub repository and branch unless --repo and --branch say
// otherwise. It clones from GitHub, so a branch it starts from must be pushed.
export default Runtime.handler(
  Commands.commands.cpp.commands.cloud.commands.start,
  Effect.fn("cli.cpp.cloud.start")(function* (input) {
    const account = Option.getOrUndefined(input.account)
    if (!account) return fail("Name the account: --account (openforge cpp cloud accounts lists them).", input.json)
    const given = Option.getOrUndefined(input.repo)
    const remote = given ? undefined : git(["remote", "get-url", "origin"])
    const repo = given ?? (remote ? githubRepo(remote) : undefined)
    if (!repo)
      return fail(
        "This folder has no GitHub remote named origin: name the repository with --repo owner/name.",
        input.json,
      )
    const branch =
      Option.getOrUndefined(input.branch) ?? (given ? undefined : git(["rev-parse", "--abbrev-ref", "HEAD"]))
    const answer = yield* call("POST", "sessions", {}, input.json, {
      account,
      repo,
      branch: branch === "HEAD" ? undefined : branch,
      environment: Option.getOrUndefined(input.env),
      model: Option.getOrUndefined(input.model),
      title: Option.getOrUndefined(input.title),
      prompt: input.prompt,
    })
    if (answer === undefined) return
    if (input.json) return printJson(answer)
    print([`Started ${textOf(answer, "id")} on ${textOf(answer, "account")}.`, textOf(answer, "url")])
  }),
)
