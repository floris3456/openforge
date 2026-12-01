import { $ } from "bun"
import path from "node:path"
import { promisify } from "node:util"
import { brotliCompress, constants } from "node:zlib"
import { AppArchive } from "../src/app-archive"
import { assetCache } from "./asset-cache"
import { collectFiles } from "./files"

export async function buildAppArchive(channel: string, version: string, options?: { skipBuild?: boolean }) {
  if (options?.skipBuild) return AppArchive.encode([])
  const root = path.resolve(import.meta.dirname, "../../app")
  await $`bun run build`.cwd(root).env({
    ...process.env,
    OPENCODE_CHANNEL: channel,
    VITE_OPENCODE_SERVER_MODE: "origin",
    VITE_OPENCODE_VERSION: version,
  })
  // The assets compress once per release, so they take brotli's best quality: about 11% smaller than quality 6 for
  // the web UI. Beta builds on every push and only bundles the CLI into the desktop app, so it keeps quality 6, which
  // takes a few seconds. Openforge's release build keeps them in OPENCODE_APP_ASSET_CACHE (asset-cache.ts).
  const quality = channel === "beta" ? 6 : 11
  const cache = assetCache(process.env.OPENCODE_APP_ASSET_CACHE)
  const entries = await Promise.all(
    (await collectFiles(path.join(root, "dist")))
      .map((key) => key.replaceAll(path.sep, "/"))
      .filter((key) => !key.endsWith(".map"))
      .toSorted()
      .map(async (key) => {
        const body = await Bun.file(path.join(root, "dist", key)).bytes()
        // Independent entries let the server materialize only assets the browser requests.
        return [key, await cache.compress(body, quality, () => compress(body, quality))] as const
      }),
  )
  await cache.prune()
  return AppArchive.encode(entries)
}

function compress(body: Uint8Array, quality: number) {
  return promisify(brotliCompress)(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: quality,
      [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  })
}
