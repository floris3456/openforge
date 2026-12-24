import { Session } from "@opencode/core/session"
import type { Snapshot } from "@opencode/core/snapshot"
import { Skill } from "@opencode/core/skill"
import {
  LocationNotFoundError,
  MessageNotFoundError,
  ServiceUnavailableError,
  SessionBusyError,
  SessionNotFoundError,
  SkillLoadError,
  UnknownError,
} from "@opencode/protocol/errors"
import { Effect } from "effect"

export function missingSession(error: Session.NotFoundError) {
  return new SessionNotFoundError({
    sessionID: error.sessionID,
    message: `Session not found: ${error.sessionID}`,
  })
}

/** openforge: a chat can't be placed in a folder on a machine: the folder isn't there, or the machine can't be reached. */
export function unavailableMachineFolder(error: Session.MachineFolderUnavailableError) {
  return Effect.fail<LocationNotFoundError | ServiceUnavailableError>(
    error.reason === "missing"
      ? new LocationNotFoundError({ location: { directory: error.directory }, message: error.message })
      : new ServiceUnavailableError({ service: error.machine, message: error.message }),
  )
}

export function skillLoadFailed(error: Skill.LoadError) {
  return new SkillLoadError({ skill: Skill.ID.make(error.skill), message: error.message })
}

export function missingMessage(error: Session.MessageNotFoundError) {
  return new MessageNotFoundError({
    sessionID: error.sessionID,
    messageID: error.messageID,
    message: `Message not found: ${error.messageID}`,
  })
}

export function failedMessageDecode(error: Session.MessageDecodeError) {
  const ref = `err_${crypto.randomUUID().slice(0, 8)}`
  return Effect.logError("failed to decode session message").pipe(
    Effect.annotateLogs({ ref, sessionID: error.sessionID, messageID: error.messageID }),
    Effect.andThen(
      Effect.fail(new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref })),
    ),
  )
}

/** openforge: a chat that never rested while all its messages were read. */
export function unsettledSession(error: Session.ReadUnsettledError) {
  return new SessionBusyError({ sessionID: error.sessionID, message: error.message })
}

/** Snapshot repositories are host state clients cannot repair, so surface only a log reference. */
export function failedSnapshot(operation: string, sessionID: Session.ID) {
  return (error: Snapshot.Error) => {
    const ref = `err_${crypto.randomUUID().slice(0, 8)}`
    return Effect.logError(`failed to ${operation}`, { cause: error }).pipe(
      Effect.annotateLogs({ ref, sessionID }),
      Effect.andThen(
        Effect.fail(new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref })),
      ),
    )
  }
}
