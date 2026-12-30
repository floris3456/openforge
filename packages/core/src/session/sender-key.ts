/**
 * The metadata key a message keeps its sender under (`SessionSender`). A module of its own, as light as it is: the
 * store's thread runs the inbox, and has nothing of what tells a request's senders.
 */
export const SENDER_KEY = "openforge_sender"

/** The first line of the order a subagent's chat starts with: openforge writes it, so its message is an agent's. */
export const SPAWNED = "You are a subagent spawned by another session."
