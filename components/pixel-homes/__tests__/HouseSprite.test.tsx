import React from 'react'
import { render, waitFor } from '@testing-library/react'

jest.mock('../HouseSVG', () => ({
  __esModule: true,
  default: ({ template }: { template: string }) => <svg data-house-svg={template} />,
  HouseExtras: ({ customizations, at }: { customizations?: { houseBoardText?: string }; at: { sign: { x: number; y: number } } }) =>
    customizations?.houseBoardText ? <svg data-house-extras={`${at.sign.x},${at.sign.y}`} /> : null,
}))

import HouseSprite from '../HouseSprite'
import { HOUSE_LAYER_SETS, PLACEHOLDER_LAYER_SETS } from '@/lib/pixel-homes/house-layers'

const set = PLACEHOLDER_LAYER_SETS.cabin_v1

describe('HouseSprite', () => {
  test('draws HouseSVG when the template isn\'t switched on', () => {
    const { container } = render(<HouseSprite template="cabin_v1" palette="thread_sage" />)
    expect(container.querySelector('[data-house-svg="cabin_v1"]')).not.toBeNull()
    expect(container.querySelector('[data-house-sprite]')).toBeNull()
  })

  test('keeps HouseSVG for an option the art doesn\'t draw', () => {
    const { container } = render(<HouseSprite template="cabin_v1" palette="thread_sage" layerSet={HOUSE_LAYER_SETS.cabin_v1} customizations={{ doorStyle: 'revolving' as never }} />)
    expect(container.querySelector('[data-house-svg]')).not.toBeNull()
  })

  test('blankWhileLoading still draws HouseSVG when there is no art to wait for', () => {
    const { container } = render(<HouseSprite template="cabin_v1" palette="thread_sage" blankWhileLoading />)
    expect(container.querySelector('[data-house-svg="cabin_v1"]')).not.toBeNull()
  })

  describe('with layers', () => {
    const swapped: string[] = []
    beforeAll(() => {
      ;(global as any).Image = class {
        onload: (() => void) | null = null
        naturalWidth = 2
        naturalHeight = 1
        set src(_v: string) { setTimeout(() => this.onload?.(), 0) }
      }
      HTMLCanvasElement.prototype.getContext = function () {
        return {
          drawImage() {},
          // one roof-key pixel, one plain pixel
          getImageData: () => ({ data: new Uint8ClampedArray([0x00, 0xd0, 0xd0, 255, 1, 2, 3, 255]) }),
          putImageData: (img: { data: Uint8ClampedArray }) => swapped.push([...img.data.slice(0, 3)].join(',')),
        }
      } as any
      HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) { cb(new Blob(['png'])) }
      let n = 0
      ;(URL as any).createObjectURL = jest.fn(() => `blob:layer-${++n}`)
    })

    test('stacks the recoloured base and roof once they are ready, in the palette', async () => {
      const { container } = render(<HouseSprite template="cabin_v1" palette="pixel_petals" layerSet={set} className="w-full" />)
      // HouseSVG while the layers load, so nothing flashes key colours
      expect(container.querySelector('[data-house-svg]')).not.toBeNull()
      await waitFor(() => expect(container.querySelector('[data-house-sprite="cabin_v1"]')).not.toBeNull())
      const imgs = [...container.querySelectorAll('img')].map((i) => i.getAttribute('src'))
      expect(imgs).toHaveLength(2)
      expect(imgs.every((src) => src?.startsWith('blob:layer-'))).toBe(true)
      // pixel_petals roof step 3 is #c4473a
      expect(swapped).toContain('196,71,58')
    })

    test('blankWhileLoading: no HouseSVG on the way to the art', async () => {
      const { container } = render(<HouseSprite template="cabin_v1" palette="thread_sage" layerSet={set} customizations={{ roofColor: '#123456' }} blankWhileLoading />)
      expect(container.querySelector('[data-house-svg]')).toBeNull()
      await waitFor(() => expect(container.querySelector('[data-house-sprite="cabin_v1"]')).not.toBeNull())
      expect(container.querySelector('[data-house-svg]')).toBeNull()
    })

    test('blankWhileLoading: HouseSVG after all when the art can\'t load', async () => {
      const WorkingImage = (global as any).Image
      ;(global as any).Image = class {
        onerror: (() => void) | null = null
        set src(_v: string) { setTimeout(() => this.onerror?.(), 0) }
      }
      try {
        const { container } = render(<HouseSprite template="cabin_v1" palette="thread_sage" layerSet={set} customizations={{ roofColor: '#654321' }} blankWhileLoading />)
        await waitFor(() => expect(container.querySelector('[data-house-svg="cabin_v1"]')).not.toBeNull())
      } finally {
        ;(global as any).Image = WorkingImage
      }
    })

    test('own colours: the layers are painted in a ramp built from the picked colour', async () => {
      swapped.length = 0
      const { container } = render(<HouseSprite template="cabin_v1" palette="thread_sage" layerSet={set} customizations={{ roofColor: '#7e0101' }} />)
      await waitFor(() => expect(container.querySelector('[data-house-sprite="cabin_v1"]')).not.toBeNull())
      // the roof key's main step is the picked colour itself
      expect(swapped).toContain('126,1,1')
    })

    test('the real art adds its chimney and window sprites, with the sign laid over', async () => {
      const { container } = render(
        <HouseSprite template="townhouse_v1" palette="thread_sage" layerSet={HOUSE_LAYER_SETS.townhouse_v1}
          customizations={{ windowStyle: 'round', doorStyle: 'double', houseBoardText: 'Hi' }} />
      )
      await waitFor(() => expect(container.querySelector('[data-house-sprite="townhouse_v1"]')).not.toBeNull())
      // base, roof, two windows, the default chimney; "double" is the townhouse's own door
      expect(container.querySelectorAll('img')).toHaveLength(5)
      expect(container.querySelector('[data-house-extras="100,64"]')).not.toBeNull()
    })
  })
})
