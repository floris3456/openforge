import { randomUUID } from "node:crypto"
import { link, readdir, readFile, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { Info } from "./service.js"
import { same } from "./service-probe.js"
import { ServiceProcess } from "./service-process.js"

const ASIDE = ".ended"

/**
 * openforge: removes the registration of a service that has ended, and only that one. The next service may register at
 * any moment since, so the file is taken aside whole before it is read: one read in place and then removed could be the
 * next one's by then, which stops itself once its registration is gone.
 */
export async function unregister(file: string, ended: Info) {
  if (names(await text(file), ended)) {
    const aside = `${file}.${randomUUID()}${ASIDE}`
    if (await done(rename(file, aside))) {
      // The next service's after all: back it goes, unless a newer one is there.
      if (!names(await text(aside), ended)) await putBack(aside, file)
      await rm(aside, { force: true })
    }
  }
  await clear(file, ended)
}

/**
 * Removes what a process that ended between taking a registration aside and removing it left behind, such as a service
 * told to stop twice, which exits at once: each holds a service's password. One whose service runs stays while no other
 * is registered: that service takes it back (`takeBack`).
 */
export async function clear(file: string, ended?: Info) {
  for (const aside of await asides(file)) {
    const info = parse(await text(aside))
    if (info && !(ended && same(info, ended)) && (await ServiceProcess.lives(aside, info)))
      if ((await text(file)) === undefined) continue
    await rm(aside, { force: true })
  }
}

/** Puts the registration of the running service `own` back where a process took it aside and ended before it did. */
export async function takeBack(file: string, own: Info) {
  for (const aside of await asides(file)) {
    if (!names(await text(aside), own)) continue
    await putBack(aside, file)
    await rm(aside, { force: true })
  }
}

const asides = (file: string) =>
  readdir(dirname(file)).then(
    (found) =>
      found
        .filter((name) => name.startsWith(basename(file) + ".") && name.endsWith(ASIDE))
        .map((name) => join(dirname(file), name)),
    () => [],
  )

const putBack = (aside: string, file: string) =>
  link(aside, file).catch((error: NodeJS.ErrnoException) =>
    // A disk without hard links.
    error.code === "EEXIST" ? undefined : done(rename(aside, file)),
  )

const text = (file: string) => readFile(file, "utf8").catch(() => undefined)

const done = (work: Promise<void>) =>
  work.then(
    () => true,
    () => false,
  )

function names(registration: string | undefined, info: Info) {
  const found = parse(registration)
  return found !== undefined && same(found, info)
}

function parse(registration: string | undefined) {
  if (registration === undefined) return undefined
  try {
    const found = JSON.parse(registration) as Info | null
    return Number.isInteger(found?.pid) ? found! : undefined
  } catch {
    return undefined
  }
}
