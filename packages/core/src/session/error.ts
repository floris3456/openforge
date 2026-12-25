export * as SessionErrors from "./error.js"

import { Schema } from "effect"
import { Agent } from "@opencode/schema/agent"
import { Skill } from "@opencode/schema/skill"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionError } from "@opencode/schema/session-error"
import { AbsolutePath } from "@opencode/schema/schema"
import { MachinePlacePath } from "../machine/place-path.js"

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Session.NotFoundError", {
  sessionID: SessionSchema.ID,
}) {}

export class FolderNotFoundError extends Schema.TaggedError<FolderNotFoundError>()("Session.FolderNotFoundError", {
  directory: Schema.String,
}) {
  override get message() {
    return `Session folder ${this.directory} no longer exists. Move this session to an existing folder with session.move or recreate it, then retry.`
  }
}

export class InvalidListCursorError extends Schema.TaggedError<InvalidListCursorError>()(
  "Session.InvalidListCursorError",
  {},
) {
  override get message() {
    return "Invalid cursor"
  }
}

export class MessageNotFoundError extends Schema.TaggedError<MessageNotFoundError>()("Session.MessageNotFoundError", {
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
}) {}

export class ForkEmptyError extends Schema.TaggedError<ForkEmptyError>()("Session.ForkEmptyError", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return `Cannot fork empty session: ${this.sessionID}`
  }
}

export class MessageDecodeError extends Schema.TaggedError<MessageDecodeError>()("Session.MessageDecodeError", {
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
}) {
  override get message() {
    return `Failed to decode message ${this.messageID} in session ${this.sessionID}`
  }
}

/** openforge: all messages of a chat were to be read as of one moment (`SessionInPieces`), and none came. */
export class ReadUnsettledError extends Schema.TaggedError<ReadUnsettledError>()("Session.ReadUnsettledError", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return "The chat changed again and again while its messages were read, so no copy as of one moment came out. Try again when less happens in it."
  }
}

export class AgentNotFoundError extends Schema.TaggedError<AgentNotFoundError>()("Session.AgentNotFoundError", {
  sessionID: SessionSchema.ID,
  agent: Agent.ID,
}) {
  override get message() {
    return `Agent not found: "${this.agent}". Choose another agent for this chat, or bring back the file that defines this one. Then send a message to go on.`
  }
}

export class StepFailedError extends Schema.TaggedError<StepFailedError>()("Session.StepFailedError", {
  error: SessionError.Error,
}) {
  override get message() {
    return this.error.message
  }
}

export class PromptConflictError extends Schema.TaggedError<PromptConflictError>()("Session.PromptConflictError", {
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
}) {}

export class SyntheticConflictError extends Schema.TaggedError<SyntheticConflictError>()(
  "Session.SyntheticConflictError",
  {
    sessionID: SessionSchema.ID,
    inputID: SessionMessage.ID,
  },
) {}

export class AttachmentError extends Schema.TaggedError<AttachmentError>()("Session.AttachmentError", {
  uri: Schema.String,
  message: Schema.String,
}) {}

export class CompactionConflictError extends Schema.TaggedError<CompactionConflictError>()(
  "Session.CompactionConflictError",
  {
    sessionID: SessionSchema.ID,
    inputID: SessionMessage.ID,
  },
) {}

/** openforge: `enter` refused: the machine or the folder isn't there, or the machine can't be reached. Nothing changed. */
export class EnterRefusedError extends Schema.TaggedError<EnterRefusedError>()("Session.EnterRefusedError", {
  message: Schema.String,
}) {}

/**
 * openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 10): a chat's place is a home on this computer;
 * it starts and moves only there, and enters a folder on a machine from it.
 */
export class HomeRequiredError extends Schema.TaggedError<HomeRequiredError>()("Session.HomeRequiredError", {
  /** The folder on a machine that was asked for: `devbox:/root/x`. */
  directory: Schema.String,
}) {
  override get message() {
    return `A chat's place is a home on this computer, not ${this.directory}. Start or move it at a home, then enter ${this.directory} from there.`
  }
}

/** openforge: a chat can't be placed in a folder on a machine: the folder isn't there, or the machine can't be reached. */
export class MachineFolderUnavailableError extends Schema.TaggedError<MachineFolderUnavailableError>()(
  "Session.MachineFolderUnavailableError",
  {
    /** The folder, named on its machine: `devbox:/root/x`. */
    directory: AbsolutePath,
    machine: Schema.String,
    reason: Schema.Literals(["missing", "unreachable"]),
    /** Why the machine can't be reached. */
    detail: Schema.optional(Schema.String),
  },
) {
  override get message() {
    if (this.reason === "unreachable")
      return `Machine ${this.machine} can't be reached for ${this.directory}${this.detail ? `: ${this.detail}` : ""}`
    const folder = MachinePlacePath.parse(this.directory)?.path ?? this.directory
    return `Folder ${folder} not found on machine ${this.machine} (${this.directory})`
  }
}

export class BusyError extends Schema.TaggedError<BusyError>()("Session.BusyError", {
  sessionID: SessionSchema.ID,
}) {}

export class InboxConflictError extends Schema.TaggedError<InboxConflictError>()("Session.InboxConflictError", {
  sessionID: SessionSchema.ID,
  inboxID: SessionMessage.ID,
}) {}

/** A user shell command that could not start, for example because the session's workspace failed to wake. */
export class ShellStartError extends Schema.TaggedError<ShellStartError>()("Session.ShellStartError", {
  sessionID: SessionSchema.ID,
  message: Schema.String,
}) {}

export class SkillNotFoundError extends Schema.TaggedError<SkillNotFoundError>()("Session.SkillNotFoundError", {
  skill: Skill.ID,
}) {}

export class ClosedError extends Schema.TaggedError<ClosedError>()("Session.ClosedError", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return `Session is closed and read-only: ${this.sessionID}`
  }
}
