import { readFile } from "node:fs/promises"

/**
 * The PID a process wrote to `file`, for a signal. Read before it is written it would be 0, and a signal to 0 goes to the
 * test run's own process group.
 */
export async function pidIn(file: string) {
  const text = (await readFile(file, "utf8")).trim()
  if (!/^[1-9]\d*$/.test(text) || text === "1") throw new Error(`no process's PID in ${file}: ${JSON.stringify(text)}`)
  return Number(text)
}
