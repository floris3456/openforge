export * as Libc from "./libc"

import type { FFITypeOrString } from "bun:ffi"

const NAMES = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"]

/** Functions of Linux's C library; undefined where it can't be opened. */
export async function open<
  const T extends Record<string, { readonly args: readonly FFITypeOrString[]; readonly returns: FFITypeOrString }>,
>(functions: T) {
  const { dlopen } = await import("bun:ffi")
  for (const name of NAMES)
    try {
      return dlopen(name, functions).symbols
    } catch {}
  return undefined
}

/** A text as C reads one. */
export const text = (value: string) => Buffer.from(`${value}\0`)
