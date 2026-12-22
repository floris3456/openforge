export * as Speaker from "./speaker"

import { Audio, type AudioSound } from "@opentui/core"
import { Attention } from "@opencode/schema/attention"
import { collect } from "@opencode/tui/sound-errors"
import { SoundOutput } from "@opencode/tui/sound-output"
import { errorMessage } from "../util/error"

// How `openforge notify` plays a sound: OpenTUI's audio, as the TUI plays its own, with no external player.

export interface Speaker {
  /** Plays the sound `key`, decoding `bytes` the first time; rejects with why it can't. */
  play(key: string, bytes: () => Promise<Uint8Array>, volume: number): Promise<void>
  dispose(): void
}

/** What of OpenTUI's audio the speaker uses. */
type Output = Pick<Audio, "isStarted" | "start" | "stop" | "loadSound" | "play" | "dispose"> & {
  on(event: "error", listener: (error: Error) => void): unknown
  getStats(): { readonly voicesActive: number } | null
}

/**
 * `available`: whether this machine has anywhere to play a sound. Without one the audio is never opened: on Linux it
 * would print libasound's errors to the terminal. The tests give their own `create` and `restMs`.
 */
export function openTui(
  input: { readonly available?: () => boolean; readonly create?: () => Output; readonly restMs?: number } = {},
): Speaker {
  const available = input.available ?? (() => SoundOutput.available())
  const create = input.create ?? ((): Output => Audio.create({ autoStart: false }))
  const state = {
    audio: undefined as Output | undefined,
    rest: undefined as ReturnType<typeof SoundOutput.rest> | undefined,
    error: "",
  }
  const sounds = new Map<string, AudioSound>()
  const audio = () => {
    if (state.audio !== undefined) return state.audio
    const created = create()
    // Audio says why a call returned null or false only through this event.
    created.on("error", (error: Error) => {
      state.error = error.message
    })
    state.audio = created
    state.rest = SoundOutput.rest(created, input.restMs)
    return created
  }
  const why = (fallback: string) => (state.error === "" ? fallback : state.error)
  return {
    async play(key, bytes, volume) {
      if (!available()) throw new Error("this machine has no sound device (no PulseAudio server or ALSA card)")
      const current = audio()
      const known = sounds.get(key)
      const sound = known ?? current.loadSound(await bytes())
      if (sound === null) throw new Error(`the sound could not be decoded (${why("unknown format")})`)
      sounds.set(key, sound)
      // The device opens with a sound and closes once none has played for a while; after a failure the next sound tries
      // again. What its library says as it opens is part of why, not lines of its own on the terminal.
      if (!current.isStarted()) {
        const { value: started, said } = collect(() => current.start())
        if (!started) throw new Error(`no sound device could be opened (${why("none")})${said && `\n${said}`}`)
      }
      if (current.play(sound, { volume }) === null)
        throw new Error(`the sound could not be played (${why("no voice")})`)
      state.rest?.played()
    },
    dispose() {
      state.rest?.dispose()
      state.audio?.dispose()
      state.audio = undefined
      sounds.clear()
    },
  }
}

/**
 * Hands each sound to a command instead (hidden `--sound-command`): it gets the sound's name or file and the volume as
 * arguments and the sound's bytes on stdin. A recording stand-in on a machine without a sound device uses it.
 */
export function command(words: readonly string[]): Speaker {
  return {
    async play(key, bytes, volume) {
      const child = Bun.spawn([...words, key, String(volume)], {
        stdin: await bytes(),
        stdout: "ignore",
        stderr: "pipe",
      })
      const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
      if (code !== 0) throw new Error(`${words[0]} exited with ${code}: ${stderr.trim().split("\n").at(-1) ?? ""}`)
    },
    dispose() {},
  }
}

/**
 * Plays a sound the TUI named: the custom file it set, which the source gets (from the relay, or from disk on this
 * machine), else the built-in sound it named by ID, else its kind's, both from this install. A custom file that can't
 * be had plays the built-in sound instead. Answers what was played.
 */
export function player(input: {
  readonly speaker: Speaker
  readonly volume: number
  /** A built-in sound's file. */
  readonly builtin: (id: Attention.SoundID) => string
  readonly custom: (file: string) => Promise<Uint8Array>
}) {
  const play = (id: Attention.SoundID) =>
    input.speaker.play(id, () => Bun.file(input.builtin(id)).bytes(), input.volume).then(() => id)
  return async (sound: Attention.Sound) => {
    const builtin = () => play(sound.id ?? Attention.kindSounds[sound.name])
    const file = sound.file
    if (file === undefined) return builtin()
    const custom = await input.speaker
      .play(`file:${file}`, () => input.custom(file), input.volume)
      .then(
        () => undefined,
        (error: unknown) => errorMessage(error),
      )
    if (custom === undefined) return file
    return builtin().then((id) => `${id} (built-in; ${file} did not play: ${custom})`)
  }
}
