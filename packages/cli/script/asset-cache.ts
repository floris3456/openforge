import { mkdir, readdir, rename, rm } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { brotliDecompress } from "node:zlib"

// Compressed web UI assets kept from build to build in `dir`, each named by the SHA-256 of the file it compresses and
// the brotli quality. Between two releases only a few files change (75 of about 2,900 on 2026-12-01), while compressing
// all of them at quality 11 takes about a minute, most of it one 20 MB wasm file that never changes. An entry is used
// only when it decompresses to the file it is named by; any other is compressed again. prune() keeps only the entries
// the build used. Without a dir, every file is compressed.
export function assetCache(dir: string | undefined) {
  const used = new Map<string, Promise<Uint8Array>>()
  return {
    compress(body: Uint8Array, quality: number, compress: () => Promise<Uint8Array>) {
      if (!dir) return compress()
      const hash = sha256(body)
      const name = `${hash}.q${quality}.br`
      const known = used.get(name)
      if (known) return known
      const result = kept(path.join(dir, name), hash).then((entry) => entry ?? store(dir, name, compress))
      used.set(name, result)
      return result
    },
    async prune() {
      if (!dir) return
      const names = await readdir(dir).catch(() => [])
      await Promise.all(names.filter((name) => !used.has(name)).map((name) => rm(path.join(dir, name), { force: true })))
    },
  }
}

async function kept(file: string, hash: string) {
  const entry = await Bun.file(file)
    .bytes()
    .catch(() => undefined)
  if (!entry) return undefined
  const matches = await promisify(brotliDecompress)(entry).then(
    (plain) => sha256(plain) === hash,
    () => false,
  )
  return matches ? entry : undefined
}

async function store(dir: string, name: string, compress: () => Promise<Uint8Array>) {
  const entry = await compress()
  await mkdir(dir, { recursive: true })
  const temporary = path.join(dir, `${name}.${process.pid}.tmp`)
  await Bun.write(temporary, entry)
  await rename(temporary, path.join(dir, name))
  return entry
}

function sha256(body: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(body).digest("hex")
}
