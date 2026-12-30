export * as PhotonCut from "./photon-cut.js"

import type { PhotonNormalize } from "./photon-normalize.js"
import { ImageRuler } from "./ruler.js"

// openforge (task zkq6qt624qm0): a region cut out of an image for `ImageFit.zoom` and `ImageFit.crop`, up to seconds of
// decoding, resizing and encoding. Plain data on purpose, as in photon-normalize.ts: it runs inside the photon worker.

export interface Job {
  /** The image, already turned the way it is shown. */
  readonly source: Uint8Array
  /** The region, in the image's pixels. */
  readonly region: ImageRuler.Region
  /** The size it is enlarged to; the region's own leaves its pixels as they are. */
  readonly size: { readonly width: number; readonly height: number }
  /** The ruler around it ({@link ImageRuler.draw}); without it, none. */
  readonly ruler?: { readonly margin: ImageRuler.Margin; readonly cell: number }
}

/** The region as PNG, and the ruler's ticks. */
export interface Drawn {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly ticks: ReadonlyArray<ImageRuler.Tick>
}

export const cut = (photon: PhotonNormalize.Photon, job: Job): Drawn => {
  const region = job.region
  const image = photon.PhotonImage.new_from_byteslice(job.source)
  const cut = photon.crop(image, region.left, region.top, region.left + region.width, region.top + region.height)
  const scaled =
    job.size.width === region.width && job.size.height === region.height
      ? cut
      : photon.resize(cut, job.size.width, job.size.height, photon.SamplingFilter.Lanczos3)
  const ruled = job.ruler && ImageRuler.draw(photon, scaled, region, job.ruler.margin, job.ruler.cell)
  const drawn = ruled?.image ?? scaled
  const bytes = new Uint8Array(drawn.get_bytes())
  new Set([image, cut, scaled, drawn]).forEach((item) => item.free())
  return { bytes, ticks: ruled?.ticks ?? [] }
}
