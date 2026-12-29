export * as Clip from "./clip.js"

import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Option, Schema, Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { FileStore } from "./file-store.js"

// A video or a sound file handed in for review (CLIProxyPacer's `docs/pacer/MEMORY.md`, "A video or a sound file"), for
// the task tool's items and `openforge cpp hand-in`'s alike. The computer the file lies on makes a small version to play,
// stills, a sound's wave and the speech with ffmpeg; they and the original go to the project's file store, and last the
// clip is registered with CLIProxyPacer. From then on its checksum is handed in as a picture's is. Until then nobody knows of it: a hand-in
// that is ended leaves at most files in the store that nothing names, which it lets go of by itself.

/** The most ffmpeg may say of an error. */
const MAX_ERROR_BYTES = 64 * 1024
/** Where a clip's files lie in the store, which keeps files of one folder together. */
const FOLDER = "review-clips"

/** CLIProxyPacer's answer whether a project takes clips, and what is to be made of one. */
export const Asked = Schema.Union([
  Schema.Struct({
    on: Schema.Literal(true),
    stills: Schema.Finite,
    still_side: Schema.Finite,
    small: Schema.Struct({ side: Schema.Finite, crf: Schema.Finite }),
    row_side: Schema.Finite,
    speech_piece_s: Schema.Finite,
  }),
  Schema.Struct({
    on: Schema.Literal(false),
    why: Schema.String,
    /** `switched_off`: videos and sound files are then what they were before, no file of a review. */
    reason: Schema.optional(Schema.String),
  }),
])
export type Asked = typeof Asked.Type
type Wanted = Extract<Asked, { readonly on: true }>

/** Why a file isn't handed in, and whether the same call may go through later. */
export class Refused extends Schema.TaggedError<Refused>()("Clip.Refused", {
  message: Schema.String,
  again: Schema.Boolean,
}) {}

/** The computer the file lies on: this one, or one whose files and programs are reached from here. */
export interface Computer {
  /** Its files are this process's own. */
  readonly local: boolean
  readonly spawner: ChildProcessSpawner["Service"]
  readonly path: path.PlatformPath
  readonly read: (file: string) => Stream.Stream<Uint8Array, unknown>
  /** The names in a folder. */
  readonly list: (folder: string) => Effect.Effect<ReadonlyArray<string>, unknown>
  readonly mkdir: (folder: string) => Effect.Effect<void, unknown>
  readonly remove: (folder: string) => Effect.Effect<void, unknown>
  /** The folder for its temporary files. */
  readonly temporary: Effect.Effect<string>
}

/** CLIProxyPacer, as the hand-in reaches it for its project. */
export interface Server {
  /** Undefined from one that knows no clips. */
  readonly asked: Effect.Effect<Asked | undefined, Refused>
  /** Whether it knows a file by its checksum. */
  readonly known: (sha256: string) => Effect.Effect<boolean, Refused>
  /** Keeps the row's picture, as any picture. */
  readonly row: (bytes: Uint8Array<ArrayBuffer>, sha256: string) => Effect.Effect<void, Refused>
  readonly store: FileStore.Call
  readonly register: (sha256: string, clip: Registered) => Effect.Effect<void, Refused>
}

/** A clip as it is registered; the project is the server's to add. */
export interface Registered {
  readonly mime: string
  readonly bytes: number
  readonly ms: number
  readonly video?: {
    readonly width: number
    readonly height: number
    readonly fps: readonly [number, number]
    readonly frames: number
  }
  readonly sound: boolean
  readonly row: string
  readonly small: { readonly sha256: string; readonly mime: string }
  readonly stills?: ReadonlyArray<{ readonly sha256: string; readonly frame: number }>
  readonly wave?: { readonly sha256: string; readonly mime: string }
  readonly speech?: ReadonlyArray<{ readonly sha256: string; readonly mime: string }>
}

/** What ffprobe finds in a clip. */
export interface Measured {
  readonly mime: string
  /** Undefined where the file doesn't say how long it is. */
  readonly ms: number | undefined
  readonly video?: NonNullable<Registered["video"]> & {
    /** Its pixels aren't square: they are made so. */
    readonly stretched: boolean
  }
  readonly sound: boolean
}

const needsFfmpeg = (computer: Computer) =>
  `${computer.local ? "This computer" : "The computer it is on"} needs ffmpeg to hand in a video or a sound file.`

/** Whether a file with these first bytes can be a clip at all: no text by its name, and neither a picture nor markup. */
export function possible(written: string, head: Uint8Array) {
  if ([".md", ".txt"].includes(path.extname(written).toLowerCase())) return false
  const start = Buffer.from(head.subarray(0, 64)).toString("latin1")
  return !(
    /^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|RIFF[^]{4}WEBP)/.test(start) ||
    /^(?:\xef\xbb\xbf)?\s*</.test(start) ||
    /^[^]{4}ftyp(?:avi[fs]|hei[cfmsx]|hev[cx]|mif1|msf1)/.test(start)
  )
}

/**
 * Hands `file` to CLIProxyPacer as a clip and gives its checksum; undefined when it is none, or videos and sound files are
 * switched off, so that it is refused as any other file. `written` is the file as whoever hands it in named it; `say`
 * hears what is being done.
 */
export const handIn = Effect.fn("Clip.handIn")(function* (
  computer: Computer,
  server: Server,
  file: { readonly path: string; readonly written: string },
  say: (doing: string) => Effect.Effect<void>,
) {
  const asked = yield* server.asked
  if (asked === undefined || (!asked.on && asked.reason === "switched_off")) return undefined
  const measured = yield* measure(computer, file.path).pipe(Effect.mapError((why) => refused(file.written, why)))
  if (measured === "no ffmpeg") {
    if (!asked.on) return undefined
    return yield* new Refused({
      message: `${file.written} is not a picture or a text (.md, .txt). ${needsFfmpeg(computer)}`,
      again: false,
    })
  }
  if (measured === undefined) return undefined
  if (!asked.on) return yield* refused(file.written, asked.why)
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const name = path.basename(file.written)
      const here = yield* folderOn(LOCAL)
      yield* say(`reading ${name}`)
      const original = yield* bring(computer, file.path, path.join(here, "original"))
      if (yield* server.known(original.sha256)) return original.sha256
      const there = computer.local ? here : yield* folderOn(computer)
      const made = yield* make(computer, file.path, measured, asked, there, (percent) =>
        say(`making the small version of ${name}${percent === undefined ? "" : `, ${percent} %`}`),
      )
      const brought = new Map<string, FileStore.File>()
      for (const part of made.parts)
        brought.set(part, yield* bring(computer, computer.path.join(there, part), path.join(here, part)))
      const part = (name: string) => brought.get(name)!
      yield* say(`sending ${name} to the project's file store`)
      const row = part(ROW)
      const picture = yield* Effect.tryPromise({ try: () => fs.readFile(row.path), catch: reason })
      yield* server.row(new Uint8Array(picture), row.sha256)
      yield* FileStore.put(
        server.store,
        [original, ...made.parts.filter((name) => name !== ROW).map(part)],
        FOLDER,
      ).pipe(
        Effect.mapError(
          (error) =>
            new Refused({
              message: `${file.written} could not be laid in the project's file store: ${error.message}`,
              again: error.again,
            }),
        ),
      )
      const { stretched: _, ...video } = measured.video ?? { stretched: false }
      yield* server.register(original.sha256, {
        mime: measured.mime,
        bytes: original.size,
        ms: made.ms,
        ...(measured.video ? { video: video as NonNullable<Registered["video"]> } : {}),
        sound: made.speech.length > 0,
        row: row.sha256,
        small: { sha256: part(made.small).sha256, mime: measured.video ? "video/mp4" : "audio/mp4" },
        ...(measured.video
          ? { stills: made.stills.map(({ name, frame }) => ({ sha256: part(name).sha256, frame })) }
          : { wave: { sha256: part(WAVE).sha256, mime: "image/png" } }),
        ...(made.speech.length > 0
          ? { speech: made.speech.map((name) => ({ sha256: part(name).sha256, mime: "audio/mp4" })) }
          : {}),
      })
      return original.sha256
    }),
  ).pipe(Effect.mapError((error) => (typeof error === "string" ? refused(file.written, error) : error)))
})

const refused = (written: string, why: string) => new Refused({ message: `${written}: ${why}`, again: false })

// ---------------------------------------------------------------- what is in a file

const Probed = Schema.fromJsonString(
  Schema.Struct({
    streams: Schema.optional(
      Schema.Array(
        Schema.Struct({
          codec_type: Schema.optional(Schema.String),
          codec_name: Schema.optional(Schema.String),
          width: Schema.optional(Schema.Finite),
          height: Schema.optional(Schema.Finite),
          sample_aspect_ratio: Schema.optional(Schema.String),
          avg_frame_rate: Schema.optional(Schema.String),
          r_frame_rate: Schema.optional(Schema.String),
          nb_read_packets: Schema.optional(Schema.String),
          disposition: Schema.optional(Schema.Struct({ attached_pic: Schema.optional(Schema.Finite) })),
          side_data_list: Schema.optional(
            Schema.Array(Schema.Struct({ rotation: Schema.optional(Schema.Finite) })),
          ),
        }),
      ),
    ),
    format: Schema.optional(
      Schema.Struct({ format_name: Schema.optional(Schema.String), duration: Schema.optional(Schema.String) }),
    ),
  }),
)
const decodeProbed = Schema.decodeUnknownOption(Probed)
type Stream_ = NonNullable<(typeof Probed.Type)["streams"]>[number]

/** What ffprobe reads as moving though it is a picture, or a text it draws. */
const STILL = /^(?:image2|gif|apng|webp|tty|.*_pipe)/

const probe = (computer: Computer, args: ReadonlyArray<string>, file: string) =>
  run(computer, "ffprobe", ["-v", "error", ...args, "-of", "json", `file:${file}`], computer.path.dirname(file))

/** What is in the file; undefined when it is no clip. */
export const measure = Effect.fn("Clip.measure")(function* (computer: Computer, file: string) {
  const first = yield* probe(
    computer,
    [
      "-show_entries",
      "stream=codec_type,codec_name,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:stream_side_data=rotation:format=format_name,duration",
    ],
    file,
  )
  if (first === "missing") return "no ffmpeg" as const
  const found = Option.getOrUndefined(decodeProbed(first.stdout))
  const format = found?.format?.format_name ?? ""
  if (first.code !== 0 || !found || STILL.test(format)) return undefined
  const streams = found.streams ?? []
  const picture = streams.find((one) => one.codec_type === "video" && one.disposition?.attached_pic !== 1)
  const sound = streams.some((one) => one.codec_type === "audio")
  if (!picture && !sound) return undefined
  const seconds = Number(found.format?.duration)
  const ms = seconds > 0 ? Math.max(1, Math.round(seconds * 1000)) : undefined
  const mime = mimeOf(format, picture ? "video" : "audio", streams)
  if (!picture) return { mime, ms, sound } satisfies Measured
  const counted = yield* probe(
    computer,
    ["-count_packets", "-select_streams", "V:0", "-show_entries", "stream=nb_read_packets"],
    file,
  )
  const packets = counted === "missing" ? undefined : Option.getOrUndefined(decodeProbed(counted.stdout))
  const frames = Number(packets?.streams?.[0]?.nb_read_packets)
  const fps = rate(picture.avg_frame_rate) ?? rate(picture.r_frame_rate)
  if (!(frames > 0) || !fps || !picture.width || !picture.height) return undefined
  const aspect = rate(picture.sample_aspect_ratio?.replace(":", "/"))
  const stretched = aspect !== undefined && aspect[0] !== aspect[1]
  const width = stretched ? even((picture.width * aspect[0]) / aspect[1]) : picture.width
  const turned = picture.side_data_list?.some((side) => Math.abs(side.rotation ?? 0) % 180 === 90)
  return {
    mime,
    ms: ms ?? Math.max(1, Math.round((frames * 1000 * fps[1]) / fps[0])),
    video: {
      width: turned ? picture.height : width,
      height: turned ? width : picture.height,
      fps,
      frames,
      // ffmpeg turns the frames before it scales them, and their pixels' shape with them.
      stretched,
    },
    sound,
  } satisfies Measured
})

const even = (size: number) => Math.max(2, Math.trunc(size / 2) * 2)

function rate(written: string | undefined): readonly [number, number] | undefined {
  const [, a, b] = /^(\d+)\/(\d+)$/.exec(written ?? "") ?? []
  return Number(a) > 0 && Number(b) > 0 ? [Number(a), Number(b)] : undefined
}

const TYPES: Readonly<Record<string, string>> = {
  mov: "mp4",
  mp3: "mpeg",
  avi: "x-msvideo",
  mpegts: "mp2t",
}

/** The file's type by what is in it. */
function mimeOf(format: string, kind: "video" | "audio", streams: ReadonlyArray<Stream_>) {
  const [name = ""] = format.split(",")
  if (name === "matroska") {
    const web = streams.every((one) => /^(?:vp8|vp9|av1|opus|vorbis)$/.test(one.codec_name ?? ""))
    return `${kind}/${web ? "webm" : "x-matroska"}`
  }
  return `${kind}/${TYPES[name] ?? name.replace(/[^\w.+-]/g, "")}`
}

// ---------------------------------------------------------------- what is made of it

const ROW = "row.jpg"
const WAVE = "wave.png"

/** The frames shown as stills: the first and the last, and evenly between, all of them where there are fewer. */
export function stillsOf(frames: number, wanted: number) {
  const count = Math.min(frames, wanted)
  if (count <= 1) return [0]
  return Array.from({ length: count }, (_, at) => Math.round((at * (frames - 1)) / (count - 1)))
}

/** What ffmpeg is told: everything of a clip in one run, so that it is read once. */
export function argsOf(file: string, measured: Measured, wanted: Wanted, at: (name: string) => string) {
  const { side, crf } = wanted.small
  const speech = [
    ...["-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "32k", "-f", "segment"],
    ...["-segment_time", String(wanted.speech_piece_s), "-segment_format", "mp4", "-reset_timestamps", "1"],
    at("said-%03d.m4a"),
  ]
  const begin = ["-nostdin", "-y", "-v", "error", "-progress", "pipe:1", "-nostats", "-i", `file:${file}`]
  if (!measured.video)
    return [
      ...begin,
      ...["-filter_complex", "[0:a:0]aformat=channel_layouts=mono,showwavespic=s=1600x200:colors=white[wave]"],
      ...["-map", "0:a:0", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", at("small.m4a")],
      ...["-map", "[wave]", "-frames:v", "1", at(WAVE)],
      ...speech,
    ]
  const square = measured.video.stretched ? "scale='trunc(iw*sar/2)*2':ih,setsar=1," : ""
  const within = (most: number) => `scale='if(gt(iw,ih),min(iw,${most}),-2)':'if(gt(iw,ih),-2,min(ih,${most}))'`
  const frames = stillsOf(measured.video.frames, wanted.stills).map((frame) => `eq(n,${frame})`)
  return [
    ...begin,
    ...["-map", "0:V:0", "-map", "0:a:0?"],
    ...["-vf", `${square}${within(side)},scale='trunc(iw/2)*2':'trunc(ih/2)*2'`],
    ...["-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-g", "12", "-pix_fmt", "yuv420p"],
    ...["-fps_mode", "passthrough", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", at("small.mp4")],
    ...["-map", "0:V:0", "-vf", `${square}select='${frames.join("+")}',${within(wanted.still_side)}`],
    ...["-fps_mode", "passthrough", "-q:v", "3", at("still-%05d.jpg")],
    ...["-map", "0:V:0", "-vf", `${square}scale=${wanted.row_side}:${wanted.row_side}:force_original_aspect_ratio=decrease`],
    ...["-frames:v", "1", "-q:v", "5", "-update", "1", at(ROW)],
    ...(measured.sound ? speech : []),
  ]
}

const make = Effect.fnUntraced(function* (
  computer: Computer,
  file: string,
  measured: Measured,
  wanted: Wanted,
  folder: string,
  say: (percent: number | undefined) => Effect.Effect<void>,
) {
  const at = (name: string) => computer.path.join(folder, name)
  yield* say(undefined)
  let told = 0
  yield* ffmpeg(computer, argsOf(file, measured, wanted, at), folder, (ms) => {
    const percent = measured.ms === undefined ? 0 : Math.min(100, Math.floor((ms * 10) / measured.ms) * 10)
    if (percent <= told) return Effect.void
    told = percent
    return say(percent)
  })
  const small = measured.video ? "small.mp4" : "small.m4a"
  if (!measured.video)
    yield* ffmpeg(
      computer,
      [
        ...["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "color=0x0b0d12:s=320x180", "-i", at(WAVE)],
        ...["-filter_complex", "[1]scale=300:140[wave];[0][wave]overlay=10:20"],
        ...["-frames:v", "1", "-q:v", "5", "-update", "1", at(ROW)],
      ],
      folder,
    )
  const names = (yield* computer.list(folder).pipe(Effect.mapError(reason))).toSorted()
  const frames = measured.video ? stillsOf(measured.video.frames, wanted.stills) : []
  // A last frame that is counted and can't be shown makes no still.
  const stills = names.filter((name) => name.startsWith("still-")).map((name, at) => ({ name, frame: frames[at]! }))
  const speech = names.filter((name) => name.startsWith("said-"))
  // A file that doesn't say how long it is, as one that was recorded in a browser: its small version does.
  const length = measured.ms === undefined ? yield* measure(computer, at(small)) : undefined
  const ms = measured.ms ?? (typeof length === "object" ? length.ms : undefined)
  if (ms === undefined) return yield* Effect.fail("ffmpeg can't tell how long it is")
  return {
    ms,
    small,
    stills,
    speech,
    parts: [small, ROW, ...(measured.video ? [] : [WAVE]), ...stills.map((still) => still.name), ...speech],
  }
})

const ffmpeg = Effect.fnUntraced(function* (
  computer: Computer,
  args: ReadonlyArray<string>,
  folder: string,
  progress?: (ms: number) => Effect.Effect<void>,
) {
  const done = yield* run(computer, "ffmpeg", args, folder, progress)
  if (done === "missing") return yield* Effect.fail(needsFfmpeg(computer))
  if (done.code !== 0)
    return yield* Effect.fail(`ffmpeg couldn't read it: ${done.stderr.trim().split("\n").at(-1) || `exit ${done.code}`}`)
})

/**
 * Runs one of ffmpeg's programs in `folder`, without which another computer starts none, to its end; ended itself, it
 * ends the program, at once: told to stop, ffmpeg finishes its files first, half a minute of work for what is thrown away.
 */
const run = (
  computer: Computer,
  command: "ffmpeg" | "ffprobe",
  args: ReadonlyArray<string>,
  folder: string,
  progress?: (ms: number) => Effect.Effect<void>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* computer.spawner.spawn(
        ChildProcess.make(command, [...args], { cwd: folder, stdin: "ignore", extendEnv: true, killSignal: "SIGKILL" }),
      )
      const lines = handle.stdout.pipe(Stream.decodeText(), Stream.splitLines)
      const [stdout, stderr, code] = yield* Effect.all(
        [
          progress
            ? lines.pipe(
                Stream.map((line) => Number(/^out_time_us=(\d+)$/.exec(line)?.[1])),
                Stream.filter((us) => us >= 0),
                Stream.runForEach((us) => progress(us / 1000)),
                Effect.as(""),
              )
            : lines.pipe(Stream.runFold(() => "", (all, line) => `${all}${line}\n`)),
          handle.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(() => "", (all, text) => `${all}${text}`.slice(-MAX_ERROR_BYTES)),
          ),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      )
      return { stdout, stderr, code: Number(code) }
    }),
  ).pipe(Effect.catch((error) => (missing(error) ? Effect.succeed("missing" as const) : Effect.fail(error.message))))

/** The program isn't there; a machine says so in its words alone, which are its Bun's. */
const missing = (error: PlatformError) =>
  error.reason._tag === "NotFound" ||
  /\bENOENT\b|Executable not found/.test(`${error.message} ${error.reason.message}`)

// ---------------------------------------------------------------- where the files are

/** This computer. */
export const local = (spawner: ChildProcessSpawner["Service"]): Computer => ({ ...LOCAL, spawner })

const LOCAL = {
  local: true,
  path,
  read: (file: string) =>
    Stream.fromAsyncIterable(
      (async function* () {
        const handle = await fs.open(file, "r")
        try {
          while (true) {
            const chunk = new Uint8Array(1024 * 1024)
            const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength)
            if (bytesRead === 0) return
            yield chunk.subarray(0, bytesRead)
          }
        } finally {
          await handle.close()
        }
      })(),
      (cause) => cause,
    ),
  list: (folder: string) => Effect.tryPromise(() => fs.readdir(folder)),
  mkdir: (folder: string) => Effect.tryPromise(() => fs.mkdir(folder, { recursive: true, mode: 0o700 })),
  remove: (folder: string) => Effect.tryPromise(() => fs.rm(folder, { recursive: true, force: true })),
  temporary: Effect.sync(() => os.tmpdir()),
}

/** A folder of the hand-in's own there, gone with it. */
const folderOn = (computer: Pick<Computer, "path" | "mkdir" | "remove" | "temporary">) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const folder = computer.path.join(yield* computer.temporary, `openforge-clip-${randomUUID()}`)
      yield* computer.mkdir(folder).pipe(Effect.mapError(reason))
      return folder
    }),
    (folder) => computer.remove(folder).pipe(Effect.ignore),
  )

/** The file with its checksum, from this disk: one of another computer is read once, into `to`. */
const bring = Effect.fnUntraced(function* (computer: Computer, file: string, to: string) {
  const hash = createHash("sha256")
  let size = 0
  const count = (chunk: Uint8Array) => {
    hash.update(chunk)
    size += chunk.byteLength
  }
  yield* Effect.scoped(
    Effect.gen(function* () {
      const copy = computer.local
        ? undefined
        : yield* Effect.acquireRelease(
            Effect.tryPromise(() => fs.open(to, "w", 0o600)),
            (handle) => Effect.promise(() => handle.close()),
          )
      yield* computer.read(file).pipe(
        Stream.runForEach((chunk) =>
          copy
            ? Effect.tryPromise(async () => {
                count(chunk)
                await copy.writeFile(chunk)
              })
            : Effect.sync(() => count(chunk)),
        ),
      )
    }),
  ).pipe(Effect.mapError(reason))
  return { path: computer.local ? file : to, sha256: hash.digest("hex"), size } satisfies FileStore.File
})

const reason = (cause: unknown): string => {
  if (cause instanceof Error && cause.cause instanceof Error) return cause.cause.message
  return cause instanceof Error ? cause.message : String(cause)
}
