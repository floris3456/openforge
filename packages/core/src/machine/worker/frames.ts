export * as WorkerFrames from "./frames.js"

// The daemon's frames on its socket, kept free of Effect and of schemas as the daemon is: 4-byte big-endian lengths,
// then JSON, with bytes as base64 as the protocol's schemas encode them.

/** The largest frame either side sends (`Frames.MAX_MESSAGE`). */
export const MAX_FRAME = 160 * 1024 * 1024

/** A message as a frame. */
export const frame = (message: unknown) => {
  const payload = Buffer.from(
    JSON.stringify(message, (_key, value: unknown) =>
      value instanceof Uint8Array
        ? Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64")
        : value,
    ),
  )
  const framed = Buffer.allocUnsafe(4 + payload.length)
  framed.writeUInt32BE(payload.length, 0)
  payload.copy(framed, 4)
  return framed
}

/** Splits a stream into frames; undefined once it is not one. */
export const framer = () => {
  let buffered: Buffer = Buffer.alloc(0)
  return (chunk: Buffer): Buffer[] | undefined => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
    const frames: Buffer[] = []
    while (buffered.length >= 4) {
      const length = buffered.readUInt32BE(0)
      if (length === 0 || length > MAX_FRAME) return undefined
      if (buffered.length < 4 + length) break
      frames.push(buffered.subarray(4, 4 + length))
      buffered = buffered.subarray(4 + length)
    }
    return frames
  }
}
