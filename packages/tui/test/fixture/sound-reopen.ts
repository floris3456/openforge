import { renameSync, writeFileSync } from "node:fs"
import { Audio, type AudioSetupOptions } from "@opentui/core"
import { BUILTIN_SOUNDS } from "../../src/attention"
import * as TuiAudio from "../../src/audio"

// Plays sounds as the TUI does on a device that works, then can't be opened, then works again; the device closes after
// each sound, as it does in the TUI once none has played for a while. Its stdout is what each sound came to and how
// often the library's words were logged; its stderr is what would have landed on the terminal.
const config = process.env.ALSA_CONFIG_PATH!
const device = (type: string) => {
  // A new file each time: libasound reads its configuration again only when it sees another one.
  writeFileSync(`${config}.new`, `pcm.!default { ${type} }\nctl.!default { type hw card 99 }\n`)
  renameSync(`${config}.new`, config)
}
const opened: Audio[] = []
const create = Audio.create
Audio.create = (options?: AudioSetupOptions) => {
  const audio = create.call(Audio, options)
  opened.push(audio)
  return audio
}
const logged: string[] = []
TuiAudio.logTo((_, tags) => logged.push(JSON.stringify(tags)))

device("type null")
const sound = await TuiAudio.loadSoundFile(Object.values(BUILTIN_SOUNDS)[0]!)
const play = () => {
  logged.length = 0
  const played = sound !== null && TuiAudio.play(sound) !== null
  const words = logged.filter((line) => line.includes("ALSA lib")).length
  for (const audio of opened) if (audio.isStarted()) audio.stop()
  return { played, words }
}
const first = play()
device("type hw card 99")
const failed = play()
const failedAgain = play()
device("type null")
const works = play()
await Bun.write(Bun.stdout, JSON.stringify({ first, failed, failedAgain, works }))
process.exit(0)
