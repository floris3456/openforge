export * as CommandsProgram from "./commands-program.js"

import fs from "node:fs"
import path from "node:path"

// The commands of chats run openforge too, as `openforge cpp` or as the start of their sandbox. Where their reads are
// held to a rate (cgroup v2, `io.max`) and a page of the program is in memory no more, a command that asks for it first
// makes the service wait for its held-back read: 2 to 4 s for one page, where a program file of its own took 2 ms
// (workspace task v2k9wjhw8che). So a release's commands get a file of their own, `commands/openforge` beside the
// release's program: a clone, which takes no room and shares no page in memory. It stands for that program in all it
// does (`stand`).

const FOLDER = "commands"
const RELEASES = "releases"

/** The program a `commands/<program>` stands for; undefined for any other file. */
const original = (file: string) =>
  path.basename(path.dirname(file)) === FOLDER
    ? path.join(path.dirname(path.dirname(file)), path.basename(file))
    : undefined

/** Whether `folder` holds the commands' program of a release kept beside that of `program` (`<releases>/<version>/`). */
const beside = (program: string, folder: string) =>
  path.basename(folder) === FOLDER && path.dirname(path.dirname(folder)) === path.dirname(path.dirname(program))

/** The commands' own file and the program it stands for. */
export type Own = { readonly file: string; readonly program: string }

/** Where the commands' own file of `program` belongs: an installed release's on Linux, undefined for any other program. */
export const place = (program: string, platform: NodeJS.Platform = process.platform): Own | undefined =>
  platform === "linux" && path.basename(path.dirname(path.dirname(program))) === RELEASES
    ? { file: path.join(path.dirname(program), FOLDER, path.basename(program)), program }
    : undefined

/** Whether the own file is there, of the program's build: until `make` is through, the commands run the program itself. */
export const ready = (own: Own) => {
  const is = fs.statSync(own.program, { throwIfNoEntry: false })
  const was = fs.statSync(own.file, { throwIfNoEntry: false })
  return !!is && !!was && was.size === is.size && Math.trunc(was.mtimeMs) === Math.trunc(is.mtimeMs)
}

/**
 * Makes the own file when it is missing or of another build, and tells whether it is there. A clone of a program that
 * was just unpacked waits until that is on the disk, seconds on a busy one, so it runs beside the service, never before
 * it answers. False where a file can't be cloned: a copy would take a release's size once more.
 */
export const make = async (own: Own) => {
  if (ready(own)) return true
  const written = `${own.file}.${process.pid}`
  try {
    const is = await fs.promises.stat(own.program)
    await fs.promises.mkdir(path.dirname(own.file), { recursive: true })
    await fs.promises.copyFile(own.program, written, fs.constants.COPYFILE_FICLONE_FORCE)
    await fs.promises.chmod(written, 0o755)
    await fs.promises.utimes(written, is.atime, is.mtime)
    await fs.promises.rename(written, own.file)
    return true
  } catch {
    await fs.promises.rm(written, { force: true }).catch(() => undefined)
    return false
  }
}

/** `PATH` without the folders of such files: a later release's service must not hand on an earlier one's. */
const without = (search: string, program: string) =>
  search
    .split(path.delimiter)
    .filter((folder) => !beside(program, folder))
    .join(path.delimiter)

/**
 * `env` whose PATH finds `file`, the commands' own file of `program`, where it would find `program` itself, by whatever
 * link. A PATH that finds no openforge, or another one, stays as it is.
 */
export const first = <Value extends string | undefined>(
  env: Record<string, Value>,
  own: Own | undefined,
): Record<string, Value | string> => {
  if (!own || !env.PATH) return env
  const search = without(env.PATH, own.program)
  const found = search
    .split(path.delimiter)
    .map((folder) => path.join(folder || ".", path.basename(own.program)))
    .find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile())
  return {
    ...env,
    PATH:
      found && fs.realpathSync(found) === own.program ? `${path.dirname(own.file)}${path.delimiter}${search}` : search,
  }
}

/**
 * At a start: a commands' file takes the name of the program it stands for, so an upgrade knows its release and a service
 * it starts runs from the release's program. What it starts gets a PATH without the commands' folder.
 */
export const stand = (process: { execPath: string; env: Record<string, string | undefined> }) => {
  const program = original(process.execPath)
  if (program && fs.existsSync(program)) process.execPath = program
  if (process.env.PATH) process.env.PATH = without(process.env.PATH, process.execPath)
}
