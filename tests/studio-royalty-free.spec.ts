import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// 2 s, 160x120, H.264 + AAC: codecs the royalty-free FFmpeg core cannot decode.
const H264_AAC_FIXTURE = join(__dirname, 'fixtures', 'h264-aac.mp4')

function createAnimatedWebp() {
  const directory = mkdtempSync(join(tmpdir(), 'studio-rf-webp-'))
  const outputPath = join(directory, 'frames.webp')
  execFileSync('python3', ['-c', `
from PIL import Image
frames = [Image.new('RGB', (48, 32), color) for color in ('#ff3b30', '#34c759', '#007aff')]
frames[0].save(${JSON.stringify(outputPath)}, format='WEBP', save_all=True, append_images=frames[1:], duration=[120, 120, 120], loop=0, quality=80)
`])
  return { name: 'frames.webp', mimeType: 'image/webp', buffer: readFileSync(outputPath) }
}

function trackThirdPartyRequests(page: Page) {
  const thirdParty: string[] = []
  const coreRequests: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname.includes('ffmpeg-core')) coreRequests.push(url.href)
    if (url.hostname !== 'localhost' && !url.protocol.startsWith('blob') && !url.protocol.startsWith('data')) {
      thirdParty.push(url.href)
    }
  })
  return { thirdParty, coreRequests }
}

async function loadH264Source(page: Page) {
  await page.goto('/utils/mp4-gif-studio')
  await page.locator('#mp4-gif-studio-upload').setInputFiles(H264_AAC_FIXTURE)
  await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
  await page.locator('#studio-auto-download').uncheck()
}

test.describe('MP4, GIF Studio royalty-free pipeline', () => {
  test.use({ colorScheme: 'light', locale: 'en-US' })

  test('exports a GIF from an H.264 source through the browser-decoded intermediate', async ({ page }) => {
    test.setTimeout(180_000)
    const requests = trackThirdPartyRequests(page)
    await loadH264Source(page)

    await page.locator('label[for="studio-format-gif"]').click()
    await page.getByTestId('studio-export-button').click()

    const result = page.getByTestId('studio-result')
    await expect(result).toBeVisible({ timeout: 150_000 })
    await expect(result.locator('img')).toBeVisible()
    await expect(result).toContainText('160 × 120')
    await expect(page.getByTestId('studio-result-engine')).toContainText('FFmpeg (WebAssembly)')
    await expect(page.locator('main [role="alert"]')).toHaveCount(0)

    expect(requests.coreRequests.length).toBeGreaterThan(0)
    for (const url of requests.coreRequests) {
      expect(new URL(url).pathname).toMatch(/^\/ffmpeg\/ffmpeg-core\.(js|wasm)$/)
    }
    expect(requests.thirdParty).toEqual([])
  })

  test('exports only the audio as Opus in Ogg with fixed settings', async ({ page }) => {
    test.setTimeout(180_000)
    await loadH264Source(page)

    await page.locator('label[for="studio-format-ogg"]').click()
    await page.getByText('Advanced settings').click()
    await expect(page.getByTestId('studio-advanced')).toContainText('Encoder settings are fixed')
    await page.getByTestId('studio-export-button').click()

    const result = page.getByTestId('studio-result')
    await expect(result).toBeVisible({ timeout: 150_000 })
    await expect(result.locator('audio')).toBeVisible()
    await expect(result.locator('video, img')).toHaveCount(0)
    await expect(result).not.toContainText('×')
    await expect(result.getByRole('link', { name: 'Download' })).toHaveAttribute(
      'download',
      'h264-aac-edited.ogg'
    )

    const file = await result.locator('audio').evaluate(async (audio: HTMLAudioElement) => {
      const blob = await (await fetch(audio.src)).blob()
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const text = Array.from(bytes.slice(0, 200), (byte) => String.fromCharCode(byte)).join('')
      return {
        type: blob.type,
        ogg: text.startsWith('OggS'),
        opus: text.includes('OpusHead'),
        duration: await new Promise<number>((resolve) => {
          if (audio.readyState >= 1) resolve(audio.duration)
          else audio.addEventListener('loadedmetadata', () => resolve(audio.duration), { once: true })
        }),
      }
    })
    expect(file).toMatchObject({ type: 'audio/ogg', ogg: true, opus: true })
    expect(file.duration).toBeGreaterThan(1.5)
    expect(file.duration).toBeLessThan(2.5)
  })

  test('disables Ogg output for a source without audio', async ({ page }) => {
    test.setTimeout(120_000)
    await page.goto('/utils/mp4-gif-studio')
    await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedWebp())
    await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 100_000 })

    await expect(page.locator('#studio-format-ogg')).toBeDisabled()
    await page.locator('label[for="studio-format-ogg"]').click({ force: true })
    await expect(page.locator('#studio-format-mp4')).toBeChecked()
  })

  test('exports MP4 with the browser encoder when it can encode H.264', async ({ page }) => {
    test.setTimeout(180_000)
    await loadH264Source(page)

    const canEncodeH264 = await page.evaluate(async () => {
      if (typeof VideoEncoder !== 'function') return false
      const support = await VideoEncoder.isConfigSupported({
        codec: 'avc1.42001f',
        width: 160,
        height: 120,
      })
      return support.supported === true
    })
    test.skip(!canEncodeH264, 'This browser build has no H.264 encoder')

    await page.getByTestId('studio-export-button').click()
    const result = page.getByTestId('studio-result')
    await expect(result).toBeVisible({ timeout: 150_000 })
    await expect(page.getByTestId('studio-result-engine')).toContainText('WebCodecs')
    await expect(result.getByRole('link', { name: 'Download' })).toHaveAttribute(
      'download',
      'h264-aac-edited.mp4'
    )
    await expect(page.getByTestId('studio-vp9-fallback')).toHaveCount(0)
  })

  test('loads gifsicle from the site instead of a CDN', async ({ page }) => {
    test.setTimeout(180_000)
    const requests = trackThirdPartyRequests(page)
    const gifsicleRequests: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('gifsicle')) gifsicleRequests.push(new URL(request.url()).pathname)
    })
    await loadH264Source(page)

    await page.locator('label[for="studio-format-gif"]').click()
    await page.getByText('Advanced settings').click()
    await page.locator('#studio-gif-gifsicle-lossy').fill('80')
    await page.getByTestId('studio-export-button').click()

    await expect(page.getByTestId('studio-result')).toBeVisible({ timeout: 150_000 })
    expect(gifsicleRequests).toContain('/vendor/gifsicle/gifsicle.min.js')
    expect(requests.thirdParty).toEqual([])
  })

  test.describe('without AudioEncoder (iOS Safari)', () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(() => {
        Reflect.deleteProperty(window, 'AudioEncoder')
      })
    })

    for (const speed of [1, 2]) {
      test(`keeps H.264 from the browser and adds Opus audio with FFmpeg at ${speed}x`, async ({ page }) => {
        test.setTimeout(180_000)
        await loadH264Source(page)
        const canEncodeH264 = await page.evaluate(async () => {
          if (typeof VideoEncoder !== 'function') return false
          const support = await VideoEncoder.isConfigSupported({ codec: 'avc1.42001f', width: 160, height: 120 })
          return support.supported === true
        })
        test.skip(!canEncodeH264, 'This browser build has no H.264 encoder')

        if (speed !== 1) await page.locator('#studio-speed').fill(`${speed}`)
        await page.getByText('Advanced settings').click()
        await expect(page.locator('#studio-include-audio')).toBeChecked()
        await page.getByTestId('studio-export-button').click()

        const result = page.getByTestId('studio-result')
        await expect(result).toBeVisible({ timeout: 150_000 })
        await expect(page.getByTestId('studio-result-engine')).toContainText('WebCodecs')
        await expect(page.getByTestId('studio-vp9-fallback')).toHaveCount(0)
        await expect(result.getByRole('link', { name: 'Download' })).toHaveAttribute(
          'download',
          'h264-aac-edited.mp4'
        )
        const file = await result.locator('video').evaluate(async (video: HTMLVideoElement) => {
          const blob = await (await fetch(video.src)).blob()
          const bytes = new Uint8Array(await blob.arrayBuffer())
          const text = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')
          return {
            type: blob.type,
            h264: text.includes('avc1'),
            opus: text.includes('Opus'),
            tracks: text.split('trak').length - 1,
            duration: await new Promise<number>((resolve) => {
              if (video.readyState >= 1) resolve(video.duration)
              else video.addEventListener('loadedmetadata', () => resolve(video.duration), { once: true })
            }),
          }
        })
        expect(file).toMatchObject({ type: 'video/mp4', h264: true, opus: true, tracks: 2 })
        expect(file.duration).toBeGreaterThan(2 / speed - 0.3)
        expect(file.duration).toBeLessThan(2 / speed + 0.3)
      })
    }
  })

  test.describe('without WebCodecs', () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(() => {
        for (const name of ['VideoEncoder', 'VideoDecoder', 'VideoFrame', 'AudioEncoder', 'AudioDecoder']) {
          Reflect.deleteProperty(window, name)
        }
      })
    })

    test('previews and exports an animated WebP with the FFmpeg core alone', async ({ page }) => {
      test.setTimeout(180_000)
      const requests = trackThirdPartyRequests(page)
      await page.goto('/utils/mp4-gif-studio')
      await page.locator('#mp4-gif-studio-upload').setInputFiles(createAnimatedWebp())

      await expect(page.getByText('Ready to edit')).toBeVisible({ timeout: 150_000 })
      // The VP8 preview proxy plays in a <video>.
      await expect(page.locator('video[aria-label="Preview"]')).toBeVisible()
      await page.locator('#studio-auto-download').uncheck()
      await page.getByTestId('studio-export-button').click()

      const result = page.getByTestId('studio-result')
      await expect(result).toBeVisible({ timeout: 150_000 })
      await expect(page.getByTestId('studio-result-engine')).toContainText('FFmpeg (WebAssembly)')
      await expect(page.getByTestId('studio-vp9-fallback')).toBeVisible()
      await expect(result).toContainText('48 × 32')
      await expect(result.getByRole('link', { name: 'Download' })).toHaveAttribute(
        'download',
        'frames-edited.mp4'
      )
      const codec = await result.locator('video').evaluate(async (video: HTMLVideoElement) => {
        const blob = await (await fetch(video.src)).blob()
        const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer())
        return { type: blob.type, vp9: Array.from(head, (b) => String.fromCharCode(b)).join('').includes('vp09') }
      })
      expect(codec).toEqual({ type: 'video/mp4', vp9: true })
      expect(requests.coreRequests.length).toBeGreaterThan(0)
      expect(requests.thirdParty).toEqual([])
    })

    test('explains that an H.264 source needs a browser that can convert it', async ({ page }) => {
      test.setTimeout(120_000)
      await loadH264Source(page)
      await page.getByTestId('studio-export-button').click()

      await expect(page.locator('main [role="alert"]')).toContainText(
        "This browser cannot convert this video's codec",
        { timeout: 100_000 }
      )
      // Errors show in the fixed export bar, next to the button that caused them.
      await expect(page.getByTestId('studio-export-bar').getByRole('alert')).toBeVisible()
    })
  })
})
