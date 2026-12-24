import { dlopen } from "bun:ffi"
import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "./fixture/fixture"

// openforge: what a sound device's library says never reaches the terminal the TUI draws on; it goes to the log, and
// the TUI goes on without the sound. Found 15 Dec 2026 on a Linux machine whose PulseAudio server couldn't be reached
// and whose default ALSA device was unusable: libasound's errors landed below the prompt.

async function run(script: string, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture", script)], {
    cwd: path.join(import.meta.dir, ".."),
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, terminal, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ code, terminal: code === 0 ? "" : terminal }).toEqual({ code: 0, terminal: "" })
  return { answer: JSON.parse(out), terminal }
}

const alsa = (() => {
  if (process.platform !== "linux") return false
  try {
    dlopen("libasound.so.2", { snd_lib_error_set_handler: { args: ["ptr"], returns: "i32" } }).close()
    return true
  } catch {
    return false
  }
})()

test.skipIf(!alsa)(
  "a sound device that can't be opened says nothing on the terminal: its errors are logged",
  async () => {
    await using tmp = await tmpdir()
    const config = path.join(tmp.path, "alsa.conf")
    // No card has this number, and no PulseAudio server is at that socket.
    await Bun.write(config, "pcm.!default { type hw card 99 }\nctl.!default { type hw card 99 }\n")
    const { answer, terminal } = await run("sound-device.ts", {
      ALSA_CONFIG_PATH: config,
      PULSE_SERVER: `unix:${path.join(tmp.path, "no-server")}`,
    })
    expect(terminal).toBe("")
    // Nothing plays, and nothing throws, as with sounds off.
    expect(answer).toMatchObject({ played: null, again: null, started: false })
    expect(JSON.stringify(answer.logged)).toContain("ALSA lib")
  },
)

test.skipIf(!alsa)("a device that worked and can't be opened again says nothing on the terminal either", async () => {
  await using tmp = await tmpdir()
  const { answer, terminal } = await run("sound-reopen.ts", {
    ALSA_CONFIG_PATH: path.join(tmp.path, "alsa.conf"),
    PULSE_SERVER: `unix:${path.join(tmp.path, "no-server")}`,
  })
  expect(terminal).toBe("")
  // It closes between sounds, so each opening can fail; the sound after a failed one plays again.
  // Some releases of the library have words for an opening that works too, as this device has no mixer; Ubuntu 24.04's
  // hasn't.
  expect(answer).toEqual({
    first: { played: true, words: expect.any(Number) },
    failed: { played: false, words: 1 },
    failedAgain: { played: false, words: 1 },
    works: { played: true, words: expect.any(Number) },
  })
})

test.skipIf(process.platform === "win32")(
  "only what is written while the device opens is kept from the terminal",
  async () => {
    const { answer, terminal } = await run("sound-stderr.ts")
    expect(answer).toEqual({ value: 7, said: "the device is busy", thrown: "Error: no device" })
    expect(terminal).toBe("before between after")
  },
)
