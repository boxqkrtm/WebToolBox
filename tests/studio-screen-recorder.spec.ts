import { expect, test, type Page } from '@playwright/test'

// Stands in for the screen share picker: an animated canvas stream, with the
// handed-out video tracks kept on window so a test can end them like Chrome's
// "Stop sharing" bar does.
async function mockDisplayMedia(page: Page, mode: 'share' | 'deny' = 'share') {
  await page.addInitScript((mockMode) => {
    const win = window as typeof window & { __sharedTracks: MediaStreamTrack[] }
    win.__sharedTracks = []
    navigator.mediaDevices.getDisplayMedia = async () => {
      if (mockMode === 'deny') {
        throw new DOMException('Permission denied', 'NotAllowedError')
      }
      const canvas = document.createElement('canvas')
      canvas.width = 160
      canvas.height = 90
      const context = canvas.getContext('2d')!
      let frame = 0
      const draw = () => {
        context.fillStyle = `hsl(${(frame * 12) % 360} 80% 50%)`
        context.fillRect(0, 0, canvas.width, canvas.height)
        frame += 1
        requestAnimationFrame(draw)
      }
      draw()
      const stream = canvas.captureStream(30)
      win.__sharedTracks.push(...stream.getVideoTracks())
      // Shared tab audio outlives the video track, so the recorder must react to the video ending.
      const audioContext = new AudioContext()
      const destination = audioContext.createMediaStreamDestination()
      audioContext.createOscillator().connect(destination)
      stream.addTrack(destination.stream.getAudioTracks()[0])
      return stream
    }
  }, mode)
}

test.describe('MP4, GIF Studio screen recording', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  test('records the screen and loads the recording into the editor', async ({ page }) => {
    test.setTimeout(120_000)
    await mockDisplayMedia(page)
    await page.goto('/utils/mp4-gif-studio')

    await page.getByTestId('studio-record-button').click()
    await expect(page.getByTestId('studio-recorder')).toContainText('Recording')
    await expect(page.getByRole('button', { name: 'Upload video, GIF, or WebP', exact: true })).toHaveAttribute(
      'aria-disabled',
      'true'
    )

    await page.getByRole('button', { name: 'Pause' }).click()
    await expect(page.getByTestId('studio-recorder')).toContainText('Paused')
    await page.getByRole('button', { name: 'Resume' }).click()
    await expect(page.getByTestId('studio-recorder-duration')).toHaveText('00:02', { timeout: 10_000 })

    await page.getByRole('button', { name: 'Stop recording' }).click()

    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 90_000 })
    await expect(page.locator('main [role="alert"]')).toHaveCount(0)
    await expect(page.locator('video[aria-label="Preview"]')).toBeVisible()
    await expect(page.getByText(/recording_.*\.webm/).first()).toBeVisible()
  })

  test('stops recording automatically when screen sharing ends', async ({ page }) => {
    test.setTimeout(120_000)
    await mockDisplayMedia(page)
    await page.goto('/utils/mp4-gif-studio')

    await page.getByTestId('studio-record-button').click()
    await expect(page.getByTestId('studio-recorder-duration')).toHaveText(/00:(0[3-9]|[1-5][0-9])/, { timeout: 15_000 })

    // Chrome's "Stop sharing" ends the track and fires `ended`; a plain stop() does not fire it.
    await page.evaluate(() => {
      const win = window as typeof window & { __sharedTracks: MediaStreamTrack[] }
      for (const track of win.__sharedTracks) {
        track.stop()
        track.dispatchEvent(new Event('ended'))
      }
    })

    await expect(page.getByTestId('studio-recorder')).toHaveCount(0)
    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 90_000 })
    await expect(page.locator('video[aria-label="Preview"]')).toBeVisible()
  })

  test('returns to the upload area quietly when sharing is cancelled', async ({ page }) => {
    await mockDisplayMedia(page, 'deny')
    await page.goto('/utils/mp4-gif-studio')

    await page.getByTestId('studio-record-button').click()

    await expect(page.getByTestId('studio-record-button')).toBeVisible()
    await expect(page.locator('main [role="alert"]')).toHaveCount(0)
  })
})
