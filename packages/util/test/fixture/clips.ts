import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import zlib from "node:zlib"

// CLIProxyPacer's routes for videos and sound files in a review, its file store's and the store's place (Cloudflare R2's
// answers), as its docs/pacer/FILE-STORE.md and the workspace's form say them. The place takes only the bytes whose
// checksum was announced, and a commit reads the list inside the pack, so what is wrong with a pack shows here.

export const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")

const refusal = (status: number, type: string, message: string, headers?: Record<string, string>) =>
  Response.json({ error: { type, message } }, { status, headers })

export const ON = {
  on: true,
  project: "p1",
  stills: 3,
  still_side: 1568,
  small: { side: 1920, crf: 23 },
  row_side: 320,
  speech_piece_s: 600,
}

interface Upload {
  readonly size: number
  readonly sha256: string
  readonly parts: { readonly md5: string; readonly offset: number; readonly size: number }[]
  readonly bytes: Map<number, Uint8Array>
}

/** The routes; `origin` is where they are served, for the addresses given out. Undefined for any other route. */
export function clipRoutes(origin: () => string) {
  const state = {
    asked: ON as unknown,
    /** From this size on a pack goes up in parts of `size`. */
    parts: { from: 134_217_728, size: 67_108_864 },
    /** How many of the next requests to the place are cut, and of the next commits are told to wait. */
    cut: 0,
    wait: 0,
    /** The store's refusal of the next uploads. */
    full: false,
    calls: [] as string[],
    projects: new Set<string>(),
    stored: new Map<string, Uint8Array>(),
    clips: new Map<string, Record<string, unknown>>(),
    refused: [] as unknown[],
    /** Runs before each request to the place is answered. */
    onPlace: undefined as (() => void) | undefined,
  }
  const uploads = new Map<string, Upload>()

  const place = async (request: Request, url: URL) => {
    const [id, at] = url.pathname.slice("/place/".length).split("/")
    const upload = uploads.get(id!)
    state.calls.push("PUT place")
    state.onPlace?.()
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (state.cut > 0) {
      state.cut--
      return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 })
    }
    if (!upload) return new Response("<Error><Code>NoSuchUpload</Code></Error>", { status: 404 })
    const part = upload.parts[Number(at)]!
    const right =
      upload.parts.length > 1 || part.md5 !== ""
        ? request.headers.get("content-md5") === Buffer.from(part.md5, "hex").toString("base64") &&
          createHash("md5").update(bytes).digest("hex") === part.md5
        : request.headers.get("x-amz-checksum-sha256") === Buffer.from(upload.sha256, "hex").toString("base64") &&
          sha(bytes) === upload.sha256
    if (!right || bytes.byteLength !== part.size || request.headers.get("content-length") !== String(part.size))
      return new Response("<Error><Code>BadDigest</Code></Error>", { status: 400 })
    upload.bytes.set(part.offset, bytes)
    return new Response(null, { status: 200 })
  }

  const store = async (call: string, body: any) => {
    state.calls.push(call)
    if (call === "ticket") {
      state.projects.add(body.project)
      return Response.json({ ticket: "ticket-1", project: "p1", ends: Date.now() + 3_600_000 })
    }
    if (call === "group") {
      const fresh = body.files.filter((file: any) => !state.stored.has(file.sha256))
      return Response.json({
        project: "p1",
        groups: fresh.length === 0 ? [] : [{ group: "g1", files: fresh.map((file: any) => file.sha256) }],
        stored: body.files.filter((file: any) => state.stored.has(file.sha256)).map((file: any) => file.sha256),
        parts: state.parts,
      })
    }
    if (call === "upload") {
      if (state.full) return refusal(409, "store_full", "the store holds the most it may")
      const id = `r${uploads.size}`
      const count = body.part_size ? Math.ceil(body.size / body.part_size) : 1
      const parts = Array.from({ length: count }, (_, at) => ({
        md5: body.part_size ? body.part_md5[at] : "",
        offset: at * (body.part_size ?? 0),
        size: body.part_size ? Math.min(body.part_size, body.size - at * body.part_size) : body.size,
      }))
      uploads.set(id, { size: body.size, sha256: body.sha256, parts, bytes: new Map() })
      const address = (at: number) => `${origin()}/place/${id}/${at}`
      if (!body.part_size)
        return Response.json({
          pack: id,
          address: address(0),
          method: "PUT",
          resume: false,
          headers: {
            "If-None-Match": "*",
            "x-amz-checksum-sha256": Buffer.from(body.sha256, "hex").toString("base64"),
          },
        })
      return Response.json({
        pack: id,
        resume: false,
        parts: parts.map((part, at) => ({
          address: address(at),
          headers: { "Content-MD5": Buffer.from(part.md5, "hex").toString("base64") },
          offset: part.offset,
          size: part.size,
        })),
      })
    }
    if (call === "refused") {
      state.refused.push(body)
      return Response.json({ ok: true, retry_after: 0 })
    }
    if (state.wait > 0) {
      state.wait--
      return refusal(409, "not_uploaded", "the place has no finished file yet", { "retry-after": "0.01" })
    }
    const upload = uploads.get(body.pack)
    if (!upload) return refusal(404, "unknown_pack", "no such pack")
    const pack = Buffer.concat([...upload.bytes.entries()].sort(([a], [b]) => a - b).map(([, bytes]) => bytes))
    if (pack.byteLength !== upload.size) return refusal(409, "not_uploaded", "a part is missing")
    const wrong = unpack(pack, state.stored)
    return wrong ? refusal(422, "pack_wrong", wrong) : Response.json({ done: true })
  }

  const answer = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url)
    if (url.pathname.startsWith("/place/")) return place(request, url)
    const call = /^\/pacer\/v1\/file-store\/(ticket|group|upload|refused|commit)$/.exec(url.pathname)?.[1]
    if (call) {
      const bearer = request.headers.get("authorization")
      if (call !== "ticket" && bearer !== "Bearer ticket-1") return refusal(401, "ticket_wrong", "no ticket of ours")
      return store(call, await request.json())
    }
    if (url.pathname === "/pacer/v1/clips") {
      state.calls.push(`clips ${url.searchParams.get("project")}`)
      return state.asked === undefined ? new Response("404 page not found", { status: 404 }) : Response.json(state.asked)
    }
    const clip = /^\/pacer\/v1\/clips\/([0-9a-f]{64})$/.exec(url.pathname)?.[1]
    if (clip && request.method === "PUT") return register(clip, (await request.json()) as Record<string, any>)
    return undefined
  }

  const register = (sha256: string, body: Record<string, any>) => {
    state.calls.push("register")
    const parts = [body.small, body.wave, ...(body.stills ?? []), ...(body.speech ?? [])].filter(Boolean)
    const missing = [sha256, ...parts.map((part) => part.sha256)].find((one) => !state.stored.has(one))
    if (missing) return refusal(409, "not_uploaded", `${missing} is not in the project's file store yet`)
    state.clips.set(sha256, body)
    return Response.json({ sha256 }, { status: 201 })
  }
  return { state, answer, store, register }
}

/** Takes a pack's files into `stored`; what is wrong with the pack, if anything. */
function unpack(pack: Buffer, stored: Map<string, Uint8Array>) {
  const end = pack.subarray(-64)
  if (end.toString("latin1", 0, 8) !== "CPPACK01" || end.toString("latin1", 56) !== "CPPACKED") return "no end"
  const [at, length] = [Number(end.readBigUInt64LE(8)), Number(end.readBigUInt64LE(16))]
  if (at + length + 64 !== pack.byteLength) return "the list isn't before the end"
  const packed = pack.subarray(at, at + length)
  if (!createHash("sha256").update(packed).digest().equals(end.subarray(24, 56))) return "the list's checksum"
  const list = JSON.parse(zlib.zstdDecompressSync(packed).toString())
  if (list.version !== 1 || list.project !== "p1" || list.kind !== "change" || list.group !== "g1") return "the list"
  for (const file of list.files) {
    const bytes = pack.subarray(file.offset, file.offset + file.stored)
    if (file.packing !== "none" || sha(bytes) !== file.sha256 || file.stored_sha256 !== file.sha256) return "a file"
    if (bytes.byteLength !== file.size) return "a size"
    stored.set(file.sha256, new Uint8Array(bytes))
  }
}

/**
 * ffmpeg and ffprobe stood in for by two scripts in `folder`: a file that begins with `VIDEO` is a video of 131 frames
 * in 5.24 s with sound, one with `SILENT` the same without, one with `SOUND` a sound of 12 s, any other none. Each part
 * ffmpeg is told to make is a file that says its name.
 */
export async function standInFfmpeg(folder: string) {
  await fs.mkdir(folder, { recursive: true })
  await Bun.write(
    path.join(folder, "ffprobe"),
    `#!/bin/sh
for last; do :; done
file=\${last#file:}
read -r word < "$file"
case "$*" in *-count_packets*) echo '{"streams":[{"nb_read_packets":"131"}]}'; exit 0;; esac
video='{"codec_type":"video","codec_name":"h264","width":1350,"height":900,"sample_aspect_ratio":"1:1","avg_frame_rate":"25/1","disposition":{"attached_pic":0}}'
sound='{"codec_type":"audio","codec_name":"aac","disposition":{"attached_pic":0}}'
case "$word" in
  VIDEO*) echo "{\\"streams\\":[$video,$sound],\\"format\\":{\\"format_name\\":\\"mov,mp4,m4a,3gp,3g2,mj2\\",\\"duration\\":\\"5.240000\\"}}";;
  SILENT*) echo "{\\"streams\\":[$video],\\"format\\":{\\"format_name\\":\\"mov,mp4,m4a,3gp,3g2,mj2\\",\\"duration\\":\\"5.240000\\"}}";;
  SOUND*) echo "{\\"streams\\":[$sound],\\"format\\":{\\"format_name\\":\\"mp3\\",\\"duration\\":\\"12.0\\"}}";;
  *) echo "{}"; echo "Invalid data found when processing input" >&2; exit 1;;
esac
`,
  )
  await Bun.write(
    path.join(folder, "ffmpeg"),
    `#!/bin/sh
[ -n "$STAND_IN_FFMPEG_WAITS" ] && {
  # Told to stop, it finishes its files first, as ffmpeg does, whoever still listens to it.
  exec > /dev/null 2>&1
  trap 'echo finishing > "$STAND_IN_FFMPEG_WAITS.told"' TERM INT
  echo $$ > "$STAND_IN_FFMPEG_WAITS"
  while :; do sleep 0.05; done
}
echo out_time_us=2620000
stills=0
for one; do
  case "$one" in
    *select=*) stills=$(printf %s "$one" | tr -dc '(' | wc -c); case "$one" in *if\\(*) stills=$((stills - 6));; esac;;
    */still-%05d.jpg) n=1; while [ $n -le $stills ]; do printf 'still %s' $n > "\${one%still-*}$(printf still-%05d.jpg $n)"; n=$((n + 1)); done;;
    */said-%03d.m4a) printf 'said 0' > "\${one%said-*}said-000.m4a"; printf 'said 1' > "\${one%said-*}said-001.m4a";;
    file:*) ;;
    /*.mp4|/*.m4a|/*.png|/*.jpg) printf 'made %s' "\${one##*/}" > "$one";;
  esac
done
echo out_time_us=5240000
`,
  )
  await Promise.all(["ffprobe", "ffmpeg"].map((name) => fs.chmod(path.join(folder, name), 0o755)))
}
