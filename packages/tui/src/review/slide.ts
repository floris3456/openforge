import type { Point } from "./marks"

// openforge (workspace task b5ha2327st1p; the owner, 30 Dec 2026: "zooming in with the mouse and creating annotations at
// the same time experience would be a lot better"): near the pane's edge a zoomed picture slides along under a mark being
// made. The numbers are the website's (CLIProxyPacer's ui/src/app/pages/review/slide.ts), so that both feel alike.

/** How near the pane's edge, in screen pixels, the picture begins to slide. */
const EDGE = 40
/** How fast it slides, in pixels a second, for each pixel nearer than that, and the fastest, reached well past the edge. */
const RATE = 14
const FASTEST = 1200

/** How far a point of the pane is from its left, top, right and bottom edge, below 0 past it. */
export const edges = (x: number, y: number, width: number, height: number) => [x, y, width - x, height - y]

/**
 * From where each edge slides: from `EDGE` on, but for a press nearer to it only once the pointer goes on towards it, or
 * has been farther from it since.
 */
export const reached = (now: readonly number[], was: readonly number[] = []) =>
  now.map((far, edge) => Math.max(was[edge] ?? 0, Math.min(EDGE, far)))

/** How fast the view goes by then, across and down, in pixels a second: towards the edge the pointer is at. */
export function speed(now: readonly number[], from: readonly number[]): Point {
  const [left = 0, top = 0, right = 0, bottom = 0] = now.map((far, edge) =>
    Math.min(FASTEST, Math.max(0, from[edge]! - far) * RATE),
  )
  return [right - left, bottom - top]
}

/** The view's place on an axis after going `by` pixels on, the picture `length` long in a pane `room` long. */
export const slid = (place: number, by: number, length: number, room: number) =>
  length > room ? Math.min(1, Math.max(0, place + by / (length - room))) : place
