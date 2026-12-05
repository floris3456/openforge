export * as MachineServerAccess from "./server-access.js"

import path from "node:path"
import { type Document, type Entry, Info } from "@opencode/schema/config"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { MachinePlacePath } from "./place-path.js"

// openforge: what a chat on a machine may reach of the computer openforge runs on (the workspace's spec
// remote-machines, its change of 2026-12-05). Unless the install's own config opens it (`machines.server_access`), that
// computer is closed to the chat as it was before the chat's service moved off the machine: its tools don't name
// `local:`, read only the files openforge hands it in openforge's own folders there and change none of them, and its
// project's config starts no code there.

/**
 * The folders whose config is the install's own: its config folder, which a chat on a machine reads on this computer.
 * The system's config folder is the machine's for that chat (`ConfigDiscovery.discover` reads it there).
 */
export const installed = (global: { readonly config: string }) => [global.config]

/**
 * Whether a config entry is the install's own. A project's config is on the machine, where the chat can write, as are
 * the remote user's config folder and the machine's system config folder; an entry with no file
 * (`OPENCODE_CONFIG_CONTENT`, an integration's) is the install's.
 */
export const own = (entry: Entry, folders: ReadonlyArray<string>) =>
  entry.path === undefined || MachinePlacePath.inside(folders, entry.path)

/** Whether the install's own config opens the computer openforge runs on to a chat on a machine. */
export const open = (entries: ReadonlyArray<Entry>, global: { readonly config: string }) => {
  const folders = installed(global)
  return (
    entries.findLast(
      (entry): entry is Document =>
        entry.type === "document" && entry.info.machines?.server_access !== undefined && own(entry, folders),
    )?.info.machines?.server_access === true
  )
}

/**
 * Where openforge hands a chat on a machine files in its own folders, which it may read: `files`, folders whose files
 * it names to the chat one by one (a paired machine's command output), each a file with an unguessable name, so only
 * those named can be read and the folders aren't listed; and `folders`, skills' folders, read whole.
 */
export const handed = (
  global: { readonly data: string; readonly cache: string; readonly config: string },
  project: string,
) => ({
  // `Shell`'s output folder for the project (`ShellRunner.DIRECTORY`).
  files: [path.join(global.data, "shell", project)],
  folders: [
    path.join(global.cache, "skills"),
    path.join(global.config, "project", project, "skill"),
    path.join(global.config, "project", project, "skills"),
  ],
})

/** Whether `file` is inside `folder`, and not `folder` itself. */
export const within = (folder: string, file: string) => {
  const relative = path.relative(folder, file)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/**
 * What a machine project's config named that would act with this service's own powers, on the computer openforge runs
 * on, and was left out for a chat that can't reach that computer: plugins (code this service runs), providers (its
 * keys, sent where the project says), remote MCP servers (its network and stored sign-ins), git references (cloned here
 * with its ssh keys) and a worktree folder (made on this computer's disk). Local MCP servers, formatters and local
 * references stay: they run, or are read, on the machine.
 */
export interface Skipped {
  readonly plugins: string[]
  readonly providers: string[]
  readonly servers: string[]
  readonly references: string[]
  readonly settings: string[]
}

export const skipped = (): Skipped => ({ plugins: [], providers: [], servers: [], references: [], settings: [] })

/** A machine project's config document without what `Skipped` lists, which it records there. */
export const confine = (info: Info, into: Skipped): Info => {
  into.plugins.push(
    ...(info.plugins ?? []).flatMap((plugin) =>
      typeof plugin !== "string" ? [plugin.package] : plugin.startsWith("-") ? [] : [plugin],
    ),
  )
  into.providers.push(...Object.keys(info.providers ?? {}))
  const servers = Object.entries(info.mcp?.servers ?? {})
  into.servers.push(...servers.flatMap(([name, server]) => (server.type === "remote" ? [name] : [])))
  const references = Object.entries(info.references ?? {})
  const git = (entry: (typeof references)[number][1]) =>
    typeof entry === "string" ? !/^[./~]/.test(entry) : "repository" in entry
  into.references.push(...references.flatMap(([name, entry]) => (git(entry) ? [name] : [])))
  if (info.worktree) into.settings.push("worktree")
  return new Info({
    ...info,
    plugins: undefined,
    providers: undefined,
    worktree: undefined,
    references: info.references ? Object.fromEntries(references.filter(([, entry]) => !git(entry))) : undefined,
    mcp: info.mcp
      ? new ConfigMCP.Info({
          ...info.mcp,
          ...(info.mcp.servers
            ? { servers: Object.fromEntries(servers.filter(([, server]) => server.type !== "remote")) }
            : {}),
        })
      : undefined,
  })
}
