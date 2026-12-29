import { describe, expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import path from "node:path"
import { PlayerBrowser } from "../src/notify/browser"
import { Relay } from "../src/notify/relay"
import { DesktopSession } from "../src/notify/session"
import { tmpdir } from "./fixture/tmpdir"

const url = "https://example.com/page?a=1&b=$(id)"

describe("the player's browser", () => {
  const player = (input: { here?: boolean; fails?: boolean }) => {
    const opened: string[] = []
    const browser = PlayerBrowser.create({
      computer: "desk",
      pressed: async () => ({ here: input.here ?? true, terminals: 1 }),
      open: async (url) => {
        if (input.fails) throw new Error(`no browser for ${url}`)
        opened.push(url)
      },
    })
    const ask = (url?: string) => browser.asked({ type: "browser", id: "1", ...(url === undefined ? {} : { url }) })
    return { ask, opened }
  }

  test("opens an address only after a key or click here, once for each", async () => {
    const { ask, opened } = player({})
    expect(await ask(url)).toEqual({ type: "failed" })
    expect(await ask()).toEqual({ type: "where", here: true, terminals: 1 })
    expect(await ask(url)).toEqual({ type: "opened" })
    expect(await ask(url)).toEqual({ type: "failed" })
    expect(opened).toEqual([url])
  })

  test("opens nothing when the click was elsewhere, nor what is no web address", async () => {
    const elsewhere = player({ here: false })
    await elsewhere.ask()
    expect(await elsewhere.ask(url)).toEqual({ type: "failed" })
    const { ask, opened } = player({})
    for (const other of ["file:///etc/hosts", "javascript:alert(1)", "--version"]) {
      await ask()
      expect(await ask(other)).toEqual({ type: "failed" })
    }
    expect([...elsewhere.opened, ...opened]).toEqual([])
  })

  test("says that it failed, never with the address", async () => {
    const { ask } = player({ fails: true })
    await ask()
    expect(await ask(url)).toEqual({ type: "failed" })
  })
})

describe("the system's command", () => {
  test("gets the address as one argument, under systemd in a scope of its own whose name says nothing of it", () => {
    expect(PlayerBrowser.command("darwin", url, false)).toEqual(["open", url])
    expect(PlayerBrowser.command("linux", url, false)).toEqual(["xdg-open", url])
    const scoped = PlayerBrowser.command("linux", url, true)
    expect(scoped.slice(0, 3)).toEqual(["systemd-run", "--user", "--scope"])
    expect(scoped).toContain("--description=Browser")
    expect(scoped.slice(-3)).toEqual(["--", "xdg-open", url])
  })

  test.skipIf(process.platform !== "linux")("that ends with an error opened nothing", async () => {
    await using dir = await tmpdir()
    const log = path.join(dir.path, "opened")
    const command = path.join(dir.path, "xdg-open")
    const before = process.env.PATH
    const stand = async (code: number) => {
      await writeFile(command, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${log}"\nexit ${code}\n`)
      await chmod(command, 0o755)
    }
    process.env.PATH = `${dir.path}:${before}`
    try {
      await stand(0)
      await PlayerBrowser.open(url, false)
      await stand(3)
      const error = await PlayerBrowser.open(url, false).then(
        () => undefined,
        (error: Error) => error.message,
      )
      expect(error).toContain("exited with 3")
      expect(error).not.toContain("example.com")
      expect(await Bun.file(log).text()).toBe(`${url}\n${url}\n`)
    } finally {
      process.env.PATH = before
    }
  })

  test("knows the desktop by all the service manager tells its programs", () => {
    const told = "PATH=/usr/bin\nXDG_CURRENT_DESKTOP=KDE\nWAYLAND_DISPLAY=wayland-0\nODD=$'a b'\nEMPTY=\n"
    expect(DesktopSession.parse(told)).toEqual({
      PATH: "/usr/bin",
      XDG_CURRENT_DESKTOP: "KDE",
      WAYLAND_DISPLAY: "wayland-0",
    })
  })
})

test("a relay passes an address to its player and the answer back, and has no browser for a player from before", async () => {
  const written: unknown[] = []
  const relay = Relay.clipboard((line) => written.push(line))
  relay.said(Relay.decode(Relay.playerAlive(undefined, "desk"))!)
  expect(await relay.player()).toBeUndefined()
  const browser = relay.browser()
  expect(browser?.computer).toBe("desk")
  const ask = { type: "browser", id: "7", url } as const
  const answer = browser!.asked(ask)
  expect(written).toEqual([ask])
  relay.said(Relay.decode(Relay.encode({ type: "browser_reply", id: "7", reply: { type: "opened" } }))!)
  expect(await answer).toEqual({ type: "opened" })

  const older = Relay.clipboard(() => {})
  older.said({ type: "alive", clipboard: "desk" })
  await older.player()
  expect(older.browser()).toBeUndefined()
})
