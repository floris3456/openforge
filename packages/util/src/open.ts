import open from "open"

/** The address as a browser takes it; undefined for all that is no http or https address. */
export function webAddress(input: string) {
  const url = URL.canParse(input) ? new URL(input) : undefined
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return undefined
  return url.href
}

export function openUrl(input: string) {
  const url = webAddress(input)
  if (url === undefined)
    return Promise.reject(new Error(`Only http and https links can be opened in the browser: ${input}`))
  return open(url)
}

export function openPath(path: string) {
  return open(path)
}
