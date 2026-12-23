export * as TestIsolation from "./isolation"

import path from "path"

/**
 * openforge: Bun keeps what it made of each source file it loads in the home's cache. In a home of its own every run would
 * make it all again, and on a busy disk writing hundreds of small files held a test up for half a minute (22 Dec 2026).
 * So every run of this checkout shares one; an entry's name is the hash of its source.
 */
const transpilerCache = path.resolve(import.meta.dir, "../node_modules/.cache/bun-transpiler")

/**
 * openforge: the environment a test process starts with: a test home as HOME and under it the XDG folders, openforge's
 * config folder and TMPDIR, without the caller's credentials. `script/test.ts` starts `bun test` with it, and the
 * preload starts a `bun test` begun without it again with it. Bun reads HOME for `os.homedir()` only as a process
 * starts, so a home set later reaches no code that imports `homedir` by name.
 */
export function environment(home: string, from: Record<string, string | undefined> = process.env) {
  const temporary = path.join(home, "tmp")
  return {
    ...Object.fromEntries(
      Object.entries(from).filter(([name]) => {
        if (from.RECORD === "true" && name === "OPENAI_API_KEY") return true
        if (
          /^(?:AWS|AZURE|GOOGLE|GCP|GCLOUD|VERTEX|OPENAI|ANTHROPIC|GEMINI|XAI|CLOUDFLARE|CF_AIG|SNOWFLAKE|AICORE|GITLAB|NPM_CONFIG)_/i.test(
            name,
          )
        ) {
          return false
        }
        return !/(?:^|_)(?:API_KEY|AUTHORIZATION|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i.test(name)
      }),
    ),
    HOME: home,
    OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    OPENCODE_CONFIG_DIR: path.join(home, ".config", "openforge"),
    OPENCODE_CONFIG: undefined,
    OPENCODE_CONFIG_CONTENT: undefined,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
    TMPDIR: temporary,
    // Each history a chat at work takes from what it keeps is held against a full read (`SessionKept.checked`).
    OPENFORGE_KEPT_HISTORY_CHECK: from.OPENFORGE_KEPT_HISTORY_CHECK ?? "1",
    ...(process.platform === "win32" ? { USERPROFILE: home, TMP: temporary, TEMP: temporary } : {}),
  }
}
