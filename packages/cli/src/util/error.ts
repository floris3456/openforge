/** A failure whose message says it all: the CLI prints that line alone, without a stack. */
export class PlainError extends Error {}

export function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}
