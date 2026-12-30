// CLIProxyPacer shows the model a long address in a short form and puts the address back wherever the model writes that
// form. One that still stands in what the model wrote belongs to no address: the model made it up. Its exact form: a site
// at most, then a name of small letters and digits. Written with escapes, since what an agent reads and writes of this
// file passes CLIProxyPacer too.

/** How every such form begins. */
export const MADE_UP_LINK_START = "\u2039url:"

const FORM = /\u2039url:(?:[^\s/"'`\\^*()\u203a]+\/)?[a-z0-9]{7,52}\u203a/g

/** The short links in a text that stand for no address. */
export function madeUpLinks(text: string): string[] {
  return text.match(FORM) ?? []
}

/** Whether a link's target leads nowhere, as it holds such a form; also as a Markdown reader encodes it. */
export function leadsNowhere(target: string) {
  return madeUpLinks(target.replace(/%E2%80%B9/gi, "\u2039").replace(/%E2%80%BA/gi, "\u203a")).length > 0
}
