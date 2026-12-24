import { createRequire } from "node:module"

declare const OPENCODE_LIBC: string | undefined

// Lazy: on workerd import.meta.url is undefined and the watcher is never
// loaded, so createRequire must not run at module scope.
export default function load() {
  const require = createRequire(import.meta.url)
  const libc = typeof OPENCODE_LIBC === "undefined" ? undefined : OPENCODE_LIBC
  // openforge (workspace task myyzyayekxnn): on Linux our own build, as the published one can hold the program for good
  // once its thread has ended (`native/watcher/watcher.patch`). The program's build takes the same file.
  return require(
    process.env.OPENCODE_PARCEL_WATCHER_PATH ??
      (process.platform === "linux"
        ? `../../native/watcher/linux-${process.arch}-${libc || "glibc"}/watcher.node`
        : `@parcel/watcher-${process.platform}-${process.arch}`),
  )
}
