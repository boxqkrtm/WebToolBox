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

  test('exports a GIF to royalty-free WebM with the FFmpeg-only engine', async ({ page }) => {
    test.setTimeout(180_000)
    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedGif())

    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
    await page.locator('#studio-auto-download').uncheck()
    await page.getByText('Advanced settings').click()
    await page.locator('#studio-encoder-engine').click()
    await page.getByRole('option', { name: /FFmpeg \(WebAssembly\) only/ }).click()
    await page.getByTestId('studio-export-button').click()

    await expect(page.getByTestId('studio-result')).toBeVisible({ timeout: 150_000 })
    await expect(page.getByTestId('studio-result-engine')).toContainText('FFmpeg (WebAssembly)')
    await expect(page.getByTestId('studio-result')).toContainText('64 × 48')
    await expect(page.getByTestId('studio-webm-fallback')).toBeVisible()
    await expect(page.getByTestId('studio-result').getByRole('link', { name: 'Download' }))
      .toHaveAttribute('download', 'animated-color-edited.webm')
  })

  test('defaults to the auto preset and forces FFmpeg for an explicit preset', async ({ page }) => {
    test.setTimeout(180_000)
    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedGif())

    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
    await page.getByText('Advanced settings').click()
    const command = page.getByTestId('studio-ffmpeg-command')
    await expect(page.locator('#studio-preset')).toContainText('Auto (fastest available)')
    await expect(command).toContainText('-preset ultrafast')

    await page.locator('#studio-auto-download').uncheck()
    await page.locator('#studio-preset').click()
    await page.getByRole('option', { name: 'Medium' }).click()
    await expect(command).toContainText('-preset medium')
    await page.getByTestId('studio-export-button').click()

    await expect(page.getByTestId('studio-result')).toBeVisible({ timeout: 150_000 })
    await expect(page.getByTestId('studio-result-engine')).toContainText('FFmpeg (WebAssembly)')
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
    await expect(page.locator('#studio-encoder-engine')).toBeHidden()
    await expect(page.getByTestId('studio-ffmpeg-command')).toBeHidden()

    await page.getByText('Fine-tune crop').click()
    await expect(page.locator('#studio-crop-x')).toBeVisible()

    await page.getByText('Advanced settings').click()
    await expect(page.locator('#studio-encoder-engine')).toBeVisible()
    // The FFmpeg command is the last thing in the advanced section.
    const advanced = page.getByTestId('studio-advanced')
    await expect(advanced.getByTestId('studio-ffmpeg-command')).toBeVisible()
    const lastBlock = advanced.locator(':scope > div > *').last()
    await expect(lastBlock.getByTestId('studio-ffmpeg-command')).toBeVisible()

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
  })
})
