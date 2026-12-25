import { ServiceEnvironment } from "@opencode/client/service-environment"
import { expect, test } from "bun:test"
import path from "node:path"

// Every OPENCODE_*, OPENFORGE_*, OPENTUI_* and OTUI_* variable the product reads belongs either to one client
// (packages/client/src/service-environment.ts), which then never passes it to a service it starts, or to the service,
// listed here. A new variable fails this test until someone decided which: one that a client acts on, or that marks
// one client, chat or start, is the client's.
const service = [
  // Which files this install uses: a client and its service must agree.
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DB",
  "OPENCODE_DISABLE_CHANNEL_DB",
  "OPENCODE_TEST_HOME",
  "OPENFORGE_RELEASE_URL",
  // A provider's key.
  "OPENCODE_API_KEY",
  // Only a server acts on these.
  "OPENCODE_CLAUDE_PATH",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_PROJECT_DISABLE",
  "OPENCODE_DISABLE_CLAUDE_CODE",
  "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
  "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS",
  "OPENCODE_DISABLE_FFF",
  "OPENCODE_DISABLE_GZIP",
  "OPENCODE_DISABLE_MODELS_FETCH",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_FLAGS",
  "OPENCODE_GIT_BASH_PATH",
  "OPENCODE_MODELS_PATH",
  "OPENCODE_MODELS_URL",
  "OPENCODE_REPO_CLONE_GITHUB_BASE_URL",
  "OPENCODE_SERVICE_BIND_TIMEOUT_MS",
  "OPENCODE_SERVICE_REGISTRATION_INTERVAL_MS",
  "OPENCODE_SIMULATE",
  // openforge: new in v2.6.7: the folder a service built from source reads the web app from.
  "OPENCODE_WEB_DIR",
  "OPENFORGE_KEPT_HISTORY_CHARS",
  "OPENFORGE_KEPT_HISTORY_CHECK",
  "OPENFORGE_MEDIA_WORKER_BUSY_MS",
  "OPENFORGE_OPENAI_CALLBACK_PORTS",
  "OPENFORGE_STALL_MS",
  "OPENFORGE_STEP_READS_MAX_AGE_MS",
  "OPENFORGE_STORE_THREAD",
  "OPENFORGE_TEST_IMAGE_LIMITS",
  "OPENFORGE_UPDATE_INTERVAL_MS",
  "OPENFORGE_WORKER_DIR",
  "OPENFORGE_WORKER_VERSION",
  // About this computer (its file watches, where a build unpacked its parts), so the same for every client.
  "OPENCODE_DISABLE_FILEWATCHER",
  "OPENCODE_FILEWATCHER_DISABLE",
  "OPENCODE_NODE_ASSETS_DIR",
  "OPENCODE_NODE_PTY_PATH",
  "OPENCODE_PARCEL_WATCHER_PATH",
  "OPENCODE_PHOTON_WASM_PATH",
  "OPENCODE_PTY_BIN",
  "OPENCODE_RIPGREP_PATH",
  // No variable: what a saved script's file starts with (packages/core/src/codemode/snapshot-file.ts).
  "OPENCODE_CODEMODE_SNAPSHOT",
]

test("each of the product's own variables is a client's or the service's, never undecided", async () => {
  const packages = path.join(import.meta.dir, "../..")
  const names = new Set<string>()
  for (const name of ["ai", "cli", "client", "core", "plugin", "runner", "sandbox", "server", "tui", "util"])
    for await (const file of new Bun.Glob("src/**/*.{ts,tsx}").scan(path.join(packages, name))) {
      if (file.includes(".test.") || file.endsWith("service-environment.ts")) continue
      const text = await Bun.file(path.join(packages, name, file)).text()
      for (const match of text.matchAll(
        /(?:\benv(?:ironment)?\??\.|\benv(?:ironment)?\??\.?\[?["']|(?:= |\()["'])((?:OPENCODE|OPENFORGE|OPENTUI|OTUI)_[A-Z0-9_]+)\b/g,
      ))
        names.add(match[1])
    }
  expect(names.size).toBeGreaterThan(40)
  const undecided = [...names].filter((name) => !ServiceEnvironment.clients(name) && !service.includes(name))
  expect(undecided.toSorted()).toEqual([])
  expect(service.filter(ServiceEnvironment.clients)).toEqual([])
})

// An agent's command may start the service (`openforge service restart`), which people's own terminals then come from.
test("what marks an agent's command is a client's", async () => {
  const shell = await Bun.file(path.join(import.meta.dir, "../../core/src/tool/plugin/shell.ts")).text()
  const marks = [...shell.matchAll(/\binvocation\.env(?:\.|\[["'])(\w+)(?:["']\])?\s*(?:\|\||\?\?)?=(?!=)/g)].map(
    (match) => match[1],
  )
  expect(marks).toContain("OPENCODE_SESSION_ID")
  // Each is set by its name, so that the line above finds it; the token to CLIProxyPacer is the one group.
  expect(shell.match(/Object\.assign\(invocation\.env, .*/g)).toEqual(["Object.assign(invocation.env, cpp?.env)"])
  expect(marks.filter((name) => !ServiceEnvironment.clients(name))).toEqual([])
})
