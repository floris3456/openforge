import {
  parseColor,
  Renderable,
  RGBA,
  type ColorInput,
  type OptimizedBuffer,
  type RenderableOptions,
  type RenderContext,
} from "@opentui/core"
import { extend } from "@opentui/solid"

type RunTimerOptions = RenderableOptions<RunTimerRenderable> & {
  /** When it began, in milliseconds since 1970. */
  start?: number
  /** When it ended: the time then stands still. Undefined while it runs. */
  end?: number
  fg?: ColorInput
  /** The clock `start` and `end` are read against; the computer's own unless a test gives one. */
  now?: () => number
}

const MINUTE = 60_000

/**
 * How long something has run: `0.4s`, `59.9s`, then whole seconds: `1m 0s`, `1h 2m 3s`. Cut, never rounded up, so it
 * doesn't say a second that hasn't passed. A start ahead of this computer's clock, as another machine's can be, is 0.
 */
export function runTime(ms: number) {
  const tenths = Math.floor(Math.max(0, ms) / 100)
  if (tenths < 600) return `${Math.floor(tenths / 10)}.${tenths % 10}s`
  const seconds = Math.floor(tenths / 10)
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds % 60}s`
}

/**
 * openforge: `<run_timer start={…} end={…} fg={…} />`, the time since `start`, counting up. Every draw reads the clock,
 * so a late frame still shows the right time. It ticks on the renderer's shared animation clock, as the spinner does:
 * only this node is drawn again, and nothing ticks once it ended, is hidden or is scrolled out of view.
 */
export class RunTimerRenderable extends Renderable {
  private _start: number
  private _end: number | undefined
  private _fg: RGBA
  private _now: () => number
  /** The time as the node was laid out for it. */
  private text = ""

  constructor(ctx: RenderContext, options: RunTimerOptions = {}) {
    super(ctx, { flexShrink: 0, ...options })
    this._now = options.now ?? Date.now
    this._start = options.start ?? this._now()
    this._end = options.end
    this._fg = parseColor(options.fg ?? RGBA.defaultForeground())
    this.setMeasureProvider(() => ({ width: this.text.length, height: 1 }))
    this.refresh()
  }

  set start(value: number) {
    if (value === this._start) return
    this._start = value
    this.refresh()
  }

  set end(value: number | undefined) {
    if (value === this._end) return
    this._end = value
    this.refresh()
  }

  set now(value: () => number) {
    this._now = value
    this.refresh()
  }

  set fg(value: ColorInput) {
    this._fg = parseColor(value)
    this.requestRender()
  }

  private get elapsed() {
    return (this._end ?? this._now()) - this._start
  }

  private refresh() {
    const elapsed = this.elapsed
    const columns = this.text.length
    this.text = runTime(elapsed)
    if (this.text.length !== columns) this.invalidateIntrinsicSize()
    // Twice a second past the minute: a tick can come early or late, and at one a second some seconds would never show.
    this.animationFps = this._end !== undefined ? undefined : elapsed < MINUTE ? 10 : 2
    this.requestRender()
  }

  protected override onAnimationTick() {
    this.refresh()
  }

  protected override renderSelf(buffer: OptimizedBuffer) {
    const text = runTime(this.elapsed)
    // `10.0s` waits for its fifth cell, which the next tick makes: here it would draw over what follows.
    buffer.drawText(text.length === this.text.length ? text : this.text, this.screenX, this.screenY, this._fg)
  }
}

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    run_timer: typeof RunTimerRenderable
  }
}

extend({ run_timer: RunTimerRenderable })
