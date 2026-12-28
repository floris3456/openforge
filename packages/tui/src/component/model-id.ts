import type { ModelInfo } from "@opencode/client"
import { groupBy } from "remeda"
import { modelPreferenceKey } from "../model-preference"

/** The options whose `provider/ID` holds the needle, without those a search by name found already. */
export function foundByID<T extends { value: { providerID: string; modelID: string } }>(
  options: T[],
  needle: string,
  named: T[],
) {
  const known = new Set(named)
  const id = needle.toLowerCase()
  return options.filter(
    (option) => !known.has(option) && `${option.value.providerID}/${option.value.modelID}`.toLowerCase().includes(id),
  )
}

/**
 * What tells models apart that share both their provider's name and their own, by `modelPreferenceKey`: the ID, with the
 * provider's in front where two providers of one name also share the ID. Every other model has no entry.
 */
export function sharedNameIDs(models: ModelInfo[], providerName: (providerID: string) => string) {
  return new Map(
    Object.values(groupBy(models, (model) => JSON.stringify([providerName(model.providerID), model.name])))
      .filter((group) => group.length > 1)
      .flatMap((group) =>
        group.map((model): [string, string[]] => [
          modelPreferenceKey({ providerID: model.providerID, modelID: model.id }),
          [
            group.some((other) => other !== model && other.id === model.id)
              ? `${model.providerID}/${model.id}`
              : model.id,
          ],
        ]),
      ),
  )
}
