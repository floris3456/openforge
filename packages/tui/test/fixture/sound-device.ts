import { Audio } from "@opentui/core"
import { BUILTIN_SOUNDS } from "../../src/attention"
import * as TuiAudio from "../../src/audio"

// Plays a sound as the TUI does, on the device the environment names, then opens it once more past the TUI's own code,
// as a device that fails later speaks from a thread of the library. Its stdout is what the TUI logged and answered; its
// stderr is what would have landed on the terminal.
const logged: unknown[] = []
TuiAudio.logTo((message, tags) => logged.push({ message, ...tags }))
const sound = await TuiAudio.loadSoundFile(Object.values(BUILTIN_SOUNDS)[0]!)
const played = sound === null ? "not loaded" : TuiAudio.play(sound)
const again = sound === null ? "not loaded" : TuiAudio.play(sound)
const late = Audio.create({ autoStart: false })
late.on("error", () => {})
const started = late.start()
await Bun.write(Bun.stdout, JSON.stringify({ played, again, started, logged }))
process.exit(0)
