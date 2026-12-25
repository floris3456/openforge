import { expect, test } from "bun:test"
import { DesktopSession } from "../src/notify/session"

const where = (input: { env?: Record<string, string>; manager?: string; sockets?: string[] }) => ({
  env: { XDG_RUNTIME_DIR: "/run/user/1", ...input.env },
  manager: async () => input.manager,
  sockets: () => input.sockets ?? [],
})
const told = "PATH=/usr/bin\nWAYLAND_DISPLAY=wayland-1\nDISPLAY=:0\nXAUTHORITY=/run/user/1/xauth_a\n"

test("a player that started before the desktop learns of it from the service manager", async () => {
  expect(await DesktopSession.changed(where({ manager: told }), true)).toEqual({
    WAYLAND_DISPLAY: "wayland-1",
    DISPLAY: ":0",
    XAUTHORITY: "/run/user/1/xauth_a",
  })
})

test("a player that outlived its desktop learns of the next one, and of nothing where all is as it was", async () => {
  const env = { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", XAUTHORITY: "/run/user/1/xauth_a" }
  expect(await DesktopSession.changed(where({ env, manager: told }), true)).toEqual({ WAYLAND_DISPLAY: "wayland-1" })
  expect(
    await DesktopSession.changed(where({ env: { ...env, WAYLAND_DISPLAY: "wayland-1" }, manager: told }), true),
  ).toEqual({})
})

test("a player run by hand keeps to the desktop of its terminal", async () => {
  expect(await DesktopSession.changed(where({ env: { DISPLAY: ":5" }, manager: told }), false)).toEqual({})
  expect(await DesktopSession.changed(where({ manager: "DISPLAY=:0" }), false)).toEqual({ DISPLAY: ":0" })
})

test("where nobody tells, the desktop's only socket does, and none of several", async () => {
  const one = ["bus", "wayland-0", "wayland-0.lock"]
  expect(await DesktopSession.changed(where({ sockets: one }), true)).toEqual({ WAYLAND_DISPLAY: "wayland-0" })
  expect(await DesktopSession.changed(where({ manager: "PATH=/bin", sockets: one }), true)).toEqual({
    WAYLAND_DISPLAY: "wayland-0",
  })
  expect(await DesktopSession.changed(where({ sockets: [...one, "wayland-1"] }), true)).toEqual({})
  expect(await DesktopSession.changed(where({ env: { DISPLAY: ":0" }, sockets: one }), true)).toEqual({})
})
