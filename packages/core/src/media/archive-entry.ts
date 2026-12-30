/**
 * Where a second folder's threads begin (`MediaArchive`); a test puts one there whose disk doesn't answer. A module of its
 * own that only the service imports: in the executable a worker's name resolves beside the service's own code, not from a
 * chunk that other workers share.
 */
export const entry: { url: URL; data?: object } = { url: new URL("./archive-worker.js", import.meta.url) }
