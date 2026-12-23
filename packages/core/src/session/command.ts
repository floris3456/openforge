export * as SessionCommand from "./command.js"

import type { PromptInput } from "@opencode/schema/prompt-input"
import type { Session } from "@opencode/schema/session"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import { Context, Effect } from "effect"
import { Command } from "../command.js"
import { Instance } from "../instance/service.js"
import { LocationServiceMap } from "../location-service-map.js"
import { Plugin } from "../plugin/service.js"
import { SessionPlaceFolder } from "./place-folder.js"

export const execute = Effect.fn("SessionCommand.execute")(function* (input: {
  session: Session.Info
  command: string
  text: string
  files?: PromptInput.Prompt["files"]
  agents?: PromptInput.Prompt["agents"]
  skills?: PromptInput.Prompt["skills"]
  delivery?: SessionInbox.Delivery
  sender?: SessionInbox.Sender
}) {
  const instances = yield* Instance.Service
  const locations = yield* LocationServiceMap.Service
  const run = Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const commands = yield* Command.Service
    yield* commands.execute({
      name: input.command,
      invocation: {
        sessionID: input.session.id,
        prompt: {
          text: input.text,
          files: input.files,
          agents: input.agents,
          skills: input.skills,
        },
        delivery: input.delivery ?? "steer",
        ...(input.sender === undefined ? {} : { sender: input.sender }),
      },
    })
  })
  // openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 4): inside a folder on a machine, the folder's
  // command of that name runs, from the folder's own Location, as in a chat started there; one it hasn't is the home's.
  const there = yield* SessionPlaceFolder.services(locations, input.session.inside)
  if (there && (yield* Context.get(there, Command.Service).get(input.command)))
    return yield* run.pipe(Effect.provide(there))
  yield* run.pipe(instances.provide(input.session))
})
