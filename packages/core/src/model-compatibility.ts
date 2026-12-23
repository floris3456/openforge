import { Model } from "@opencode/schema/model"

// openforge: apart from `model.ts`, so that config's v1 migration reads it without loading the model service, which
// reads the flags, which read the config.

/** A v1 config's `interleaved` setting as the model's compatibility: the field its reasoning comes in. */
export function compatibility(input: unknown): Model.Compatibility | undefined {
  if (typeof input === "string") return { reasoningField: input }
  if (typeof input !== "object" || input === null || Array.isArray(input) || !("field" in input)) return undefined
  return typeof input.field === "string" ? { reasoningField: input.field } : undefined
}
