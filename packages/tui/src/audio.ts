import { Audio, type AudioErrorContext, type AudioPlayOptions, type AudioSound } from "@opentui/core"
import { readFile } from "node:fs/promises"
import { collect } from "#sound-errors"
import { SoundOutput } from "./sound-output"

type Log = (message: string, tags: Readonly<Record<string, unknown>>) => void

// Until the TUI gives its log.
let log: Log = (message, tags) => console.debug(message, tags)

/** openforge: where what goes wrong with the sound is written; never to the terminal. */
export function logTo(to: Log) {
  log = to
}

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
      log("tui audio error", { error: error.message, context })
    })
    audio = next
    rest = SoundOutput.rest(next)
    return next
  } catch (error) {
    log("failed to create tui audio", { error })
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
      log("failed to load tui sound", { file, error })
      return null
    })
  sounds.set(file, task)
  return task
}

export function play(sound: AudioSound, options?: AudioPlayOptions) {
  const current = getAudio()
  if (!current) return null
  if (!current.isStarted() && !start(current)) return null
  const voice = current.play(sound, options)
  rest?.played()
  return voice
}

function start(current: Audio) {
  const { value: started, said } = collect(() => current.start())
  if (said) log("the sound device's own words", { started, said })
  return started
}

export function dispose() {
  rest?.dispose()
  rest = undefined
  audio?.dispose()
  audio = undefined
  sounds.clear()
}
