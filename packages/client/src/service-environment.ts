export * as ServiceEnvironment from "./service-environment.js"

// What the background service is started with. It serves every client, so nothing that belongs to the one client that
// happens to start it may reach it: a TUI with OPENCODE_DISABLE_AUTOUPDATE=1 once started a service that then never
// updated for anyone. The rest of the environment is the user's and passes: provider keys and whatever a config names
// with {env:…}, proxies and certificates, SSH_AUTH_SOCK, the XDG folders, and the OPENCODE_* settings only a server
// acts on. No list could name all of those, so this one names what stays with the client. What the service's own
// configuration sets (`openforge service set env`) is passed besides, whatever its name.
// Node APIs only, as the Promise client loads no Effect.

import type { Info } from "./service.js"
import { headers, serviceUser } from "./service-probe.js"

/** What the client that starts a service tells that one service; each start sets its own. */
const start: ReadonlySet<string> = new Set([
  "OPENCODE_PTY_HANDOFF",
  "OPENFORGE_SERVICE_ENVIRONMENT",
  "OPENFORGE_SERVICE_START",
  "OPENFORGE_UPGRADE_SWITCH",
])

/** Settings a client acts on itself, and what marks one client or one chat's command. */
const client: ReadonlySet<string> = new Set([
  "AGENT",
  "AI_AGENT",
  "OPENCODE",
  "OPENCODE_CLIENT",
  "OPENCODE_CLI_CONFIG_CONTENT",
  "OPENCODE_DIRECT_TRACE",
  "OPENCODE_DISABLE_AUTOUPDATE",
  "OPENCODE_DRIVE",
  "OPENCODE_EDITOR_SSE_PORT",
  "OPENCODE_FAST_BOOT",
  "OPENCODE_LOG_LEVEL",
  "OPENCODE_PASSWORD",
  "OPENCODE_PRINT_LOGS",
  "OPENCODE_ROUTE",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_SESSION_ID",
  "OPENCODE_SHOW_TTFD",
  "OPENCODE_SSH_ASKPASS_PORT",
  "OPENCODE_SSH_ASKPASS_TOKEN",
  "OPENCODE_STORY",
  "OPENCODE_STORY_MEDIA",
  "OPENCODE_TERMINAL",
  "OPENCODE_TUI_CHANNEL",
  "OPENCODE_ZED_DB",
  "OPENFORGE_CPP_TOKEN",
  "OPENFORGE_CPP_URL",
  "OPENFORGE_MACHINE",
  "OPENFORGE_PLAYER_CHECK_MS",
  "OPENFORGE_RELAY_QUIET_MS",
  "OPENFORGE_TARGET_PASSWORD",
  "OPENFORGE_TEST_TERMINAL",
  "OPENFORGE_TUI_DRAFTS",
  "OPENTUI_NOTIFICATION_PROTOCOL",
  "CLAUDE_CODE_SSE_PORT",
])

/** The terminal a client runs in. */
const terminal =
  /^(TERM|COLORTERM|COLORFGBG|COLUMNS|LINES|WINDOWID|STY|GPG_TTY|TMUX(_PANE)?|TERM_(PROGRAM|PROGRAM_VERSION|SESSION_ID|FEATURES)|LC_TERMINAL(_VERSION)?|SSH_(TTY|CLIENT|CONNECTION)|VTE_VERSION|WT_(SESSION|PROFILE_ID)|ZED_TERM|(KITTY|WEZTERM|ITERM|ALACRITTY|GHOSTTY|KONSOLE)_.*)$/

/** Settings the service has too, so a client says that its own don't reach it. */
export const settings = ["OPENCODE_DISABLE_AUTOUPDATE", "OPENCODE_LOG_LEVEL"] as const

/** Set for a service whose environment this module made; one started by an older client is cleaned by the service. */
export const marker = "OPENFORGE_SERVICE_ENVIRONMENT"

export type Variables = Readonly<Record<string, string | undefined>>

/** Whether a variable belongs to the client that has it rather than to the service it starts. */
export function clients(name: string) {
  return client.has(name) || start.has(name) || terminal.test(name)
}

/** `variables` without those that belong to a client. */
export function clean(variables: Variables) {
  return Object.fromEntries(
    Object.entries(variables).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !clients(entry[0]),
    ),
  )
}

// The environment of the service this process last stopped to replace it, by registration file, until the next one runs.
const replaced = new Map<string, Variables>()

/**
 * Before a service is replaced: keeps its environment for the next one, so a replacement runs as the service before it
 * did, whoever replaces it. One that can't say it (an older release, or one that does not answer) changes nothing: a
 * release switch that rolls back stops such a service, and the old release still gets the environment it had.
 */
export async function keep(file: string, info: Info, timeout: number) {
  const variables = await read(info, timeout).catch(() => undefined)
  if (variables !== undefined) replaced.set(file, variables)
}

/** Once the next service runs, or when a service is stopped for good. */
export function forget(file: string) {
  replaced.delete(file)
}

/** What a service registered at `file` is started with: the replaced service's environment, else this process's. */
export function variables(file: string, configured: Variables) {
  return { ...clean(replaced.get(file) ?? process.env), ...configured, [marker]: "1" }
}

/**
 * In a service, before anything reads its environment: takes out what a client of an older release, which passes on its
 * whole environment, left in. `started` is whether a client started it: what runs `serve --service` directly chose the
 * environment for it.
 */
export function adopt(started: boolean) {
  const made = process.env[marker] !== undefined
  delete process.env[marker]
  if (!started || made) return
  // The older client's switch told this service to skip its lock and to take the terminals over: both still count.
  for (const name of Object.keys(process.env).filter((name) => clients(name) && !start.has(name)))
    delete process.env[name]
}

async function read(info: Info, timeout: number) {
  const response = await fetch(new URL("/api/experimental/service/environment", info.url), {
    headers: headers({
      url: info.url,
      auth:
        info.password === undefined
          ? undefined
          : { type: "basic", username: serviceUser(info.version), password: info.password },
    }),
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) return
  const body: unknown = await response.json()
  if (typeof body !== "object" || body === null || !("data" in body)) return
  if (typeof body.data !== "object" || body.data === null || !("variables" in body.data)) return
  const variables = body.data.variables
  if (typeof variables !== "object" || variables === null) return
  return Object.fromEntries(
    Object.entries(variables).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}
