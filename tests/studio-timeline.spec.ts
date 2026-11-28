import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, type Page } from '@playwright/test'

// 8 frames x 100 ms: a 0.8 s source.
function createAnimatedGif() {
  const directory = mkdtempSync(join(tmpdir(), 'studio-timeline-'))
  const outputPath = join(directory, 'timeline.gif')
  execFileSync('python3', ['-c', `
from PIL import Image
colors = ('#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#5ac8fa', '#007aff', '#5856d6', '#af52de')
frames = [Image.new('RGB', (64, 48), color) for color in colors]
frames[0].save(${JSON.stringify(outputPath)}, format='GIF', save_all=True, append_images=frames[1:], duration=100, loop=0)
`])
  return { name: 'timeline.gif', mimeType: 'image/gif', buffer: readFileSync(outputPath) }
}

async function openTimelineSource(page: Page) {
  await page.goto('/utils/mp4-gif-studio')
  await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedGif())
  await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
}

test.describe('MP4, GIF Studio timeline', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  test('keeps trim times to at most three decimals', async ({ page }) => {
    test.setTimeout(180_000)
    await openTimelineSource(page)
    const startInput = page.getByRole('spinbutton', { name: 'Start time' })
    // A decoded duration just under 0.8 s still reads as 0.8, not 0.799 or 0.7999999.
    await expect(page.getByRole('spinbutton', { name: 'End time' })).toHaveValue('0.8')

    // 0.35 used to come out as 0.35000000000000003.
    await startInput.fill('0.35')
    await expect(startInput).toHaveValue('0.35')

    await startInput.fill('0.1234')
    await expect(startInput).toHaveValue('0.123')

    await startInput.fill('0')
    const startThumb = page.getByRole('slider', { name: 'Start time' })
    for (let step = 0; step < 9; step += 1) await startThumb.press('ArrowRight')
    await expect(startInput).toHaveValue('0.009')
  })

  test('seeks playback only within the trimmed range', async ({ page }) => {
    test.setTimeout(180_000)
    await openTimelineSource(page)
    await page.getByRole('spinbutton', { name: 'Start time' }).fill('0.2')
    await page.getByRole('spinbutton', { name: 'End time' }).fill('0.6')

    const seekThumb = page.getByRole('slider', { name: 'Playback position' })
    await expect(seekThumb).toHaveAttribute('aria-valuemin', '0.2')
    await expect(seekThumb).toHaveAttribute('aria-valuemax', '0.6')

    const previewTime = () =>
      page.locator('video[aria-label="Preview"]').evaluate((video: HTMLVideoElement) => video.currentTime)

    await seekThumb.press('End')
    await expect(seekThumb).toHaveAttribute('aria-valuenow', '0.6')
    await expect.poll(previewTime).toBeCloseTo(0.6, 2)

    await seekThumb.press('Home')
    await expect(seekThumb).toHaveAttribute('aria-valuenow', '0.2')
    await expect.poll(previewTime).toBeCloseTo(0.2, 2)

    // The trim range is untouched by seeking.
    await expect(page.getByRole('spinbutton', { name: 'Start time' })).toHaveValue('0.2')
    await expect(page.getByRole('spinbutton', { name: 'End time' })).toHaveValue('0.6')
  })
})
