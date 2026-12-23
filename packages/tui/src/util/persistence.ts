import path from "path"
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "fs/promises"
import { OpenWrites } from "./open-writes"

export function readText(filePath: string) {
  return readFile(filePath, "utf8")
}

export async function readJson<T>(filePath: string) {
  return JSON.parse(await readFile(filePath, "utf8")) as T
}

export function writeText(filePath: string, content: string) {
  return OpenWrites.track(mkdir(path.dirname(filePath), { recursive: true }).then(() => writeFile(filePath, content)))
}

export function appendText(filePath: string, content: string) {
  return OpenWrites.track(mkdir(path.dirname(filePath), { recursive: true }).then(() => appendFile(filePath, content)))
}

export function writeJsonAtomic(filePath: string, value: unknown) {
  return OpenWrites.track(writeAtomic(filePath, value))
}

async function writeAtomic(filePath: string, value: unknown) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(value)).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  })
  await replace(temporary, filePath).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  })
}

// Windows refuses to rename onto a file that is open, as it briefly is while another TUI reloads it.
async function replace(source: string, target: string, attempt = 0): Promise<void> {
  return rename(source, target).catch(async (error) => {
    if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error
    await Bun.sleep(10)
    return replace(source, target, attempt + 1)
  })
}
