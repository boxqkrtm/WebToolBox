import { expect, test, type Page } from '@playwright/test'

// A MediaRecorder WebM (audio first, video second, no duration in the header) like a real
// screen recording, at an odd, non-16:9 size.
async function recordScreen(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 1573
      canvas.height = 918
      const context = canvas.getContext('2d')!
      let frame = 0
      const draw = () => {
        context.fillStyle = `hsl(${(frame * 12) % 360} 80% 50%)`
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.fillStyle = '#fff'
        context.fillRect((frame * 8) % canvas.width, 200, 120, 120)
        frame += 1
        requestAnimationFrame(draw)
      }
      draw()
      const audioContext = new AudioContext()
      const destination = audioContext.createMediaStreamDestination()
      const oscillator = audioContext.createOscillator()
      oscillator.connect(destination)
      oscillator.start()
      // Audio first, as Chrome hands out tab capture.
      const stream = new MediaStream([
        destination.stream.getAudioTracks()[0],
        ...canvas.captureStream(30).getVideoTracks(),
      ])
      return stream
    }
  })
  await page.goto('/utils/mp4-gif-studio')
  await page.getByTestId('studio-record-button').click()
  await expect(page.getByTestId('studio-recorder-duration')).toHaveText(/00:0[3-9]/, { timeout: 10_000 })
  await page.getByRole('button', { name: 'Stop recording' }).click()
  await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 90_000 })
  await page.locator('#studio-auto-download').uncheck()
}

test.describe('MP4, GIF Studio export of a screen recording', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  for (const format of ['mp4', 'gif', 'webp', 'ogg'] as const) {
    test(`exports the recording as ${format.toUpperCase()}`, async ({ page }) => {
      test.setTimeout(240_000)
      const logs: string[] = []
      page.on('console', (message) => {
        if (message.type() === 'error' || message.type() === 'warning') logs.push(message.text())
      })
      await recordScreen(page)
      // mm:ss.cc of the recording, as the studio measured it.
      const sourceText = await page
        .locator('dt', { hasText: /^Duration$/ })
        .locator('xpath=following-sibling::dd')
        .innerText()
      const [minutes, seconds] = sourceText.trim().split(':').map(Number)
      const sourceDuration = minutes * 60 + seconds
      expect(sourceDuration).toBeGreaterThan(1)

      await page.locator(`label[for="studio-format-${format}"]`).click()
      await page.getByTestId('studio-export-button').click()

      const result = page.getByTestId('studio-result')
      const alert = page.locator('main [role="alert"]')
      await expect(result.or(alert)).toBeVisible({ timeout: 200_000 })
      expect(logs.join('\n')).not.toMatch(/failed|error/i)
      await expect(alert).toHaveCount(0)

      const media = result.locator(format === 'ogg' ? 'audio' : format === 'mp4' ? 'video' : 'img')
      await expect(media).toBeVisible()
      const info = await media.evaluate(async (element) => {
        const source = (element as HTMLMediaElement | HTMLImageElement).src
        const blob = await (await fetch(source)).blob()
        if (element instanceof HTMLImageElement) {
          await element.decode()
          return { size: blob.size, width: element.naturalWidth, height: element.naturalHeight, duration: 0 }
        }
        const mediaElement = element as HTMLMediaElement
        if (mediaElement.readyState < 1) {
          await new Promise((resolve) => mediaElement.addEventListener('loadedmetadata', resolve, { once: true }))
        }
        if (mediaElement.duration === Infinity) {
          mediaElement.currentTime = 1e9
          await new Promise((resolve) => mediaElement.addEventListener('durationchange', resolve, { once: true }))
        }
        const video = element as HTMLVideoElement
        return { size: blob.size, width: video.videoWidth ?? 0, height: video.videoHeight ?? 0, duration: mediaElement.duration }
      })
            expect(info.size).toBeGreaterThan(0)
      if (format === 'gif') {
        // GIF starts at the largest 5% step that fits 1024 px: 65% of 1573x918.
        expect(info).toMatchObject({ width: 1022, height: 596 })
      } else if (format !== 'ogg') {
        expect(info.width).toBeGreaterThan(1500)
        expect(info.height).toBeGreaterThan(900)
      }
      if (format === 'mp4') {
        expect(Math.abs(info.duration - sourceDuration)).toBeLessThan(0.5)
      }
      if (format === 'ogg') {
        // Ogg keeps the audio inside the trim range; a loaded headless run starts the fake audio late.
        expect(info.duration).toBeGreaterThan(1)
        expect(info.duration).toBeLessThan(sourceDuration + 0.5)
      }
    })
  }

  test('starts GIF at a scale that fits 1024 px and keeps a scale the user picked', async ({ page }) => {
    test.setTimeout(120_000)
    await recordScreen(page)
    const scaleValue = page.locator('#studio-scale')

    await expect(scaleValue).toHaveValue('100')
    await page.locator('label[for="studio-format-gif"]').click()
    await expect(scaleValue).toHaveValue('65')
    await expect(page.getByText('1022 × 596')).toBeVisible()
    await page.locator('label[for="studio-format-mp4"]').click()
    await expect(scaleValue).toHaveValue('100')

    // A scale the user set stays when the format changes.
    await scaleValue.fill('50')
    await page.locator('label[for="studio-format-gif"]').click()
    await expect(scaleValue).toHaveValue('50')
  })
})
