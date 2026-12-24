import { expect, test } from "bun:test"
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clear, takeBack, unregister } from "../src/service-unregister"

const service = (pid: number) => ({ id: `service-${pid}`, version: "test", url: `http://127.0.0.1:${pid}`, pid })
const [ended, next] = [service(1001), service(1002)]

async function folder() {
  const directory = await mkdtemp(join(tmpdir(), "service-unregister-"))
  const file = join(directory, "service.json")
  return {
    file,
    /** As a service registers: whole, over what is there. */
    register: async (info: typeof ended) => {
      await writeFile(file + ".tmp", JSON.stringify(info))
      await rename(file + ".tmp", file)
    },
    /** As a process leaves it that ends between taking a registration aside and removing it. */
    aside: (info: typeof ended) => writeFile(`${file}.${info.id}.ended`, JSON.stringify(info), { mode: 0o600 }),
    files: async () => (await readdir(directory)).sort(),
    [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }),
  }
}

test("removes an ended service's registration, and leaves another's and a missing one alone", async () => {
  await using here = await folder()
  await here.register(ended)
  await unregister(here.file, ended)
  expect(await here.files()).toEqual([])
  await unregister(here.file, ended)
  await here.register(next)
  await unregister(here.file, ended)
  expect(await Bun.file(here.file).json()).toEqual(next)
  expect(await here.files()).toEqual(["service.json"])
})

test("a service that registers while its predecessor's registration is removed stays registered", async () => {
  await using here = await folder()
  for (let round = 0; round < 500; round++) {
    await here.register(ended)
    await writeFile(here.file + ".next", JSON.stringify(next))
    const removed = unregister(here.file, ended)
    // At another moment of the removal each round.
    for (let turn = round % 10; turn > 0; turn--) await new Promise((resolve) => setImmediate(resolve))
    await rename(here.file + ".next", here.file)
    await removed
    expect(await here.files()).toEqual(["service.json"])
    expect(await Bun.file(here.file).json()).toEqual(next)
  }
})

// The process that takes a registration aside can end before it has removed it or put it back.
test("what a process that ended left aside of a service that is gone goes with the next removal", async () => {
  await using here = await folder()
  await here.aside(ended)
  await unregister(here.file, ended)
  expect(await here.files()).toEqual([])

  const gone = { ...next, pid: await exited() }
  await here.aside(gone)
  await here.register(ended)
  await unregister(here.file, ended)
  expect(await here.files()).toEqual([])
})

test("a running service's registration left aside stays for it, takes its place again, and goes once another has it", async () => {
  await using here = await folder()
  const running = { ...next, pid: process.pid }
  await here.aside(running)
  await unregister(here.file, ended)
  expect(await here.files()).toEqual([`service.json.${running.id}.ended`])

  await takeBack(here.file, running)
  expect(await here.files()).toEqual(["service.json"])
  expect(await Bun.file(here.file).json()).toEqual(running)

  await here.aside(running)
  await here.register(ended)
  await takeBack(here.file, running)
  expect(await here.files()).toEqual(["service.json"])
  expect(await Bun.file(here.file).json()).toEqual(ended)

  await here.aside(running)
  await clear(here.file)
  expect(await here.files()).toEqual(["service.json"])
  expect(await Bun.file(here.file).json()).toEqual(ended)
})

async function exited() {
  const child = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" })
  await child.exited
  return child.pid
}
