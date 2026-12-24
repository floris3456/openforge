// A release archive: one program at its top level, and nothing of when, where or by whom it was packed, so that every
// machine that builds a commit gets the same bytes. `at` is the time its program carries, the commit's, in seconds.
import path from "node:path"
import { $ } from "bun"

export async function pack(program: string, archive: string, at: number) {
  const name = path.basename(program)
  await $`tar --format=ustar --owner=0 --group=0 --numeric-owner --mode=755 --mtime=@${at} -czf ${archive} -C ${path.dirname(program)} ${name}`
  const entries = (await $`tar -tzf ${archive}`.text()).trim().split("\n")
  if (entries.length !== 1 || entries[0] !== name)
    throw new Error(`${archive} must hold only ${name}, found: ${entries.join(", ")}`)
  return archive
}
