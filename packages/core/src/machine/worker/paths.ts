export * as WorkerPaths from "./paths.js"

import os from "node:os"
import path from "node:path"

// Kept free of Effect and of every other module: `openforge worker stdio` loads only this and Node's own modules, so the
// one process each link costs stays small.

/**
 * The folder of one user's workers, one daemon per release in it: under the temp folder, as a socket path is short.
 * `OPENFORGE_WORKER_DIR` names another, as a test machine does to keep its daemons apart.
 */
export const directory = () =>
  process.env.OPENFORGE_WORKER_DIR ||
  path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", `openforge-worker-${os.userInfo().uid}`)

/**
 * The daemon's socket, lock, log and pid for `version`, of the service `service` names: each service that reaches this
 * user has a daemon of its own, so none takes another's link or stops what another runs.
 */
export const files = (version: string, service: string) => {
  const base = path.join(directory(), `${version}-${service}`.replace(/[^A-Za-z0-9._-]/g, "_"))
  return { socket: `${base}.sock`, lock: `${base}.lock`, log: `${base}.log`, pid: `${base}.pid` }
}
