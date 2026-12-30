/**
 * The metadata key a message keeps its sender under (`SessionSender`). A module of its own, as light as it is: the
 * store's thread runs the inbox, and has nothing of what tells a request's senders.
 */
export const SENDER_KEY = "openforge_sender"
