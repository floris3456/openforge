export * as TestIsolation from "./isolation"

import path from "path"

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
    TMPDIR: temporary,
    ...(process.platform === "win32" ? { USERPROFILE: home, TMP: temporary, TEMP: temporary } : {}),
  }
}
