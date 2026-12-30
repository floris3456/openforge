import { createContext, useContext } from "solid-js"
import type { Names } from "./store"

export const NamesContext = createContext<Names>()

/** The store of what texts name, or undefined where none is mounted. */
export function useNames(): Names | undefined {
  return useContext(NamesContext)
}
