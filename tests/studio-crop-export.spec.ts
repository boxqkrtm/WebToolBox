import { join } from 'node:path'

import { expect, test } from '@playwright/test'

// 320x240 H.264 + AAC: red, green / blue, white quadrants. The rotated copy carries a 90° display matrix.
const FIXTURES = {
  plain: join(__dirname, 'fixtures', 'quadrants.mp4'),
  rotated: join(__dirname, 'fixtures', 'quadrants-rotated.mp4'),
}

test.describe('MP4, GIF Studio crop export', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  test.beforeEach(async ({ page }) => {
    // Safari ignores drawImage's source rectangle for a VideoFrame and draws the whole frame.
    await page.addInitScript(() => {
      for (const Context of [CanvasRenderingContext2D, OffscreenCanvasRenderingContext2D]) {
        const drawImage = Context.prototype.drawImage as (...args: unknown[]) => void
        Context.prototype.drawImage = function (this: unknown, ...args: unknown[]) {
          if (args.length === 9 && args[0] instanceof VideoFrame) {
            const frame = args[0]
            return drawImage.call(this, frame, 0, 0, frame.displayWidth, frame.displayHeight, ...args.slice(5))
          }
          return drawImage.apply(this, args)
        } as typeof Context.prototype.drawImage
      }
    })
  })

  for (const [name, fixture] of Object.entries(FIXTURES)) {
    test(`exports only the cropped quadrant of a ${name} source with the browser encoder`, async ({ page }) => {
      test.setTimeout(180_000)
      await page.goto('/utils/mp4-gif-studio')
      await page.locator('#mp4-gif-studio-upload').setInputFiles(fixture)
      await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
      await page.locator('#studio-auto-download').uncheck()

      await page.getByText('Fine-tune crop').click()
      await page.locator('#studio-crop-width').fill('50')
      await page.locator('#studio-crop-height').fill('50')
      await page.locator('#studio-crop-x').fill('50')
      await page.getByTestId('studio-export-button').click()

      const result = page.getByTestId('studio-result')
      await expect(result).toBeVisible({ timeout: 150_000 })
      await expect(page.getByTestId('studio-result-engine')).toContainText('WebCodecs')

      const frame = await result.locator('video').evaluate(async (video: HTMLVideoElement) => {
        if (video.readyState < 2) await new Promise((resolve) => video.addEventListener('loadeddata', resolve, { once: true }))
        video.currentTime = 0.5
        await new Promise((resolve) => video.addEventListener('seeked', resolve, { once: true }))
        const canvas = document.createElement('canvas')
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
        const context = canvas.getContext('2d', { willReadFrequently: true })!
        context.drawImage(video, 0, 0)
        const colors = new Set<string>()
        for (const fy of [0.1, 0.5, 0.9]) {
          for (const fx of [0.1, 0.5, 0.9]) {
            const [r, g, b] = context.getImageData(Math.floor(canvas.width * fx), Math.floor(canvas.height * fy), 1, 1).data
            colors.add([r, g, b].map((value) => (value > 127 ? 1 : 0)).join(''))
          }
        }
        return { width: video.videoWidth, height: video.videoHeight, colors: [...colors] }
      })
      // Half of the displayed frame each way, and a single quadrant's color rather than the whole frame.
      expect(frame).toMatchObject(name === 'rotated' ? { width: 120, height: 160 } : { width: 160, height: 120 })
      expect(frame.colors).toHaveLength(1)
    })
  }
})
