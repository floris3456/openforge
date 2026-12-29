import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"
import { WallClock } from "../context/pacer"
import { useReview } from "../review/store"

const AGAIN_MS = 30_000

/** `5m`, `3h`, `4d`: the time from `since` to `now`. */
export function ageOf(since: number, now: number) {
  const minutes = Math.max(0, Math.round((now - since) / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`
}

/** The time as it is now, kept current while `shown`. */
export function useNow(shown: Accessor<boolean> = () => true) {
  const clock = useReview()?.clock ?? new WallClock()
  const [now, setNow] = createSignal(clock.now())
  createEffect(() => {
    if (!shown()) return
    setNow(clock.now())
    const timer = clock.setInterval(() => setNow(clock.now()), AGAIN_MS)
    onCleanup(() => clock.clearInterval(timer))
  })
  return now
}

/** The age of a time as it is now, kept current while `shown`. */
export function useAge(shown?: Accessor<boolean>) {
  const now = useNow(shown)
  return (since: number) => ageOf(since, now())
}
