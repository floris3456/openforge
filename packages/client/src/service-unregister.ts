import { randomUUID } from "node:crypto"
import { link, readFile, rename, rm } from "node:fs/promises"
import type { Info } from "./service.js"
import { same } from "./service-probe.js"

/**
 * openforge: removes the registration of a service that has ended, and only that one. The next service may register at
 * any moment since, so the file is taken aside whole before it is read: one read in place and then removed could be the
 * next one's by then, which stops itself once its registration is gone.
 */
export async function unregister(file: string, ended: Info) {
  if (!names(await text(file), ended)) return
  const aside = `${file}.${randomUUID()}.ended`
  if (!(await done(rename(file, aside)))) return
  // The next service's after all: back it goes, unless a newer one is there.
  if (!names(await text(aside), ended))
    await link(aside, file).catch((error: NodeJS.ErrnoException) =>
      // A disk without hard links.
      error.code === "EEXIST" ? undefined : done(rename(aside, file)),
    )
  await rm(aside, { force: true })
}

const text = (file: string) => readFile(file, "utf8").catch(() => undefined)

const done = (work: Promise<void>) =>
  work.then(
    () => true,
    () => false,
  )

function names(registration: string | undefined, info: Info) {
  if (registration === undefined) return false
  try {
    return same(JSON.parse(registration), info)
  } catch {
    return false
  }
}
