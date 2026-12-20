import { describe, expect, test } from "bun:test"
import { TuiRelaunch } from "../src/tui-relaunch"

describe("what a TUI restarting on a new release opens again", () => {
  const options = { cwd: "/home/bliss", auto: false }

  test("the chat it showed, wherever that chat is", () => {
    expect(TuiRelaunch.args({ sessionID: "ses_a", directory: "devbox:/root/x" }, options)).toEqual([
      "--session",
      "ses_a",
    ])
  })

  // Task 6h5p0kmm5xhz: without it, `openforge devbox:/root/x` came back with no folder for its next chat to enter.
  test("on its home screen, the folder on a machine its next chat is to enter", () => {
    expect(TuiRelaunch.args({ directory: "devbox:/root/x" }, options)).toEqual(["devbox:/root/x"])
  })

  test("on its home screen, nothing more when the folder is the process's own", () => {
    expect(TuiRelaunch.args({ directory: "/home/bliss" }, options)).toEqual([])
    expect(TuiRelaunch.args({}, options)).toEqual([])
  })

  test("another local folder it moved to", () => {
    expect(TuiRelaunch.args({ directory: "/home/bliss/other" }, options)).toEqual(["/home/bliss/other"])
  })

  test("--auto when it ran with it", () => {
    expect(TuiRelaunch.args({ sessionID: "ses_a" }, { ...options, auto: true })).toEqual([
      "--session",
      "ses_a",
      "--auto",
    ])
    expect(TuiRelaunch.args({ directory: "devbox:/root/x" }, { ...options, auto: true })).toEqual([
      "--auto",
      "devbox:/root/x",
    ])
  })
})
