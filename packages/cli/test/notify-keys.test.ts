import { expect, test } from "bun:test"
import { statSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { Keys } from "../src/notify/keys"

test.skipIf(process.platform !== "linux")("a key is seen when it is read, in a terminal opened later too", async () => {
  const keys = await Keys.watch()
  expect(keys).toBeDefined()
  const said = Promise.withResolvers<string>()
  const text = { all: "" }
  const child = Bun.spawn(["sh", "-c", "stty raw -echo; tty; exec cat >/dev/null"], {
    terminal: {
      data(_, data) {
        text.all += new TextDecoder().decode(data)
        const tty = text.all.match(/\/dev\/pts\/\d+(?=\r|\n)/)?.[0]
        if (tty !== undefined) said.resolve(tty)
      },
    },
  })
  try {
    const tty = await said.promise
    for (const _ of [1, 2]) {
      const before = Date.now()
      child.terminal!.write("k")
      while ((keys!(tty)?.at ?? 0) < before && Date.now() - before < 2_000) await Bun.sleep(5)
      expect(keys!(tty)?.at).toBeGreaterThanOrEqual(before)
      await Bun.sleep(100)
    }
    expect(keys!("/dev/pts/none")).toBeUndefined()
  } finally {
    child.kill()
  }
})

test("events are read one after another, with a name's padding taken off", () => {
  const event = (watch: number, mask: number, name: string) => {
    const bytes = Buffer.alloc(16 + (name ? 16 : 0))
    bytes.writeInt32LE(watch, 0)
    bytes.writeUInt32LE(mask, 4)
    bytes.writeUInt32LE(bytes.length - 16, 12)
    bytes.write(name, 16)
    return bytes
  }
  expect(Keys.events(Buffer.concat([event(3, 1, ""), event(1, 0x100, "12"), event(4, 1, "")]))).toEqual([
    { watch: 3, mask: 1, name: "" },
    { watch: 1, mask: 0x100, name: "12" },
    { watch: 4, mask: 1, name: "" },
  ])
})

test.skipIf(process.platform !== "linux")("closing the watch removes the /dev/pts inotify watch", async () => {
  const watchesPts = async () => {
    const ino = statSync("/dev/pts").ino.toString(16)
    const fds = await readdir("/proc/self/fd").catch(() => [])
    for (const fd of fds) {
      const info = await readFile(`/proc/self/fdinfo/${fd}`, "utf8").catch(() => "")
      if (new RegExp(`^inotify\\b.*\\bino:${ino}\\b`, "m").test(info)) return true
    }
    return false
  }
  const keys = await Keys.watch()
  expect(keys).toBeDefined()
  expect(await watchesPts()).toBe(true)
  ;(keys as { close?: () => void }).close?.()
  const deadline = Date.now() + 2_000
  while ((await watchesPts()) && Date.now() < deadline) await Bun.sleep(20)
  expect(await watchesPts()).toBe(false)
})
