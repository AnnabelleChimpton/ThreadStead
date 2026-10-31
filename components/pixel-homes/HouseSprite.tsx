import React, { useEffect, useState } from 'react'
import HouseSVG, { HouseExtras, type ColorPalette, type HouseCustomizations, type HouseTemplate } from './HouseSVG'
import {
  HOUSE_SIZE,
  houseExtrasAt,
  houseLayerSet,
  houseOptionSprites,
  houseRamps,
  keyColourMap,
  rampsKey,
  spriteDrawable,
  swapKeyColours,
  type HouseLayerSet,
} from '@/lib/pixel-homes/house-layers'

interface HouseSpriteProps {
  template: HouseTemplate
  palette: ColorPalette
  customizations?: HouseCustomizations
  className?: string
  /** Draw this layer set whatever the flag says (admin previews of placeholder or new art) */
  layerSet?: HouseLayerSet
  /** While the layers load, draw nothing instead of HouseSVG, so the old art never flashes */
  blankWhileLoading?: boolean
}

/** One recoloured copy of each layer per set of colours, shared by every house on the page. */
const recoloured = new Map<string, Promise<string>>()

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`Couldn't load ${src}`))
    img.src = src
  })
}

/** A layer with its key colours swapped for the house's, as an object URL. `colours` names the ramps. */
function recolouredLayerUrl(src: string, colours: string, map: () => Map<number, [number, number, number]>): Promise<string> {
  const cacheKey = `${colours}|${src}`
  let url = recoloured.get(cacheKey)
  if (!url) {
    url = (async () => {
      const img = await loadImage(src)
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('No canvas')
      ctx.drawImage(img, 0, 0)
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
      swapKeyColours(pixels.data, map())
      ctx.putImageData(pixels, 0, 0)
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('No PNG')
      return URL.createObjectURL(blob)
    })()
    url.catch(() => recoloured.delete(cacheKey))
    recoloured.set(cacheKey, url)
  }
  return url
}

const pct = (n: number, of: number) => `${(n / of) * 100}%`

/**
 * A house from PNG layers in the resident's palette (art-direction T14).
 * Falls back to the code-drawn HouseSVG when the template has no layer art,
 * isn't switched on, the art can't show the home's choices (spriteDrawable),
 * or while the layers are loading (unless blankWhileLoading). The sign, number, mat and lights are
 * still HouseSVG's, laid over the layers.
 */
export default function HouseSprite({ template, palette, customizations, className = '', layerSet, blankWhileLoading = false }: HouseSpriteProps) {
  const set = layerSet ?? houseLayerSet(template)
  const usable = !!set && spriteDrawable(set, customizations as Record<string, unknown>)
  const options = usable ? houseOptionSprites(template, set!, customizations as Record<string, unknown>) : []
  const sources = usable ? [set!.layers.base, set!.layers.roof, ...options.map((o) => o.src)] : []
  const sourcesKey = sources.join('\n')
  // The palette's ramps, with any part the resident coloured themselves built from their colour
  const colours = rampsKey(houseRamps(palette, customizations as Record<string, unknown>))
  const [urls, setUrls] = useState<{ key: string; list: string[] } | null>(null)
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const key = `${colours}\n${sourcesKey}`

  useEffect(() => {
    if (!sourcesKey) return
    let cancelled = false
    const map = () => keyColourMap(palette, customizations as Record<string, unknown>)
    Promise.all(sourcesKey.split('\n').map((src) => recolouredLayerUrl(src, colours, map)))
      .then((list) => { if (!cancelled) setUrls({ key, list }) })
      .catch(() => {
        if (cancelled) return
        setUrls(null)
        setFailedKey(key)
      })
    return () => { cancelled = true }
    // `colours` stands for palette + customizations' colours
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourcesKey, colours])

  const ready = usable && urls?.key === key
  if (!ready) {
    if (blankWhileLoading && usable && failedKey !== key) return <div className={className} />
    return <HouseSVG template={template} palette={palette} customizations={customizations} className={className} />
  }

  const [base, roof, ...optionUrls] = urls!.list
  const layer: React.CSSProperties = { position: 'absolute', inset: 0, width: '100%', height: '100%', imageRendering: 'pixelated', maxWidth: 'none' }
  return (
    <div
      className={`house-svg relative ${className}`}
      data-house-sprite={template}
      style={{ aspectRatio: `${HOUSE_SIZE.width} / ${HOUSE_SIZE.height}` }}
      role="img"
      aria-label="House"
    >
      <img src={base} alt="" style={layer} />
      <img src={roof} alt="" style={layer} />
      {options.map((option, i) => (
        <img
          key={`${option.name}-${option.box.x}-${option.box.y}`}
          src={optionUrls[i]}
          alt=""
          style={{
            position: 'absolute',
            left: pct(option.box.x, HOUSE_SIZE.width),
            top: pct(option.box.y, HOUSE_SIZE.height),
            width: pct(option.box.w, HOUSE_SIZE.width),
            height: pct(option.box.h, HOUSE_SIZE.height),
            imageRendering: 'pixelated',
            maxWidth: 'none',
          }}
        />
      ))}
      <HouseExtras palette={palette} customizations={customizations} at={houseExtrasAt(template)} />
    </div>
  )
}
