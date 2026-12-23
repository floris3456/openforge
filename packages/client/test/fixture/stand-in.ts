import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

/** First on the test run's PATH: an `openforge` that refuses to run, so that no test starts the installed release. */
export const standIn = mkdtempSync(join(tmpdir(), "opencode-client-bin-"))
writeFileSync(join(standIn, "openforge"), '#!/bin/sh\necho "a client test ran openforge from PATH: $*" >&2\nexit 1\n', {
  mode: 0o755,
})
process.env.PATH = [standIn, process.env.PATH].filter(Boolean).join(delimiter)
