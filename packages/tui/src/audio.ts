import { Audio, type AudioErrorContext, type AudioPlayOptions, type AudioSound } from "@opentui/core"
import { readFile } from "node:fs/promises"
import { SoundOutput } from "./sound-output"

let audio: Audio | null | undefined
let rest: ReturnType<typeof SoundOutput.rest> | undefined
const sounds = new Map<string, Promise<AudioSound | null>>()

function getAudio() {
  if (audio !== undefined) return audio
  // openforge: with no sound server or card here, opening the audio prints libasound's errors over the screen.
  if (!SoundOutput.available()) {
    audio = null
    return null
  }
  try {
    const next = Audio.create({ autoStart: false })
    next.on("error", (error: Error, context: AudioErrorContext) => {
      console.debug("tui audio error", { error, context })
    })
    audio = next
    rest = SoundOutput.rest(next)
    return next
  } catch (error) {
    console.debug("failed to create tui audio", { error })
    audio = null
    return null
  }
}

export function loadSoundFile(file: string) {
  const current = getAudio()
  if (!current) return Promise.resolve(null)
  const cached = sounds.get(file)
  if (cached) return cached
  const task = readFile(file)
    .then((bytes) => current.loadSound(bytes))
    .catch((error) => {
      console.debug("failed to load tui sound", { file, error })
      return null
    })
  sounds.set(file, task)
  return task
}

export function play(sound: AudioSound, options?: AudioPlayOptions) {
  const current = getAudio()
  if (!current) return null
  if (!current.isStarted() && !current.start()) return null
  const voice = current.play(sound, options)
  rest?.played()
  return voice
}

export function dispose() {
  rest?.dispose()
  rest = undefined
  audio?.dispose()
  audio = undefined
  sounds.clear()
}
