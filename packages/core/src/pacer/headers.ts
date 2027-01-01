export * as PacerHeaders from "./headers.js"

import { Schema } from "effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { ConfigMemory } from "@opencode/schema/config/memory"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import type { SessionID } from "@opencode/schema/session-id"
import { PacerSessionID } from "./session-id.js"

/** The provider these headers go to; `PacerEndpoint.id` as a plain string, so this module stays free of services. */
const provider = "cliproxypacer"

export interface Input {
  readonly providerID: string
  readonly kind: SessionRequestKind
  readonly sessionID: SessionID
  readonly parentID?: SessionID
  /**
   * Whether the chat compacts automatically. Only then does a step announce `auto` and `cold`, the asks to compact
   * before CPP moves the chat and to compact a cold, large chat first: CPP's guide says to send only the asks the
   * client acts on.
   */
  readonly auto: boolean
  /** Whether the chat keeps its start until it is compacted (`SessionPromptStart`), CPP's own parts of it with it. */
  readonly start?: boolean
  /** The chat's project headers ({@link project}); none for a chat outside any project. */
  readonly project?: Readonly<Record<string, string>>
  /** Where the chat works (`PacerWhere`). */
  readonly where?: string
  /** The agent the request runs as ({@link agent}). */
  readonly agent?: string
  /** Whether that agent judges its subagents' review rounds (`subagents.judges`); a step says so only when it doesn't. */
  readonly judges?: boolean
  /** This home's install id (`PacerInstall`). */
  readonly install?: string
  /** Who sent the message that started the turn (`SessionSender`); a step says so when it can be told. */
  readonly sender?: SessionInbox.Sender
  /** Who sent each text of the request (`SessionSender.list`); a step and a summary say so, also with none to list. */
  readonly senders?: ReadonlyArray<string>
  /** The assistant message a step writes, for a CPP that keeps questions (`PacerQuestions`). */
  readonly message?: string
  /** The questions the turn's messages answer, by their ids (`QuestionAnswer`). */
  readonly answers?: ReadonlyArray<string>
}

/**
 * CPP's request headers (its CLIENT-GUIDE, "Request headers"); none for another provider. The chat and its parent
 * by their UUIDs, and its project; `title` on titles and one-off generations, which then never bind, warm, move or ping the chat;
 * `compaction` on summaries; and the compaction asks a step acts on. A step of an agent that doesn't judge its
 * subagents' rounds says so (`X-Pacer-Judges: false`, the workspace's spec `docs/specs/nested-agents.md`, section 9):
 * CPP keeps it from the chat's own steps, so titles and summaries, which may run as another agent, leave it out.
 * `X-Pacer-Senders: v1, <sender>:<print>, …` lists who sent each text; without it the client is an older openforge.
 * upstream's `x-opencode-*` headers stay.
 */
export function make(input: Input): Readonly<Record<string, string>> {
  if (input.providerID !== provider) return {}
  const kind = input.kind === "title" || input.kind === "generate" ? "title" : input.kind
  return {
    ...chat({ ...input, agent: undefined }),
    ...agent(input.agent),
    ...install(input.install),
    ...(kind === "primary"
      ? {
          "X-Pacer-Compact": `${input.auto ? "auto, cold, before-cold" : "before-cold"}${input.start ? ", start" : ""}`,
          ...(input.judges === false ? { "X-Pacer-Judges": "false" } : {}),
          ...turn(input),
          ...(input.message === undefined ? {} : { "X-Pacer-Message": input.message }),
        }
      : { "X-Pacer-Kind": kind }),
    ...(kind === "title" || input.senders === undefined
      ? {}
      : { "X-Pacer-Senders": ["v1", ...input.senders].join(", ") }),
  }
}

/** Who started a chat's turn, and which questions its messages answer: on its steps, and on what is read for it. */
export function turn(input: Pick<Input, "sender" | "answers">): Readonly<Record<string, string>> {
  return {
    ...(input.sender === undefined ? {} : { "X-Pacer-Sender": input.sender }),
    ...(input.answers?.length ? { "X-Pacer-Answers": input.answers.join(", ") } : {}),
  }
}

/**
 * The chat a request belongs to, its parent for a subagent, and its project: on model requests, tool list reads, tool
 * calls and memory calls. With `agent`, as a tool call and memory's texts name who asks (workspace reference
 * `docs/reference/cpp-tools-api.md`, "Who is asking"): the agent as its role, and the chat by its own id.
 */
export function chat(input: {
  readonly sessionID: SessionID
  readonly parentID?: SessionID
  readonly project?: Readonly<Record<string, string>>
  readonly agent?: string
  readonly where?: string
}) {
  return {
    "X-Pacer-Session": PacerSessionID.make(input.sessionID),
    ...(input.parentID ? { "X-Pacer-Parent-Session": PacerSessionID.make(input.parentID) } : {}),
    ...input.project,
    ...(input.agent === undefined ? {} : { ...agent(input.agent), "X-Pacer-Chat": input.sessionID }),
    ...where(input.where),
  }
}

/**
 * On a write of the person's review that a chat's command makes: that chat, beside the one the review is open in. CPP
 * takes the answer as that chat's, by the rights it has without it.
 */
export function command(sessionID: SessionID | undefined): Readonly<Record<string, string>> {
  return sessionID === undefined ? {} : { "X-Pacer-Command-Chat": sessionID }
}

/**
 * The agent a chat runs as (build, explore, a person's own), its role to CPP: on model requests and tool list reads,
 * which name the chat by `X-Pacer-Session` alone (workspace spec `docs/specs/agent-tools.md`, section 2).
 */
export function agent(name: string | undefined): Readonly<Record<string, string>> {
  return name === undefined ? {} : { "X-Pacer-Agent": name }
}

export const WHERE = "X-Pacer-Where"

/**
 * A subagent whose agent may start subagents of its own (`PacerLeads`): on its tool list reads and tool calls, so that
 * CPP counts it as a lead from its first call, before any worker of its own has made a request (the workspace's task
 * 5xsypz8nmnf7). None for a chat that may not, and none for a top chat, which CPP counts as a lead anyway.
 */
export function leads(value: boolean | undefined): Readonly<Record<string, string>> {
  return value === true ? { "X-Pacer-Leads": "true" } : {}
}

export const INSTALL = "X-Pacer-Install"

/**
 * This home's install (`PacerInstall`): on every request to CPP, which gives a chat's news to the install of its latest
 * turn alone. The model request passes it to {@link make}; `PacerHttp` adds it to each of its requests.
 */
export function install(id: string | undefined): Readonly<Record<string, string>> {
  return id === undefined || id === "" ? {} : { [INSTALL]: id }
}

/**
 * On a tool call: the client shows the pictures an answer's metadata names (`pictures: [{sha256, name}]`), as the task
 * tool's read of a review item gives them (workspace spec agent-notes, change of 2026-12-14), and one marked `clip`, a
 * video or a sound file, by its stills or its wave.
 */
export const SHOWS = { "X-Pacer-Shows": "pictures, clips" } as const

/** The digest of the chat's .env values on a model request (`PacerEnv`), set as the request goes out. */
export const ENV = "X-Pacer-Env"

/**
 * Where the chat works (`PacerWhere`): on every request for a chat. The model request passes it to {@link make};
 * `PacerHttp` adds it to each request that names a chat by `X-Pacer-Session`.
 */
export function where(value: string | undefined): Readonly<Record<string, string>> {
  return value === undefined || value === "" ? {} : { [WHERE]: value }
}

/** What CPP shows a project as: its name, and its normalised remote when it has one. */
export interface Place {
  readonly name: string
  readonly remote?: string
}

const identity = Schema.is(ConfigMemory.Project)

/**
 * The headers that name a chat's project to CPP (workspace spec `docs/specs/cpp-projects.md`, "The wire"): the identity
 * (the rule of memory's `{project}`), its name (at most 200 characters) and its remote, both percent-encoded, and the
 * mark that it is a git repository, the only kind of folder that is a project (workspace task pwtnjy3faa8k): CPP makes
 * a new project only from a request that carries it. None for an identity outside the rule, which CPP would ignore.
 */
export function project(id: string, place: Place): Readonly<Record<string, string>> {
  if (!identity(id)) return {}
  return {
    "X-Pacer-Project": id,
    "X-Pacer-Project-Name": encodeURIComponent([...place.name.toWellFormed()].slice(0, 200).join("")),
    ...(place.remote ? { "X-Pacer-Project-Remote": encodeURIComponent(place.remote.toWellFormed()) } : {}),
    "X-Pacer-Project-Vcs": "git",
  }
}
