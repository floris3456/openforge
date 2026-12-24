export * as WorkerRipgrep from "./ripgrep.js"

import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { MachinePlacePath } from "../place-path.js"

/**
 * The search program this worker carries for its own system, unpacked once beside its terminal program, and checked
 * each time as a service's own is (`RipgrepBinary`). Empty for a worker run from source, which carries none.
 */
export const carried = async () => {
  if (process.env.OPENCODE_RIPGREP_PATH) return process.env.OPENCODE_RIPGREP_PATH
  const { default: bundled } = await import("../../ripgrep/bundled.js")
  if (!bundled) return ""
  const { install } = await import("../../util/private-executable.js")
  const { VERSION } = await import("../../ripgrep/release.js")
  return install({
    root: path.join(MachinePlacePath.workerData(os.homedir()), "bin", "ripgrep"),
    name: "rg",
    version: VERSION,
    sha256: bundled.sha256,
    read: async () => new Uint8Array(await readFile(bundled.path)),
    replaceInvalid: true,
  })
}
