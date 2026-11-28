import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

const legacyMediaRoutes = [
  '/utils/mp4-to-gif',
  '/utils/gif-crop',
  '/utils/gif-cutter',
  '/utils/gif-optimizer',
  '/utils/gif-speed-changer',
  '/utils/gif-to-mp4-webp',
  '/utils/video-cutter-encoder',
  '/utils/video-recorder',
  '/category/gif',
]

function createAnimatedWebp() {
  const directory = mkdtempSync(join(tmpdir(), 'studio-webp-'))
  const outputPath = join(directory, 'animated-color.webp')
  execFileSync('python3', ['-c', `
from PIL import Image
frames = [Image.new('RGB', (48, 32), color) for color in ('#ff3b30', '#34c759', '#007aff')]
frames[0].save(${JSON.stringify(outputPath)}, format='WEBP', save_all=True, append_images=frames[1:], duration=[120, 120, 120], loop=0, quality=80)
`])
  return {
    name: 'animated-color.webp',
    mimeType: 'image/webp',
    buffer: readFileSync(outputPath),
  }
}

function createAnimatedGif() {
  const directory = mkdtempSync(join(tmpdir(), 'studio-gif-'))
  const outputPath = join(directory, 'animated-color.gif')
  execFileSync('python3', ['-c', `
from PIL import Image
frames = [Image.new('RGB', (64, 48), color) for color in ('#ff3b30', '#34c759', '#007aff', '#ffcc00')]
frames[0].save(${JSON.stringify(outputPath)}, format='GIF', save_all=True, append_images=frames[1:], duration=[100, 100, 100, 100], loop=0)
`])
  return {
    name: 'animated-color.gif',
    mimeType: 'image/gif',
    buffer: readFileSync(outputPath),
  }
}

test.describe('MP4, GIF Studio', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  test('permanently redirects legacy media routes to the studio', async ({ request }) => {
    for (const route of legacyMediaRoutes) {
      const response = await request.get(route, { maxRedirects: 0 })

      expect(response.status(), route).toBe(308)
      expect(response.headers().location, route).toBe('/utils/mp4-gif-studio')
    }
  })

  test('allows WebP input', async ({ page }) => {
    await page.goto('/utils/mp4-gif-studio')
    await expect(page.locator('#mp4-gif-studio-upload')).toHaveAttribute(
      'accept',
      'video/*,image/gif,image/webp,.gif,.webp,android/allowCamera'
    )
  })

  test('analyzes and exports an animated WebP', async ({ page }) => {
    test.setTimeout(180_000)
    const ffmpegCoreRequests: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('ffmpeg-core')) ffmpegCoreRequests.push(request.url())
    })

    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedWebp())

    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
    await expect(page.locator('main [role="alert"]')).toHaveCount(0)
    // ImageDecoder + WebCodecs handle analysis and the preview; FFmpeg is only loaded on demand.
    expect(ffmpegCoreRequests).toHaveLength(0)
    await expect(page.locator('video[aria-label="Preview"]')).toBeVisible()

    await page.locator('#studio-auto-download').uncheck()
    await page.getByTestId('studio-export-button').click()
    await expect(page.getByTestId('studio-result')).toBeVisible({ timeout: 150_000 })
    await expect(page.getByTestId('studio-result').locator('video')).toBeVisible()
    await expect(page.getByTestId('studio-result-engine')).toContainText(/WebCodecs|FFmpeg/)
  })

  test('offers no encoder engine, preset or FFmpeg command options', async ({ page }) => {
    test.setTimeout(180_000)
    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedGif())

    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
    await page.getByText('Advanced settings').click()
    await expect(page.locator('#studio-mp4-crf')).toHaveValue('24')
    await expect(page.locator('#studio-encoder-engine')).toHaveCount(0)
    await expect(page.locator('#studio-preset')).toHaveCount(0)
    await expect(page.getByTestId('studio-ffmpeg-command')).toHaveCount(0)
  })
})

test.describe('MP4, GIF Studio layout', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  test('keeps crop fine-tuning and encoding settings collapsed and export pinned', async ({ page }) => {
    test.setTimeout(180_000)
    await page.goto('/utils/mp4-gif-studio')
    await expect(page.getByTestId('studio-export-bar')).toHaveCount(0)

    await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedGif())
    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })

    // Fine-tune crop and advanced settings start collapsed.
    await expect(page.locator('#studio-crop-x')).toBeHidden()
    await expect(page.locator('#studio-mp4-crf')).toBeHidden()

    await page.getByText('Fine-tune crop').click()
    await expect(page.locator('#studio-crop-x')).toBeVisible()

    await page.getByText('Advanced settings').click()
    await expect(page.locator('#studio-mp4-crf')).toBeVisible()

    // The export bar stays pinned to the bottom of the viewport while scrolling.
    const exportBar = page.getByTestId('studio-export-bar')
    await expect(exportBar).toHaveCSS('position', 'fixed')
    const viewportHeight = page.viewportSize()!.height
    for (const scrollY of [0, 10_000]) {
      await page.evaluate((y) => window.scrollTo(0, y), scrollY)
      const box = await exportBar.boundingBox()
      expect(Math.round(box!.y + box!.height)).toBe(viewportHeight)
    }
    await expect(exportBar.getByTestId('studio-export-button')).toBeVisible()
    await exportBar.getByText('GIF', { exact: true }).click()
    await expect(page.getByTestId('studio-export-button')).toHaveText(/GIF$/)

    // While exporting, the status and progress bar stick to the top, below the site header.
    await expect(exportBar.getByTestId('studio-status')).toHaveCount(0)
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const status = document.querySelector<HTMLElement>('[data-testid="studio-status"]')
        if (!status?.querySelector('[role="progressbar"]')) return
        const header = document.querySelector('header')!.getBoundingClientRect()
        const box = status.getBoundingClientRect()
        document.body.dataset.stickyProgress = String(
          getComputedStyle(status).position === 'sticky' && box.top >= header.bottom && box.top < header.bottom + 40
        )
        observer.disconnect()
      })
      observer.observe(document.body, { childList: true, subtree: true })
    })
    await page.locator('#studio-auto-download').uncheck()
    await page.getByTestId('studio-export-button').click()
    await expect(page.getByTestId('studio-result')).toBeVisible({ timeout: 150_000 })
    await expect(page.locator('body')).toHaveAttribute('data-sticky-progress', 'true')
    await expect(page.getByTestId('studio-status')).toContainText('Export complete')

    // The page is padded so the end of the content is not hidden behind the taller bar.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const barBox = await exportBar.boundingBox()
    const download = await page.getByTestId('studio-result').getByRole('link', { name: 'Download' }).boundingBox()
    const lastCard = await page.locator('#studio-source-heading').boundingBox()
    expect(Math.max(download!.y + download!.height, lastCard!.y)).toBeLessThanOrEqual(barBox!.y)
  })
})

test.describe('MP4, GIF Studio crop on touch screens', () => {
  test.use({ colorScheme: 'light', locale: 'en-US', viewport: { width: 390, height: 844 }, hasTouch: true })

  test('blocks scrolling over the preview and keeps edge handles fully tappable', async ({ page }) => {
    test.setTimeout(180_000)
    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedGif())
    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })

    const overlay = page.getByTestId('crop-overlay')
    await expect(overlay).toHaveCSS('touch-action', 'none')

    // With the default full-frame crop the handles sit on the stage edges; none may be clipped.
    const stage = await overlay.locator('xpath=ancestor::div[contains(@class, "bg-zinc-950")]').boundingBox()
    const handle = await page.getByRole('button', { name: 'Top-left resize handle' }).boundingBox()
    expect(handle!.width).toBeGreaterThanOrEqual(44)
    expect(handle!.x).toBeGreaterThanOrEqual(stage!.x)
    expect(handle!.y).toBeGreaterThanOrEqual(stage!.y)
  })
})
