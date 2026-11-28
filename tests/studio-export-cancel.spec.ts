import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import {
  ETA_WINDOW_MS,
  addProgressSample,
  estimateRemainingSeconds,
  formatRemainingTime,
} from '../lib/media/exportEta'

const H264_AAC_FIXTURE = join(__dirname, 'fixtures', 'h264-aac.mp4')

/** Random noise defeats GIF compression and palette reuse, so with slow motion and 30 FPS the export runs for seconds. */
function createSlowGif() {
  const directory = mkdtempSync(join(tmpdir(), 'studio-slow-'))
  const outputPath = join(directory, 'noise.gif')
  execFileSync('python3', ['-c', `
import os
from PIL import Image
frames = [Image.frombytes('RGB', (320, 240), os.urandom(320 * 240 * 3)) for _ in range(240)]
frames[0].save(${JSON.stringify(outputPath)}, format='GIF', save_all=True, append_images=frames[1:], duration=40, loop=0)
`])
  return { name: 'noise.gif', mimeType: 'image/gif', buffer: readFileSync(outputPath) }
}

test.describe('export remaining-time estimate', () => {
  test('formats seconds as mm:ss and keeps counting minutes past an hour', () => {
    expect(formatRemainingTime(0)).toBe('00:00')
    expect(formatRemainingTime(9)).toBe('00:09')
    expect(formatRemainingTime(65)).toBe('01:05')
    expect(formatRemainingTime(75 * 60 + 3)).toBe('75:03')
  })

  test('estimates from the sampled rate and counts down between samples', () => {
    let samples = addProgressSample([], { time: 0, percent: 0 })
    expect(estimateRemainingSeconds(samples, 0)).toBeNull()

    samples = addProgressSample(samples, { time: 10_000, percent: 20 })
    // 20% in 10s -> 80% left takes 40s.
    expect(estimateRemainingSeconds(samples, 10_000)).toBe(40)
    expect(estimateRemainingSeconds(samples, 15_000)).toBe(35)
  })

  test('follows the recent rate and restarts when progress goes backwards', () => {
    let samples = addProgressSample([], { time: 0, percent: 0 })
    samples = addProgressSample(samples, { time: 10_000, percent: 10 })
    samples = addProgressSample(samples, { time: 20_000, percent: 40 })
    samples = addProgressSample(samples, { time: 20_000 + ETA_WINDOW_MS, percent: 70 })
    // Only the last window counts: 30% in 15s -> 30% left takes 15s.
    expect(samples[0].time).toBe(20_000)
    expect(estimateRemainingSeconds(samples, 20_000 + ETA_WINDOW_MS)).toBe(15)

    samples = addProgressSample(samples, { time: 40_000, percent: 5 })
    expect(samples).toEqual([{ time: 40_000, percent: 5 }])
    expect(estimateRemainingSeconds(samples, 40_000)).toBeNull()
  })
})

test.describe('MP4, GIF Studio export cancel and progress', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  test('shows mm:ss time left on long exports, stops on demand, and exports again', async ({ page }) => {
    test.setTimeout(300_000)
    // Time flows normally; it only jumps when the test fast-forwards it.
    await page.clock.install()
    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(createSlowGif())
    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
    await page.getByTestId('studio-export-bar').getByText('GIF', { exact: true }).click()
    await page.locator('#studio-auto-download').uncheck()
    await page.locator('#studio-speed').fill('0.25')
    await page.getByText('Advanced settings').click()
    await page.locator('#studio-gif-fps').fill('30')

    const status = page.getByTestId('studio-status')
    const stop = page.getByTestId('studio-cancel-export')
    await expect(stop).toHaveCount(0)
    await page.getByTestId('studio-export-button').click()
    await expect(stop).toBeVisible()

    // No estimate in the first 5 seconds, then a mm:ss one. The jump keeps this independent of
    // how fast the machine exports.
    await expect(status).toContainText('Exporting with FFmpeg')
    await expect(page.getByTestId('studio-eta')).toHaveCount(0)
    await page.clock.fastForward(6_000)
    await expect(page.getByTestId('studio-eta')).toHaveText(/^\d{2}:\d{2} left$/, {
      timeout: 60_000,
    })

    await stop.click()
    await expect(stop).toHaveCount(0)
    await expect(status).toContainText('Ready to edit')
    await expect(status.getByRole('progressbar')).toHaveCount(0)
    await expect(page.getByTestId('studio-result')).toHaveCount(0)
    await expect(page.getByTestId('studio-export-bar').getByRole('alert')).toHaveCount(0)
    await expect(page.getByTestId('studio-export-button')).toBeEnabled()

    // FFmpeg was terminated; the next export reloads it and finishes.
    await page.getByTestId('studio-export-button').click()
    await expect(page.getByTestId('studio-result')).toBeVisible({ timeout: 240_000 })
    await expect(status).toContainText('Export complete')
  })

  test('shows a percentage while the browser converts the source for a GIF', async ({ page }) => {
    test.setTimeout(180_000)
    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(H264_AAC_FIXTURE)
    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
    await page.getByTestId('studio-export-bar').getByText('GIF', { exact: true }).click()
    await page.locator('#studio-auto-download').uncheck()

    // Record every percentage the progress bar shows while the conversion status is up.
    await page.evaluate(() => {
      const seen: string[] = []
      ;(window as unknown as { conversionProgress: string[] }).conversionProgress = seen
      const observer = new MutationObserver(() => {
        const status = document.querySelector('[data-testid="studio-status"]')
        if (!status?.textContent?.includes('Converting the source')) return
        const value = status.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')
        if (value && seen.at(-1) !== value) seen.push(value)
      })
      observer.observe(document.body, { childList: true, subtree: true, attributes: true })
    })
    await page.getByTestId('studio-export-button').click()
    await expect(page.getByTestId('studio-result')).toBeVisible({ timeout: 150_000 })

    const seen = await page.evaluate(
      () => (window as unknown as { conversionProgress: string[] }).conversionProgress
    )
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.some((value) => Number(value) > 0)).toBe(true)
  })
})
