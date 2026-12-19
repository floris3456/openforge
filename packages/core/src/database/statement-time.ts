/**
 * The driver's own time of the last slow statement, in milliseconds (`EventLoop.SLICE_MS` or more), until the database
 * session's next statement gives the event loop its turn (`afterSlow`); -1 when there is none, and always with a driver
 * that times nothing. A statement runs synchronously on the main thread, so its call is the time it held it; a wait
 * before it, such as for the connection behind another fiber's transaction, is not part of it.
 */
export const StatementTime = { slow: -1 }
