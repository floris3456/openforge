import { useOpenInBrowser } from "../browser-elsewhere"
import { useConfig } from "../config"
import { useNames } from "./context"

/** A task's review as a chat's text would say it, for {@link useOpenLinked}. */
export const reviewText = (task: string, at: { readonly round?: number; readonly item?: number }) =>
  [
    task,
    ...(at.round === undefined ? [] : [`round ${at.round}`]),
    ...(at.item === undefined ? [] : [`item ${at.item}`]),
  ].join(", ")

/**
 * openforge: opens what a row of openforge's own stands for where `links.open` says, as a name in a text does: `here`, or
 * its page on the dashboard. `text` says it as a chat's text would, such as `m08pfywx4es4, round 2`, since CLIProxyPacer
 * says each thing's page. Without a page it opens here.
 */
export function useOpenLinked() {
  const names = useNames()
  const config = useConfig()
  const openInBrowser = useOpenInBrowser()
  return (sessionID: string, text: string, here: () => void) => {
    if (config.data.links?.open !== "browser" || !names?.on()) return here()
    void names.read(sessionID, text).then((places) => {
      const url = places?.find((place) => place.url)?.url
      if (url) return void openInBrowser(url)
      here()
    })
  }
}
