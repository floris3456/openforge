export * as MachinePlacePath from "./place-path.js"

import path from "node:path"

// Kept free of other openforge modules: the Location, its environment and the database's path columns read it.

/** A machine name, as `Machines.Name` checks it: never `local`, never a Windows drive. */
const NAME = /^([a-z][a-z0-9-]{1,62}):(\/.*)$/

/** A Location's directory on a machine, `devbox:/root/x`: the machine and the path there. */
export const parse = (directory: string) => {
  const match = NAME.exec(directory)
  if (!match || match[1] === "local") return undefined
  return { machine: match[1], path: match[2] }
}

export const format = (machine: string, directory: string) => `${machine}:${directory}`

/** Whether a stored path names a folder on a machine rather than on this computer. */
export const isMachinePath = (directory: string) => parse(directory) !== undefined

/**
 * The service's own folders: on a Location on a machine, a path inside one stays on the service's disk (its config,
 * the shell output and tool output it keeps, its temp files), and every other path is the machine's. The system's
 * temp folder isn't one: it is /tmp on both computers, and a folder there on the machine is the machine's.
 */
export const roots = (global: {
  readonly data: string
  readonly cache: string
  readonly config: string
  readonly state: string
  readonly tmp: string
  readonly bin: string
  readonly log: string
}) => [global.data, global.cache, global.config, global.state, global.tmp, global.bin, global.log]

/**
 * The folder openforge keeps its own files in on a machine (the worker, ripgrep, snapshots, temp files): apart from
 * the machine's own openforge, and from the service's folders even when both computers share a home path.
 */
export const workerData = (home: string) => path.posix.join(home, ".local", "share", "openforge-worker")

/** openforge: the temp folder of a chat on a machine, there, which its shell and file tools both reach. */
export const temporary = (home: string) => path.posix.join(workerData(home), "tmp")

/**
 * openforge: where a generated image or video goes when no path is asked for: under the temp folder of the chat's own
 * computer, its machine's for a chat on one (`temporary`), so its shell and file tools reach it there.
 */
export const media = (
  global: { readonly tmp: string; readonly home: string },
  location: { readonly machine?: string },
  kind: "images" | "videos",
  session: string,
  name: string,
) =>
  location.machine
    ? path.posix.join(temporary(global.home), kind, session, name)
    : path.join(global.tmp, kind, session, name)

/** openforge: where a chat on a machine finds a tool's whole output that was cut short, there. */
export const toolOutput = (home: string) => path.posix.join(workerData(home), "tool-output")

/** openforge: the machine's copy of a shell command's output, which a chat there reads with its own shell. */
export const output = (home: string, id: string) => path.posix.join(workerData(home), "shell", `${id}.out`)

/** openforge: the note a command may leave for its result, beside that copy. */
export const note = (output: string) => output.replace(/\.out$/, ".pipe")

export const inside = (folders: ReadonlyArray<string>, file: string) =>
  folders.some((folder) => {
    const relative = path.relative(folder, file)
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
  })
