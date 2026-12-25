import { createSignal } from "solid-js"

// openforge: how large a chat's text is in the app, in pixels, set in the chat's own menu. The phone's own text size
// comes on top.

const STORED = "openforge.app-shell.text-size"

export const TEXT_SIZES = [14, 16, 18, 20] as const

type TextSize = (typeof TEXT_SIZES)[number]

const USUAL: TextSize = 16

const [size, setSize] = createSignal<TextSize>(read())

export const textSize = size

export function setTextSize(value: number) {
  const known = TEXT_SIZES.find((one) => one === value)

  if (known === undefined) return
  setSize(known)
  showTextSize()

  try {
    localStorage.setItem(STORED, String(known))
  } catch {
    // Without storage it lasts as long as the page.
  }
}

/** Puts the size on the page, which its styles read. */
export function showTextSize() {
  document.documentElement.style.setProperty("--app-shell-text-size", `${size()}px`)
}

function read(): TextSize {
  try {
    const stored = Number(localStorage.getItem(STORED))

    return TEXT_SIZES.find((one) => one === stored) ?? USUAL
  } catch {
    return USUAL
  }
}
