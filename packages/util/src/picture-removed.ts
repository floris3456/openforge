export * as PictureRemoved from "./picture-removed.js"

// openforge (spec pictures-files): what stands where a picture was once its chat went untouched for so many days, for the
// model and the TUI alike. It names no number, as chats differ in it. In util, so the TUI recognizes it without loading
// core.

/** The same bytes every time, so a chat's cache holds from its first request after the removal on. */
export const text = "[Picture removed: this chat was untouched for some time.]"

/** What stands where pictures went before 0.0.195, and stays there. */
const EARLIER = "[Picture removed: this chat was untouched for 30 days.]"

/** A person's attached picture becomes a text attachment holding {@link text}, in Base64. */
export const data = btoa(text)

/** Why such a chat's picture isn't there. */
export const reason = "this chat was untouched for some time"

/** What a tool says of such a chat's picture it was asked for, such as `image.show`'s "Image 3". */
export const shown = (picture: string) => `${picture} was removed: ${reason}`

const placeholders = new Map([text, EARLIER].flatMap((line) => [[line, line] as const, [btoa(line), line] as const]))

/** The placeholder that a tool result's text item, or a text attachment's Base64, is; undefined for any other. */
export const line = (value: string) => placeholders.get(value)

/** Whether a tool result's text item, or a text attachment's Base64, is a placeholder. */
export const is = (value: string) => placeholders.has(value)
