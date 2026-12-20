export * as AutomationShell from "./shell.js"

import type { Automation } from "@opencode/schema/automation"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { Location } from "../location.js"
import { Permission } from "../permission.js"
import { Plugin } from "../plugin/service.js"
import type { SessionSchema } from "../session/schema.js"
import { Shell } from "../shell.js"
import { ShellPermissions } from "../shell/permissions.js"
import { ShellResult } from "../shell/result.js"
import { ShellSelect } from "../shell/select.js"
import { type Invocation, matchesAuthor } from "./author.js"

export const authorize = Effect.fnUntraced(function* (
  owner: SessionSchema.Info,
  name: string,
  trigger: Automation.Trigger,
  action: Automation.ShellAction,
  invocation?: Invocation,
) {
  if (invocation) yield* Plugin.awaitActivation
  const agents = yield* Agent.Service
  const agent = yield* agents.select(owner.agent)
  if (invocation && !matchesAuthor(owner, agent.info, invocation))
    return yield* Effect.fail("Create the automation with the session's current agent")
  const select = yield* ShellSelect.Service
  const environment = yield* Environment.Service
  const location = yield* Location.Service
  const access = yield* FileAccess.Service
  const permission = yield* Permission.Service
  const program = yield* select.resolve({ priority: "compat" })
  const target = yield* access
    .resolve({
      path: ".",
      // The Location's own path: on a machine, the folder as that machine names it.
      base: { absolute: location.directory, environment },
      kind: "directory",
    })
    .pipe(Effect.mapError((error) => error.message))
  const requests = yield* ShellPermissions.requests(access, {
    command: action.command,
    program,
    target,
    once: true,
    policy: Effect.succeed(Permission.Policy.fromRules(agent.info?.permissions ?? [], owner.permissions ?? [])),
  }).pipe(Effect.mapError((error) => error.message))
  // No save patterns: approval applies only to the command stored in this automation.
  yield* Effect.forEach(
    requests,
    (request) =>
      permission.assert({
        ...request,
        ...(invocation ?? { sessionID: owner.id, agent: agent.id }),
        metadata: { automation: name, trigger, unattended: true, command: action.command },
      }),
    { discard: true },
  )
})

// Approved once at creation (see authorize); runs intentionally don't recheck permissions. Pause or delete to stop future
// runs. It runs in the automation's Location, in its folder, as its creator's command let out of the sandbox, which only
// a home that stands for a folder on a machine keeps it in (`ShellWrap`).
export const start = Effect.fnUntraced(function* (owner: SessionSchema.Info, action: Automation.ShellAction) {
  yield* Plugin.awaitActivation
  const location = yield* Location.Service
  const directory = location.directory
  const shell = yield* Shell.Service
  const select = yield* ShellSelect.Service
  const program = yield* select.resolve({ priority: "compat" })
  const agent = yield* (yield* Agent.Service).select(owner.agent)
  const info = yield* shell.create(
    {
      command: action.command,
      cwd: directory,
      shell: program,
      agent: agent.id,
      unsandboxed: true,
      metadata: { sessionID: owner.id },
    },
    (input) =>
      Effect.sync(() => {
        // Hooks can set the environment, but the stored command and its working directory are fixed.
        input.command = action.command
        input.cwd = directory
        input.shell = program
        input.timeout = 0
      }),
  )
  return shell.result(info).pipe(
    // Shell.Info has no failed status, so the command reads as killed with the runner's reason.
    Effect.catchTag("Shell.RunnerStoppedError", (error) =>
      Effect.succeed<ShellResult.Result>({
        info: { ...info, status: "killed", time: { ...info.time, completed: Date.now() } },
        capture: { output: "", truncated: false },
        error: error.message,
      }),
    ),
    Effect.onInterrupt(() => shell.stop(info.id).pipe(Effect.ignore)),
  )
})
