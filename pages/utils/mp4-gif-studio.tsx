'use client'

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { CSSProperties } from 'react'
import { FFmpeg } from '@ffmpeg/ffmpeg'
import type { LogEventCallback } from '@ffmpeg/ffmpeg'
import { fetchFile, toBlobURL } from '@ffmpeg/util'
import {
  Crop,
  Download,
  FileVideo2,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Settings2,
  SlidersHorizontal,
  Square,
} from 'lucide-react'

import CropOverlay from '@/components/media/CropOverlay'
import { PlaybackSeekBar } from '@/components/media/PlaybackSeekBar'
import ScreenRecorder from '@/components/media/ScreenRecorder'

import type { CropOverlayLabels, CropRect } from '@/components/media/CropOverlay'
import {
  TimeRangeControl,
  formatStudioTime,
} from '@/components/media/TimeRangeControl'
import type { TimeRangeEndpoint } from '@/components/media/TimeRangeControl'
import UtilsLayout from '@/components/layout/UtilsLayout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { CollapsibleSection } from '@/components/ui/collapsible-section'
import { FileUploadButton } from '@/components/ui/file-upload-button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useI18n } from '@/lib/i18n/i18nContext'
import {
  MAX_GIFSICLE_LOSSY,
  optimizeGifWithGifsicle,
} from '@/lib/media/gifsicle'
import {
  FFMPEG_CORE_BASE_URL,
  MAX_ESTIMATED_MEMORY_BYTES,
  MAX_SOURCE_BYTES,
  buildStudioPreviewCommand,
  buildStudioAudioMuxArgs,
  buildStudioExportPlan,
  buildStudioProbeCommand,
  estimateMp4Bytes,
  estimateStudioPeakMemoryBytes,
  formatStudioBytes,
  getDefaultStudioScale,
  getStudioOutputGeometry,
  parseStudioProbe,
} from '@/lib/media/mp4GifStudio'
import {
  ETA_MIN_ELAPSED_MS,
  addProgressSample,
  estimateRemainingSeconds,
  formatRemainingTime,
} from '@/lib/media/exportEta'
import type { ProgressSample } from '@/lib/media/exportEta'
import {
  decodeWebpSource,
  writeDecodedWebpAsWebm,
} from '@/lib/media/webpSource'
import {
  BrowserStudioAbortError,
  BrowserStudioUnsupportedError,
  canFfmpegDecodeSource,
  createBrowserPreviewProxy,
  createFfmpegIntermediate,
  exportMp4WithBrowser,
  hasWebCodecsVideoSupport,
  probeBrowserStudioSource,
} from '@/lib/media/browserStudio'
import type { BrowserStudioSource } from '@/lib/media/browserStudio'
import type {
  StudioMediaMetadata,
  StudioOutputFormat,
  StudioOutputGeometry,
  StudioSettings,
} from '@/lib/media/mp4GifStudio'

const UPLOAD_ID = 'mp4-gif-studio-upload'
const FULL_CROP: CropRect = { x: 0, y: 0, width: 100, height: 100 }

type ExportEngine = 'browserHardware' | 'browser' | 'ffmpeg'

const EXPORT_ENGINE_LABEL_KEYS: Record<ExportEngine, string> = {
  browserHardware: 'common.tools.mp4GifStudio.page.engine.resultBrowserHardware',
  browser: 'common.tools.mp4GifStudio.page.engine.resultBrowser',
  ffmpeg: 'common.tools.mp4GifStudio.page.engine.resultFfmpeg',
}

const subscribeToNothing = () => () => {}
const getServerWebCodecsSnapshot = () => false

type StudioPhase =
  | 'idle'
  | 'loadingEngine'
  | 'analyzing'
  | 'preparingPreview'
  | 'convertingSource'
  | 'ready'
  | 'exporting'
  | 'optimizing'
  | 'complete'
type PreviewKind = 'video' | 'image'

type ResultState = {
  format: StudioOutputFormat
  geometry: StudioOutputGeometry
  effectiveDuration: number
  engine: ExportEngine
  fileName: string
  /** The browser could not encode H.264, so the MP4 holds royalty-free VP9 + Opus. */
  vp9Fallback: boolean
  size: number
  settings: StudioSettings
}

/** The file currently loaded in the editor. `sourceId` changes whenever the file changes. */
type CurrentSource = {
  sourceId: number
  file: File
  source: StudioSource
}

/** The source written into the FFmpeg virtual filesystem, created lazily on first FFmpeg use. */
type FfmpegSource = {
  sourceId: number
  inputName: string
  metadata: StudioMediaMetadata
}

type BrowserSourceEntry = {
  sourceId: number
  /** `null` means the browser could not read the source. */
  source: BrowserStudioSource | null
}

const PHASE_KEYS: Record<Exclude<StudioPhase, 'idle'>, string> = {
  loadingEngine: 'common.tools.mp4GifStudio.page.status.loadingEngine',
  convertingSource: 'common.tools.mp4GifStudio.page.status.convertingSource',
  analyzing: 'common.tools.mp4GifStudio.page.status.analyzing',
  preparingPreview: 'common.tools.mp4GifStudio.page.status.preparingPreview',
  ready: 'common.tools.mp4GifStudio.page.status.ready',
  exporting: 'common.tools.mp4GifStudio.page.status.exporting',
  optimizing: 'common.tools.mp4GifStudio.page.status.optimizingGif',
  complete: 'common.tools.mp4GifStudio.page.status.exportComplete',
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(Math.max(value, minimum), maximum)
}

async function safeDelete(ffmpeg: FFmpeg, path: string) {
  if (!path) return
  try {
    await ffmpeg.deleteFile(path)
  } catch {
    // The virtual file may not exist after a failed or cancelled job.
  }
}

async function probeWithFfmpeg(
  ffmpeg: FFmpeg,
  inputName: string,
  probeName: string,
  fallbackDuration?: number
): Promise<StudioMediaMetadata> {
  const probeLogs: string[] = []
  const probeLogHandler: LogEventCallback = ({ message }) => {
    probeLogs.push(message)
    if (probeLogs.length > 20) probeLogs.shift()
  }
  ffmpeg.on('log', probeLogHandler)
  let probeExitCode: number
  try {
    probeExitCode = await ffmpeg.ffprobe(buildStudioProbeCommand(inputName, probeName))
  } finally {
    ffmpeg.off('log', probeLogHandler)
  }

  let rawProbe: string
  try {
    rawProbe = String(await ffmpeg.readFile(probeName, 'utf8'))
  } catch {
    throw new Error(
      `FFprobe exited with code ${probeExitCode}: ${probeLogs.slice(-4).join(' | ')}`
    )
  }
  return parseStudioProbe(rawProbe, fallbackDuration)
}

async function createFfmpegPreview(
  ffmpeg: FFmpeg,
  metadata: StudioMediaMetadata,
  inputName: string,
  proxyName: string
): Promise<Blob> {
  try {
    const exitCode = await ffmpeg.exec(
      buildStudioPreviewCommand(metadata, inputName, proxyName)
    )
    if (exitCode !== 0) {
      throw new Error(`Preview generation exited with code ${exitCode}`)
    }
    const proxyData = await ffmpeg.readFile(proxyName)
    if (typeof proxyData === 'string') {
      throw new Error('Preview generation returned text output')
    }
    return new Blob([proxyData], { type: 'video/webm' })
  } finally {
    await safeDelete(ffmpeg, proxyName)
  }
}

async function canUseNativeVideoPreview(url: string): Promise<boolean> {
  const video = document.createElement('video')
  video.preload = 'auto'
  video.muted = true
  video.playsInline = true
  video.src = url
  video.load()

  try {
    await video.play()
    return video.videoWidth > 0 && video.videoHeight > 0
  } catch {
    return false
  } finally {
    video.pause()
    video.removeAttribute('src')
    video.load()
  }
}

type StudioSource = {
  kind: 'mp4' | 'gif' | 'image' | 'video'
  extension: 'mp4' | 'gif' | 'webp' | 'webm' | 'mov' | 'mkv' | 'avi' | 'm4v' | 'video'
}
const VIDEO_EXTENSION_PATTERN = /\.(mp4|webm|mov|mkv|avi|m4v|3gp|3g2|mpeg|mpg|m2v|mpe|ts|mts|m2ts|flv|f4v|wmv|asf|ogv|ogm|vob|rm|rmvb|divx)$/i
const STUDIO_UPLOAD_ACCEPT = 'video/*,image/gif,image/webp,.gif,.webp,android/allowCamera'

function isImageStudioSource(source: StudioSource) {
  return source.kind === 'gif' || source.kind === 'image'
}

function getStudioSource(file: File): StudioSource | null {
  const lowerName = file.name.toLowerCase()
  if (file.type === 'image/gif' || lowerName.endsWith('.gif')) {
    return { kind: 'gif', extension: 'gif' }
  }
  if (file.type === 'image/webp' || lowerName.endsWith('.webp')) {
    return { kind: 'image', extension: 'webp' }
  }

  if (file.type === 'video/mp4' || lowerName.endsWith('.mp4')) {
    return { kind: 'mp4', extension: 'mp4' }
  }

  const extension = lowerName.match(VIDEO_EXTENSION_PATTERN)?.[1]
  if (file.type.startsWith('video/') || extension) {
    return {
      kind: 'video',
      extension:
        extension === 'webm' ||
        extension === 'mov' ||
        extension === 'mkv' ||
        extension === 'avi' ||
        extension === 'm4v'
          ? extension
          : 'video',
    }
  }
  return null
}

function getBaseName(fileName: string) {
  const withoutExtension = fileName.replace(/\.(?:mp4|gif|webp|webm|mov|mkv|avi|m4v|3gp|3g2|mpeg|mpg|m2v|mpe|ts|mts|m2ts|flv|f4v|wmv|asf|ogv|ogm|vob|rm|rmvb|divx)$/i, '')
  return withoutExtension || 'media'
}

function getOutputMimeType(format: StudioOutputFormat) {
  if (format === 'mp4') return 'video/mp4'
  if (format === 'gif') return 'image/gif'
  if (format === 'ogg') return 'audio/ogg'
  return 'image/webp'
}

function downloadStudioResult(url: string, fileName: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.hidden = true
  document.body.appendChild(link)
  link.click()
  link.remove()
}

export default function Mp4GifStudioPage() {
  const { t } = useI18n()
  const ffmpegRef = useRef<FFmpeg | null>(null)
  const loadPromiseRef = useRef<Promise<FFmpeg> | null>(null)
  const currentSourceRef = useRef<CurrentSource | null>(null)
  const ffmpegSourceRef = useRef<FfmpegSource | null>(null)
  const browserSourceRef = useRef<BrowserSourceEntry | null>(null)
  const jobAbortRef = useRef<AbortController | null>(null)
  /** Aborts the running export only; the source stays loaded. */
  const exportAbortRef = useRef<AbortController | null>(null)
  /** Set once the running export starts using FFmpeg, which only stops by terminating it. */
  const exportUsesFfmpegRef = useRef(false)
  const progressSamplesRef = useRef<ProgressSample[]>([])
  const progressStartedAtRef = useRef(0)
  const jobIdRef = useRef(0)
  const exportIdRef = useRef(0)
  const previewRef = useRef<HTMLVideoElement>(null)
  const exportBarRef = useRef<HTMLDivElement>(null)
  const webCodecsAvailable = useSyncExternalStore(
    subscribeToNothing,
    hasWebCodecsVideoSupport,
    getServerWebCodecsSnapshot
  )

  const [uploadKey, setUploadKey] = useState(0)
  const [isRecording, setIsRecording] = useState(false)
  const [sourceFile, setSourceFile] = useState<File | null>(null)
  const [metadata, setMetadata] = useState<StudioMediaMetadata | null>(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const [previewKind, setPreviewKind] = useState<PreviewKind>('video')
  const [phase, setPhase] = useState<StudioPhase>('idle')
  const [errorMessage, setErrorMessage] = useState('')
  const [progress, setProgress] = useState(0)
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null)
  const [isExportRunning, setIsExportRunning] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)

  const [trimRange, setTrimRange] = useState<[number, number]>([0, 0])
  const [crop, setCrop] = useState<CropRect>(FULL_CROP)
  const [speed, setSpeed] = useState(1)
  // `null` until the user moves the slider; then the format's default (GIF starts no larger
  // than 1024 px a side) follows the format and crop.
  const [scaleOverride, setScaleOverride] = useState<number | null>(null)
  const [format, setFormat] = useState<StudioOutputFormat>('mp4')
  const scale = useMemo(() => {
    if (scaleOverride !== null) return scaleOverride
    return metadata ? getDefaultStudioScale(metadata, crop, format) : 100
  }, [crop, format, metadata, scaleOverride])

  const [videoBitrateKbps, setVideoBitrateKbps] = useState(2500)
  const [mp4RateControl, setMp4RateControl] = useState<'bitrate' | 'quality'>('quality')
  const [mp4Crf, setMp4Crf] = useState(24)
  const [mp4FrameRate, setMp4FrameRate] = useState<'source' | 24 | 30 | 60>('source')
  const [includeAudio, setIncludeAudio] = useState(true)
  const [audioBitrateKbps, setAudioBitrateKbps] = useState(128)

  const [gifFps, setGifFps] = useState(15)
  const [gifColors, setGifColors] = useState(256)
  const [gifDither, setGifDither] = useState<'none' | 'bayer' | 'floyd_steinberg' | 'sierra2_4a'>('bayer')
  const [gifLoopForever, setGifLoopForever] = useState(true)
  const [gifDropEverySecondFrame, setGifDropEverySecondFrame] = useState(false)
  const [gifRemoveDuplicateFrames, setGifRemoveDuplicateFrames] = useState(false)
  const [gifOptimizeChangedRegions, setGifOptimizeChangedRegions] = useState(false)
  const [gifGifsicleLossy, setGifGifsicleLossy] = useState(0)

  const [webpFps, setWebpFps] = useState(20)
  const [webpQuality, setWebpQuality] = useState(75)
  const [webpCompressionLevel, setWebpCompressionLevel] = useState(4)
  const [webpLossless, setWebpLossless] = useState(false)
  const [webpLoopForever, setWebpLoopForever] = useState(true)
  const [autoDownload, setAutoDownload] = useState(true)
  const [activeEngine, setActiveEngine] = useState<'browser' | 'ffmpeg' | null>(null)

  const [exportBarHeight, setExportBarHeight] = useState(96)
  const [headerHeight, setHeaderHeight] = useState(0)
  const [result, setResult] = useState<ResultState | null>(null)
  const [resultUrl, setResultUrl] = useState('')

  const settings = useMemo<StudioSettings>(
    () => ({
      format,
      trimRange,
      crop,
      speed,
      scale,
      mp4: {
        rateControl: mp4RateControl,
        videoBitrateKbps,
        crf: mp4Crf,
        frameRate: mp4FrameRate,
        includeAudio,
        audioBitrateKbps,
      },
      gif: {
        fps: gifFps,
        colors: gifColors,
        dither: gifDither,
        loopForever: gifLoopForever,
        dropEverySecondFrame: gifDropEverySecondFrame,
        removeDuplicateFrames: gifRemoveDuplicateFrames,
        optimizeChangedRegions: gifOptimizeChangedRegions,
        gifsicleLossy: gifGifsicleLossy,
      },
      webp: {
        fps: webpFps,
        quality: webpQuality,
        compressionLevel: webpCompressionLevel,
        lossless: webpLossless,
        loopForever: webpLoopForever,
      },
    }),
    [
      audioBitrateKbps,
      crop,
      format,
      gifColors,
      gifDither,
      gifFps,
      gifLoopForever,
      gifDropEverySecondFrame,
      gifRemoveDuplicateFrames,
      gifOptimizeChangedRegions,
      gifGifsicleLossy,
      includeAudio,
      mp4FrameRate,
      mp4RateControl,
      mp4Crf,
      scale,
      speed,
      trimRange,
      videoBitrateKbps,
      webpCompressionLevel,
      webpFps,
      webpLoopForever,
      webpLossless,
      webpQuality,
    ]
  )
  const currentPhase =
    phase === 'complete' && result?.settings !== settings ? 'ready' : phase
  const isBusy =
    currentPhase === 'loadingEngine' ||
    currentPhase === 'analyzing' ||
    currentPhase === 'preparingPreview' ||
    currentPhase === 'convertingSource' ||
    currentPhase === 'exporting' ||
    currentPhase === 'optimizing'
  const isExporting =
    currentPhase === 'exporting' ||
    currentPhase === 'convertingSource' ||
    currentPhase === 'optimizing'

  const cropLabels = useMemo<CropOverlayLabels>(
    () => ({
      group: t('common.tools.mp4GifStudio.page.crop.selection'),
      move: t('common.tools.mp4GifStudio.page.crop.move'),
      topLeft: t('common.tools.mp4GifStudio.page.crop.handles.topLeft'),
      top: t('common.tools.mp4GifStudio.page.crop.handles.top'),
      topRight: t('common.tools.mp4GifStudio.page.crop.handles.topRight'),
      right: t('common.tools.mp4GifStudio.page.crop.handles.right'),
      bottomRight: t('common.tools.mp4GifStudio.page.crop.handles.bottomRight'),
      bottom: t('common.tools.mp4GifStudio.page.crop.handles.bottom'),
      bottomLeft: t('common.tools.mp4GifStudio.page.crop.handles.bottomLeft'),
      left: t('common.tools.mp4GifStudio.page.crop.handles.left'),
    }),
    [t]
  )

  const outputGeometry = useMemo(() => {
    if (!metadata) return null
    try {
      return getStudioOutputGeometry(metadata, settings)
    } catch {
      return null
    }
  }, [metadata, settings])

  const estimatedMp4Size = useMemo(() => {
    if (!metadata || format !== 'mp4' || mp4RateControl !== 'bitrate') return 0
    return estimateMp4Bytes(metadata, settings)
  }, [format, metadata, mp4RateControl, settings])

  const estimatedMemoryBytes = useMemo(() => {
    if (!metadata || !sourceFile) return 0
    return estimateStudioPeakMemoryBytes(sourceFile.size, metadata, settings)
  }, [metadata, settings, sourceFile])

  const exceedsMemoryLimit = estimatedMemoryBytes > MAX_ESTIMATED_MEMORY_BYTES
  // The memory estimate models FFmpeg.wasm; the WebCodecs path streams from the file instead.
  const canTryBrowserExport = format === 'mp4' && webCodecsAvailable

  const phaseText =
    currentPhase === 'idle'
      ? ''
      : currentPhase === 'exporting' && activeEngine === 'browser'
        ? t('common.tools.mp4GifStudio.page.status.exportingBrowser')
        : currentPhase === 'exporting' && activeEngine === 'ffmpeg'
          ? t('common.tools.mp4GifStudio.page.status.exportingFfmpeg')
          : t(PHASE_KEYS[currentPhase])

  const ensureFfmpeg = useCallback(async () => {
    if (ffmpegRef.current?.loaded) return ffmpegRef.current
    if (loadPromiseRef.current) return loadPromiseRef.current

    setPhase('loadingEngine')
    const loadPromise = (async () => {
      const ffmpeg = new FFmpeg()
      try {
        await ffmpeg.load({
          coreURL: await toBlobURL(
            `${FFMPEG_CORE_BASE_URL}/ffmpeg-core.js`,
            'text/javascript'
          ),
          wasmURL: await toBlobURL(
            `${FFMPEG_CORE_BASE_URL}/ffmpeg-core.wasm`,
            'application/wasm'
          ),
        })
        ffmpegRef.current = ffmpeg
        return ffmpeg
      } catch (error) {
        ffmpeg.terminate()
        throw error
      }
    })()

    loadPromiseRef.current = loadPromise
    try {
      return await loadPromise
    } finally {
      if (loadPromiseRef.current === loadPromise) {
        loadPromiseRef.current = null
      }
    }
  }, [])

  // The site header is sticky too; the status panel sticks just below it.
  useEffect(() => {
    const header = document.querySelector('header')
    if (!header) return
    const observer = new ResizeObserver(() => setHeaderHeight(header.offsetHeight))
    observer.observe(header)
    return () => observer.disconnect()
  }, [])

  // Keep the page padded by the fixed export bar's height, which grows with status and errors.
  const hasSource = Boolean(sourceFile)
  useEffect(() => {
    const bar = exportBarRef.current
    if (!hasSource || !bar) return
    const observer = new ResizeObserver(() => setExportBarHeight(bar.offsetHeight))
    observer.observe(bar)
    return () => observer.disconnect()
  }, [hasSource])

  useEffect(() => {
    return () => {
      jobIdRef.current += 1
      jobAbortRef.current?.abort()
      jobAbortRef.current = null
      ffmpegRef.current?.terminate()
      ffmpegRef.current = null
      loadPromiseRef.current = null
      ffmpegSourceRef.current = null
    }
  }, [])

  const releaseFfmpegSource = useCallback(() => {
    const cached = ffmpegSourceRef.current
    ffmpegSourceRef.current = null
    if (cached && ffmpegRef.current?.loaded) {
      void safeDelete(ffmpegRef.current, cached.inputName)
    }
  }, [])

  /**
   * Loads FFmpeg and writes/probes the current source on first use. Analysis normally runs in
   * the browser, so this only happens when FFmpeg is actually needed.
   */
  const prepareFfmpegSource = useCallback(
    async (
      current: CurrentSource,
      phaseAfterLoad: StudioPhase,
      signal: AbortSignal | undefined = jobAbortRef.current?.signal
    ) => {
      const ffmpeg = await ensureFfmpeg()
      if (signal?.aborted) throw new BrowserStudioAbortError()
      setPhase(phaseAfterLoad)

      const cached = ffmpegSourceRef.current
      if (cached?.sourceId === current.sourceId) {
        return { ffmpeg, ...cached }
      }
      if (cached) {
        ffmpegSourceRef.current = null
        await safeDelete(ffmpeg, cached.inputName)
      }
      if (current.sourceId !== jobIdRef.current) {
        throw new Error('The studio source changed while FFmpeg was loading')
      }

      const { sourceId, file, source } = current
      // The core has no H.264/HEVC/AAC decoders: let the browser decode those into VP8/VP9 first.
      const cachedBrowser = browserSourceRef.current
      const browserSource =
        cachedBrowser?.sourceId === sourceId ? cachedBrowser.source : null
      const needsIntermediate =
        browserSource?.kind === 'container' && !canFfmpegDecodeSource(browserSource)
      const inputName =
        source.extension === 'webp'
          ? `studio-source-${sourceId}.webm`
          : needsIntermediate
            ? `studio-source-${sourceId}.mkv`
            : `studio-source-${sourceId}.${source.extension}`
      const probeName = `studio-probe-${sourceId}.json`

      try {
        if (source.extension === 'webp') {
          await writeDecodedWebpAsWebm(ffmpeg, await decodeWebpSource(file), inputName)
        } else if (needsIntermediate && browserSource?.kind === 'container') {
          setProgress(0)
          setPhase('convertingSource')
          const intermediate = await createFfmpegIntermediate(browserSource, {
            signal,
            onProgress: (value) => setProgress(clamp(Math.floor(value * 100), 0, 99)),
          })
          if (sourceId !== jobIdRef.current) {
            throw new Error('The studio source changed while the browser was converting it')
          }
          await ffmpeg.writeFile(inputName, new Uint8Array(await intermediate.arrayBuffer()))
          setProgress(0)
          setPhase(phaseAfterLoad)
        } else {
          await ffmpeg.writeFile(inputName, await fetchFile(file))
        }
        const metadata = await probeWithFfmpeg(
          ffmpeg,
          inputName,
          probeName,
          browserSource?.metadata.duration
        )
        if (sourceId !== jobIdRef.current) {
          throw new Error('The studio source changed while FFmpeg was analyzing it')
        }

        const prepared: FfmpegSource = { sourceId, inputName, metadata }
        ffmpegSourceRef.current = prepared
        return { ffmpeg, ...prepared }
      } catch (error) {
        await safeDelete(ffmpeg, inputName)
        throw error
      } finally {
        await safeDelete(ffmpeg, probeName)
      }
    },
    [ensureFfmpeg]
  )

  /** Reads the current source with browser APIs (cached per source). */
  const getBrowserSource = useCallback(
    async (current: CurrentSource, signal?: AbortSignal) => {
      const cached = browserSourceRef.current
      if (cached?.sourceId === current.sourceId) return cached.source

      let browserSource: BrowserStudioSource | null = null
      try {
        browserSource = await probeBrowserStudioSource(
          current.file,
          isImageStudioSource(current.source) ? 'image' : 'container',
          signal
        )
      } catch (error) {
        if (error instanceof BrowserStudioAbortError) throw error
        console.warn('Browser media analysis failed; using FFmpeg instead.', error)
      }

      if (current.sourceId === jobIdRef.current) {
        browserSourceRef.current = { sourceId: current.sourceId, source: browserSource }
      }
      return browserSource
    },
    []
  )

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  useEffect(() => {
    return () => {
      if (resultUrl) URL.revokeObjectURL(resultUrl)
    }
  }, [resultUrl])
  useEffect(() => {
    if (result?.settings !== settings && resultUrl) {
      URL.revokeObjectURL(resultUrl)
    }
  }, [result, resultUrl, settings])



  useEffect(() => {
    if (previewRef.current) {
      previewRef.current.playbackRate = speed
    }
  }, [previewUrl, speed])

  const resetOptionState = useCallback(() => {
    setTrimRange([0, 0])
    setCrop(FULL_CROP)
    setSpeed(1)
    setScaleOverride(null)
    setFormat('mp4')
    setVideoBitrateKbps(2500)
    setMp4RateControl('quality')
    setMp4Crf(24)
    setMp4FrameRate('source')
    setIncludeAudio(true)
    setAudioBitrateKbps(128)
    setGifFps(15)
    setGifColors(256)
    setGifDither('bayer')
    setGifLoopForever(true)
    setGifDropEverySecondFrame(false)
    setGifRemoveDuplicateFrames(false)
    setGifOptimizeChangedRegions(false)
    setGifGifsicleLossy(0)
    setWebpFps(20)
    setWebpQuality(75)
    setWebpCompressionLevel(4)
    setWebpLossless(false)
    setWebpLoopForever(true)
    setAutoDownload(true)
  }, [])

  const clearCurrentSource = useCallback(() => {
    jobIdRef.current += 1
    jobAbortRef.current?.abort()
    jobAbortRef.current = null
    currentSourceRef.current = null
    browserSourceRef.current = null
    releaseFfmpegSource()
    previewRef.current?.pause()
    setIsPlaying(false)
    setCurrentTime(0)
    setSourceFile(null)
    setMetadata(null)
    setPreviewUrl('')
    setResult(null)
    setResultUrl('')
    setProgress(0)
    setErrorMessage('')
    setPhase('idle')
    setUploadKey((value) => value + 1)
    resetOptionState()
  }, [releaseFfmpegSource, resetOptionState])

  const handleSourceFile = useCallback(
    async (selected: File | null) => {
      if (!selected) return

      const source = getStudioSource(selected)
      if (!source) {
        setErrorMessage(t('common.tools.mp4GifStudio.page.errors.invalidFile'))
        return
      }
      if (selected.size > MAX_SOURCE_BYTES) {
        setErrorMessage(
          t('common.tools.mp4GifStudio.page.errors.fileTooLarge').replace(
            '{size}',
            formatStudioBytes(MAX_SOURCE_BYTES)
          )
        )
        return
      }

      jobAbortRef.current?.abort()
      const abortController = new AbortController()
      jobAbortRef.current = abortController
      const { signal } = abortController

      const jobId = ++jobIdRef.current
      const current: CurrentSource = { sourceId: jobId, file: selected, source }
      const isCurrent = () => jobId === jobIdRef.current
      currentSourceRef.current = current
      browserSourceRef.current = null
      releaseFfmpegSource()
      setSourceFile(selected)
      setMetadata(null)
      setResult(null)
      setResultUrl('')
      setErrorMessage('')
      setProgress(0)
      setCurrentTime(0)
      setIsPlaying(false)
      resetOptionState()
      setPhase('analyzing')

      const immediatePreviewUrl = URL.createObjectURL(selected)
      setPreviewUrl(immediatePreviewUrl)
      const isImageSource = isImageStudioSource(source)
      setPreviewKind(isImageSource ? 'image' : 'video')
      const nativePreviewPromise = isImageSource
        ? Promise.resolve(false)
        : canUseNativeVideoPreview(immediatePreviewUrl)

      try {
        // Browser APIs first: no FFmpeg download is needed when the browser can read the file.
        const browserSource = await getBrowserSource(current, signal)
        if (!isCurrent()) return

        const nextMetadata = browserSource
          ? browserSource.metadata
          : (await prepareFfmpegSource(current, 'analyzing')).metadata
        if (!isCurrent()) return

        setMetadata(nextMetadata)
        setTrimRange([0, nextMetadata.duration])

        const needsProxy = isImageSource || !(await nativePreviewPromise)
        if (!isCurrent()) return

        if (needsProxy) {
          setPhase('preparingPreview')
          let proxyBlob: Blob | null = null

          if (browserSource && webCodecsAvailable) {
            try {
              proxyBlob = await createBrowserPreviewProxy(browserSource, signal)
            } catch (error) {
              if (error instanceof BrowserStudioAbortError) return
              console.warn('Browser preview failed; using FFmpeg instead.', error)
            }
          }
          if (!isCurrent()) return

          if (!proxyBlob) {
            try {
              const prepared = await prepareFfmpegSource(current, 'preparingPreview')
              proxyBlob = await createFfmpegPreview(
                prepared.ffmpeg,
                prepared.metadata,
                prepared.inputName,
                `studio-preview-${jobId}.webm`
              )
            } catch (error) {
              // GIF and WebP still preview natively as images.
              if (!isImageSource) throw error
              console.warn('Preview generation failed; showing the original image.', error)
            }
          }

          if (proxyBlob && isCurrent()) {
            setPreviewUrl(URL.createObjectURL(proxyBlob))
            setPreviewKind('video')
          }
        }

        if (isCurrent()) {
          setPhase('ready')
        }
      } catch (error) {
        if (error instanceof BrowserStudioAbortError) return
        console.error(error)
        if (isCurrent()) {
          currentSourceRef.current = null
          browserSourceRef.current = null
          setSourceFile(null)
          setMetadata(null)
          setPreviewUrl('')
          setPhase('idle')
          setUploadKey((value) => value + 1)
          setErrorMessage(
            t('common.tools.mp4GifStudio.page.errors.analysisFailed')
          )
        }
      }
    },
    [
      getBrowserSource,
      prepareFfmpegSource,
      releaseFfmpegSource,
      resetOptionState,
      t,
      webCodecsAvailable,
    ]
  )

  const handleTrimChange = useCallback(
    (nextRange: [number, number], movedEndpoint: TimeRangeEndpoint) => {
      setTrimRange(nextRange)
      const preview = previewRef.current
      if (!preview) return

      const seekTime = movedEndpoint === 'start' ? nextRange[0] : nextRange[1]
      preview.pause()
      preview.currentTime = seekTime
      setCurrentTime(seekTime)
      setIsPlaying(false)
    },
    []
  )

  const togglePlayback = useCallback(async () => {
    const preview = previewRef.current
    if (!preview) return

    if (!preview.paused) {
      preview.pause()
      setIsPlaying(false)
      return
    }

    if (
      preview.currentTime < trimRange[0] ||
      preview.currentTime >= trimRange[1]
    ) {
      preview.currentTime = trimRange[0]
      setCurrentTime(trimRange[0])
    }

    try {
      await preview.play()
      setIsPlaying(true)
    } catch {
      setIsPlaying(false)
    }
  }, [trimRange])

  const handleSeek = useCallback((time: number) => {
    const preview = previewRef.current
    if (!preview) return
    preview.currentTime = time
    setCurrentTime(time)
  }, [])

  const handlePreviewTimeUpdate = useCallback(() => {
    const preview = previewRef.current
    if (!preview) return

    // Only loop while playing, so seeking to the trim end does not snap back to the start.
    if (!preview.paused && preview.currentTime >= trimRange[1]) {
      preview.pause()
      preview.currentTime = trimRange[0]
      setCurrentTime(trimRange[0])
      setIsPlaying(false)
      return
    }
    setCurrentTime(preview.currentTime)
  }, [trimRange])

  const updateCropField = useCallback(
    (field: keyof CropRect, rawValue: number) => {
      if (!Number.isFinite(rawValue)) return
      setCrop((current) => {
        if (field === 'x') {
          return { ...current, x: clamp(rawValue, 0, 100 - current.width) }
        }
        if (field === 'y') {
          return { ...current, y: clamp(rawValue, 0, 100 - current.height) }
        }
        if (field === 'width') {
          return { ...current, width: clamp(rawValue, 5, 100 - current.x) }
        }
        return { ...current, height: clamp(rawValue, 5, 100 - current.y) }
      })
    },
    []
  )

  const handleFormatChange = useCallback((value: string) => {
    if (value === 'mp4' || value === 'gif' || value === 'webp' || value === 'ogg') {
      setFormat(value)
    }
  }, [])

  const handleExport = useCallback(async () => {
    const current = currentSourceRef.current
    if (!current || !sourceFile || !metadata || isBusy) return

    const snapshot = settings
    const outputName = `studio-output-${++exportIdRef.current}.${format}`
    const muxInputName = `studio-mux-${exportIdRef.current}.mkv`
    // Cancelling stops this export only; replacing the source still aborts it through jobAbortRef.
    const abortController = new AbortController()
    const sourceSignal = jobAbortRef.current?.signal
    const abortExport = () => abortController.abort()
    sourceSignal?.addEventListener('abort', abortExport, { once: true })
    exportAbortRef.current = abortController
    exportUsesFfmpegRef.current = false
    const { signal } = abortController
    setIsExportRunning(true)
    let ffmpeg: FFmpeg | null = null
    let progressLogHandler: LogEventCallback | null = null
    let tempFiles: string[] = []

    setResult(null)
    setResultUrl('')
    setErrorMessage('')
    setProgress(0)
    setActiveEngine(null)
    setPhase('exporting')

    try {
      let outputBlob: Blob | null = null
      let engine: ExportEngine = 'ffmpeg'
      let geometry: StudioOutputGeometry | null = null
      let effectiveDuration = 0
      let extension: string = format

      if (format === 'mp4' && hasWebCodecsVideoSupport()) {
        try {
          const browserSource = await getBrowserSource(current, signal)
          if (browserSource) {
            setActiveEngine('browser')
            const exported = await exportMp4WithBrowser(browserSource, snapshot, {
              signal,
              onProgress: (value) => setProgress(clamp(Math.floor(value * 100), 0, 99)),
            })
            let exportedBlob = exported.blob
            if (exported.audioPending) {
              // The browser encoded the H.264 video but not the audio; FFmpeg adds it as Opus.
              exportUsesFfmpegRef.current = true
              const activeFfmpeg = await ensureFfmpeg()
              if (signal.aborted) throw new BrowserStudioAbortError()
              ffmpeg = activeFfmpeg
              setPhase('exporting')
              tempFiles = [muxInputName]
              const muxDuration = exported.plan.effectiveDuration
              progressLogHandler = ({ message }) => {
                const match = message.trim().match(/^out_time_us=(\d+)$/)
                if (!match) return
                const fraction = clamp(Number(match[1]) / 1_000_000 / muxDuration, 0, 1)
                setProgress((value) => Math.max(value, clamp(Math.floor(90 + fraction * 9), 0, 99)))
              }
              activeFfmpeg.on('log', progressLogHandler)
              await activeFfmpeg.writeFile(
                muxInputName,
                new Uint8Array(await exportedBlob.arrayBuffer())
              )
              await safeDelete(activeFfmpeg, outputName)
              const exitCode = await activeFfmpeg.exec([
                '-progress',
                'pipe:1',
                '-stats_period',
                '0.5',
                ...buildStudioAudioMuxArgs(exported.plan, muxInputName, outputName),
              ])
              if (exitCode !== 0) {
                throw new Error(`FFmpeg audio mux exited with code ${exitCode}`)
              }
              const muxed = await activeFfmpeg.readFile(outputName)
              if (typeof muxed === 'string' || muxed.byteLength === 0) {
                throw new Error('FFmpeg returned an empty output')
              }
              exportedBlob = new Blob([muxed], { type: 'video/mp4' })
            }
            outputBlob = exportedBlob
            engine = exported.hardwareAccelerated ? 'browserHardware' : 'browser'
            geometry = exported.plan.geometry
            effectiveDuration = exported.plan.effectiveDuration
          }
        } catch (error) {
          if (error instanceof BrowserStudioAbortError || signal.aborted) {
            throw new BrowserStudioAbortError()
          }
          if (ffmpeg && progressLogHandler) ffmpeg.off('log', progressLogHandler)
          progressLogHandler = null
          console.warn('Browser export failed; falling back to FFmpeg.', error)
          setProgress(0)
        }
      }

      if (!outputBlob) {
        if (exceedsMemoryLimit) {
          setActiveEngine(null)
          setPhase('ready')
          setErrorMessage(
            t('common.tools.mp4GifStudio.page.errors.memoryRisk')
              .replace('{estimate}', formatStudioBytes(estimatedMemoryBytes))
              .replace('{limit}', formatStudioBytes(MAX_ESTIMATED_MEMORY_BYTES))
          )
          return
        }

        setActiveEngine('ffmpeg')
        exportUsesFfmpegRef.current = true
        const prepared = await prepareFfmpegSource(current, 'exporting', signal)
        if (signal.aborted) throw new BrowserStudioAbortError()
        const activeFfmpeg = prepared.ffmpeg
        ffmpeg = activeFfmpeg
        const plan = buildStudioExportPlan(
          prepared.metadata,
          snapshot,
          prepared.inputName,
          outputName
        )

        // Each pass reads the whole clip, so they share the progress bar equally.
        let passIndex = 0
        progressLogHandler = ({ message }) => {
          const match = message.trim().match(/^out_time_us=(\d+)$/)
          if (!match) return

          const processedSeconds = Number(match[1]) / 1_000_000
          const passFraction = clamp(processedSeconds / plan.effectiveDuration, 0, 1)
          const nextPercent = clamp(
            Math.floor(((passIndex + passFraction) / plan.passes.length) * 100),
            0,
            99
          )
          setProgress((value) => Math.max(value, nextPercent))
        }
        activeFfmpeg.on('log', progressLogHandler)
        tempFiles = plan.tempFiles

        await safeDelete(activeFfmpeg, outputName)
        for (; passIndex < plan.passes.length; passIndex += 1) {
          const exitCode = await activeFfmpeg.exec([
            '-progress',
            'pipe:1',
            '-stats_period',
            '0.5',
            ...plan.passes[passIndex],
          ])
          if (exitCode !== 0) {
            throw new Error(`FFmpeg pass ${passIndex + 1} exited with code ${exitCode}`)
          }
        }

        const outputData = await activeFfmpeg.readFile(outputName)
        if (typeof outputData === 'string' || outputData.byteLength === 0) {
          throw new Error('FFmpeg returned an empty output')
        }

        outputBlob = new Blob([outputData], { type: plan.mimeType })
        extension = plan.extension
        geometry = plan.geometry
        effectiveDuration = plan.effectiveDuration

        if (format === 'gif' && snapshot.gif.gifsicleLossy > 0) {
          setPhase('optimizing')
          try {
            const optimized = await optimizeGifWithGifsicle(
              outputBlob,
              snapshot.gif.gifsicleLossy
            )
            if (optimized.size > 0 && optimized.size < outputBlob.size) {
              outputBlob = new Blob([optimized], { type: getOutputMimeType(format) })
            }
          } catch (optimizeError) {
            // Keep the un-optimized FFmpeg output when gifsicle fails to load or run.
            console.error(optimizeError)
          }
          if (signal.aborted) throw new BrowserStudioAbortError()
        }
      }

      if (signal.aborted) throw new BrowserStudioAbortError()
      if (!geometry) {
        throw new Error('Export finished without output geometry')
      }

      const fileName = `${getBaseName(sourceFile.name)}-edited.${extension}`
      const outputUrl = URL.createObjectURL(outputBlob)
      setResultUrl(outputUrl)
      setResult({
        format,
        geometry,
        effectiveDuration,
        engine,
        fileName,
        vp9Fallback: format === 'mp4' && engine === 'ffmpeg',
        size: outputBlob.size,
        settings: snapshot,
      })
      setProgress(100)
      setPhase('complete')
      if (autoDownload) downloadStudioResult(outputUrl, fileName)
    } catch (error) {
      // A new source or the stop button took over the status; a terminated FFmpeg rejects
      // with its own error, so the signal decides.
      if (signal.aborted || error instanceof BrowserStudioAbortError) return
      console.error(error)
      setProgress(0)
      setPhase('ready')
      setErrorMessage(
        error instanceof BrowserStudioUnsupportedError
          ? t('common.tools.mp4GifStudio.page.errors.codecUnsupported')
          : t('common.tools.mp4GifStudio.page.errors.exportFailed')
      )
    } finally {
      sourceSignal?.removeEventListener('abort', abortExport)
      // After a cancel, a newer export may already own these.
      if (exportAbortRef.current === abortController) {
        exportAbortRef.current = null
        setIsExportRunning(false)
        setActiveEngine(null)
      }
      if (ffmpeg && progressLogHandler) {
        ffmpeg.off('log', progressLogHandler)
      }
      if (ffmpeg) {
        await safeDelete(ffmpeg, outputName)
        for (const file of tempFiles) await safeDelete(ffmpeg, file)
      }
    }
  }, [
    autoDownload,
    ensureFfmpeg,
    estimatedMemoryBytes,
    exceedsMemoryLimit,
    format,
    getBrowserSource,
    isBusy,
    metadata,
    prepareFfmpegSource,
    settings,
    sourceFile,
    t,
  ])

  const handleCancelExport = useCallback(() => {
    const controller = exportAbortRef.current
    if (!controller) return
    exportAbortRef.current = null
    controller.abort()
    // FFmpeg.wasm cannot interrupt a running command, so stop its worker; the next export reloads it.
    if (exportUsesFfmpegRef.current && ffmpegRef.current) {
      ffmpegRef.current.terminate()
      ffmpegRef.current = null
      ffmpegSourceRef.current = null
    }
    setIsExportRunning(false)
    setActiveEngine(null)
    setProgress(0)
    setPhase('ready')
  }, [])

  // Each progress phase (browser conversion, export) runs 0-100 on its own, so sampling restarts.
  const progressPhase = isExporting ? currentPhase : null
  useEffect(() => {
    progressSamplesRef.current = []
    progressStartedAtRef.current = performance.now()
  }, [progressPhase])

  useEffect(() => {
    if (!progressPhase) return
    progressSamplesRef.current = addProgressSample(progressSamplesRef.current, {
      time: performance.now(),
      percent: progress,
    })
  }, [progress, progressPhase])

  // Refreshed every second so the estimate keeps counting down between progress reports.
  useEffect(() => {
    if (!progressPhase) return
    const timer = window.setInterval(() => {
      const now = performance.now()
      setRemainingSeconds(
        now - progressStartedAtRef.current < ETA_MIN_ELAPSED_MS
          ? null
          : estimateRemainingSeconds(progressSamplesRef.current, now)
      )
    }, 1000)
    return () => {
      window.clearInterval(timer)
      setRemainingSeconds(null)
    }
  }, [progressPhase])

  const stageStyle = useMemo<CSSProperties | undefined>(() => {
    if (!metadata) return undefined
    const aspectRatio = metadata.width / metadata.height
    return {
      aspectRatio: `${metadata.width} / ${metadata.height}`,
      width: `min(100%, calc(42vh * ${aspectRatio}))`,
    }
  }, [metadata])

  // Shown in the export bar once a source is loaded, and above the editor before that.
  const errorAlert = errorMessage ? (
    <Alert variant="destructive" className="py-3">
      <AlertDescription>{errorMessage}</AlertDescription>
    </Alert>
  ) : null

  // While work runs, the status and progress bar stick below the site header.
  const statusPanel = phaseText ? (
    <div
      role="status"
      aria-live="polite"
      data-testid="studio-status"
      className={`rounded-lg border px-4 py-2 ${
        isBusy ? 'sticky z-30 bg-background shadow-sm' : 'bg-muted/30'
      }`}
      style={isBusy ? { top: headerHeight + 8 } : undefined}
    >
      {/* On narrow screens the time left, percentage, and stop button wrap below the text. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-medium">
        {isBusy && (
          <LoaderCircle className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
        )}
        <span>{phaseText}</span>
        {isExporting && (
          <div className="ml-auto flex shrink-0 items-center gap-3">
            {remainingSeconds !== null && (
              <span
                data-testid="studio-eta"
                className="text-muted-foreground tabular-nums"
              >
                {t('common.tools.mp4GifStudio.page.status.remaining').replace(
                  '{time}',
                  formatRemainingTime(remainingSeconds)
                )}
              </span>
            )}
            <span className="font-mono tabular-nums">{progress}%</span>
          </div>
        )}
        {isExportRunning && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`h-7 shrink-0 gap-1 px-2 ${isExporting ? '' : 'ml-auto'}`}
            data-testid="studio-cancel-export"
            onClick={handleCancelExport}
          >
            <Square className="h-3 w-3 fill-current" aria-hidden="true" />
            {t('common.tools.mp4GifStudio.page.status.stop')}
          </Button>
        )}
      </div>
      {isExporting && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
          className="mt-2 h-2 overflow-hidden rounded-full bg-secondary"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width]"
            style={{ width: `${progress}%` }}
          />
        </div>
      )}
    </div>
  ) : null

  return (
    <UtilsLayout
      title={t('common.tools.mp4GifStudio.title')}
      description={t('common.tools.mp4GifStudio.description')}
    >
      <div
        className="mx-auto max-w-5xl space-y-5"
        style={sourceFile ? { paddingBottom: exportBarHeight + 16 } : undefined}
      >
        {/* Before a source loads there is no export bar, so errors show here. */}
        {!sourceFile && errorAlert}
        {statusPanel}

        <div className="min-w-0 space-y-5" aria-busy={isExporting}>
          <Card role="region" aria-labelledby="studio-preview-heading">
            <CardHeader className="pb-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <CardTitle id="studio-preview-heading" className="flex items-center gap-2 text-lg">
                    <Crop className="h-5 w-5" aria-hidden="true" />
                    {t('common.tools.mp4GifStudio.page.editor.preview')}
                  </CardTitle>
                  {sourceFile && (
                    <div className="mt-2 flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
                      <FileVideo2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="truncate">{sourceFile.name}</span>
                      <span aria-hidden="true">·</span>
                      <span className="shrink-0">{formatStudioBytes(sourceFile.size)}</span>
                    </div>
                  )}
                </div>
                {sourceFile && (
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <label
                      htmlFor={UPLOAD_ID}
                      tabIndex={isBusy ? -1 : 0}
                      role="button"
                      aria-disabled={isBusy}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return
                        event.preventDefault()
                        if (!isBusy) event.currentTarget.control?.click()
                      }}
                      className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${isBusy ? 'pointer-events-none opacity-50' : ''}`}
                    >
                      {t('common.tools.mp4GifStudio.page.replace')}
                    </label>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isBusy}
                      onClick={clearCurrentSource}
                    >
                      <RotateCcw className="mr-2 h-4 w-4" aria-hidden="true" />
                      {t('common.tools.mp4GifStudio.page.startOver')}
                    </Button>
                  </div>
                )}
              </div>
              <CardDescription>
                {metadata
                  ? t('common.tools.mp4GifStudio.page.crop.hint')
                  : t('common.tools.mp4GifStudio.page.supportedFormats')}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {sourceFile && (
                <FileUploadButton
                  key={uploadKey}
                  id={UPLOAD_ID}
                  accept={STUDIO_UPLOAD_ACCEPT}
                  onFileSelect={(file) => void handleSourceFile(file)}
                  label={t('common.tools.mp4GifStudio.page.upload')}
                  disabled={isBusy}
                  className="hidden"
                />
              )}
              <div className="overflow-hidden rounded-xl bg-zinc-950 p-6">
                {sourceFile && !metadata ? (
                  <div className="flex aspect-video items-center justify-center text-zinc-300">
                    <LoaderCircle className="mr-3 h-5 w-5 animate-spin" aria-hidden="true" />
                    <span>{phaseText || t('common.tools.mp4GifStudio.page.status.analyzing')}</span>
                  </div>
                ) : metadata && previewUrl ? (
                  <div className="mx-auto max-w-full" style={stageStyle}>
                  <CropOverlay
                    value={crop}
                    onChange={setCrop}
                    labels={cropLabels}
                    disabled={isExporting}
                  >
                    {previewKind === 'video' ? (
                      <video
                        ref={previewRef}
                        src={previewUrl}
                        aria-label={t('common.tools.mp4GifStudio.page.editor.preview')}
                        className="h-full w-full object-contain"
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={(event) => {
                          event.currentTarget.currentTime = trimRange[0]
                          event.currentTarget.playbackRate = speed
                        }}
                        onTimeUpdate={handlePreviewTimeUpdate}
                        onPlay={() => setIsPlaying(true)}
                        onPause={() => setIsPlaying(false)}
                        onEnded={() => setIsPlaying(false)}
                      />
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={previewUrl}
                        alt={t('common.tools.mp4GifStudio.page.editor.preview')}
                        className="h-full w-full object-contain"
                      />
                    )}
                  </CropOverlay>
                  </div>
                ) : (
                  <div className="mx-auto max-w-2xl py-4 text-zinc-100">
                    <FileUploadButton
                      key={uploadKey}
                      id={UPLOAD_ID}
                      accept={STUDIO_UPLOAD_ACCEPT}
                      onFileSelect={(file) => void handleSourceFile(file)}
                      label={t('common.tools.mp4GifStudio.page.upload')}
                      disabled={isBusy || isRecording}
                      className="mt-0 [&>label]:border-zinc-600 [&>label]:hover:bg-zinc-900"
                    />
                    <div className="mt-4 flex flex-col items-center gap-2">
                      <span className="text-xs uppercase tracking-wide text-zinc-500">
                        {t('common.tools.mp4GifStudio.page.recorder.or')}
                      </span>
                      <ScreenRecorder
                        onRecorded={(file) => void handleSourceFile(file)}
                        onRecordingChange={(recording) => {
                          setIsRecording(recording)
                          if (recording) setErrorMessage('')
                        }}
                        onError={setErrorMessage}
                        disabled={isBusy}
                      />
                    </div>
                    <p className="mt-4 text-center text-sm text-zinc-400">
                      {t('common.tools.mp4GifStudio.page.privacy')}
                    </p>
                  </div>
                )}
              </div>

              {metadata && (
                <>
                  <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void togglePlayback()}
                      disabled={!metadata || isExporting || previewKind !== 'video'}
                      aria-label={
                        isPlaying
                          ? t('common.tools.mp4GifStudio.page.editor.pause')
                          : t('common.tools.mp4GifStudio.page.editor.play')
                      }
                    >
                      {isPlaying ? (
                        <Pause className="mr-2 h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Play className="mr-2 h-4 w-4" aria-hidden="true" />
                      )}
                      {isPlaying
                        ? t('common.tools.mp4GifStudio.page.editor.pause')
                        : t('common.tools.mp4GifStudio.page.editor.play')}
                    </Button>
                    <span className="font-mono text-sm tabular-nums text-muted-foreground">
                      {metadata
                        ? `${formatStudioTime(currentTime)} / ${formatStudioTime(metadata.duration)}`
                        : '- / -'}
                    </span>
                    {outputGeometry && (
                      <span className="ml-auto text-sm text-muted-foreground">
                        {t('common.tools.mp4GifStudio.page.editor.outputDimensions')}:{' '}
                        <strong className="text-foreground">
                          {outputGeometry.width} × {outputGeometry.height}
                        </strong>
                      </span>
                    )}
                    <PlaybackSeekBar
                      range={trimRange}
                      value={currentTime}
                      onSeek={handleSeek}
                      label={t('common.tools.mp4GifStudio.page.editor.playbackPosition')}
                      disabled={!metadata || isExporting || previewKind !== 'video'}
                      className="basis-full"
                    />
                  </div>

                  <section
                    aria-labelledby="studio-timeline-heading"
                    className="mt-5 border-t pt-5"
                  >
                    <h3
                      id="studio-timeline-heading"
                      className="mb-3 flex items-center gap-2 font-semibold"
                    >
                      <Scissors className="h-4 w-4" aria-hidden="true" />
                      {t('common.tools.mp4GifStudio.page.editor.timeline')}
                    </h3>
                    <TimeRangeControl
                      duration={metadata?.duration ?? 0}
                      value={trimRange}
                      onChange={handleTrimChange}
                      disabled={!metadata || isExporting}
                      labels={{
                        range: t('common.tools.mp4GifStudio.page.editor.timeline'),
                        start: t('common.tools.mp4GifStudio.page.editor.startTime'),
                        end: t('common.tools.mp4GifStudio.page.editor.endTime'),
                        selection: t('common.tools.mp4GifStudio.page.editor.selectedDuration'),
                      }}
                    />
                  </section>
                </>
              )}
            </CardContent>
          </Card>

          {metadata && (
            <>
              <Card role="region" aria-labelledby="studio-edit-heading">
                <CardHeader className="pb-4">
                  <CardTitle id="studio-edit-heading" className="flex items-center gap-2 text-lg">
                    <Settings2 className="h-5 w-5" aria-hidden="true" />
                    {t('common.tools.mp4GifStudio.page.editor.title')}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-5">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="studio-speed">
                        {t('common.tools.mp4GifStudio.page.editor.speed')}
                      </Label>
                      <span className="font-mono text-sm font-medium tabular-nums">{speed.toFixed(2)}×</span>
                    </div>
                    <input
                      id="studio-speed"
                      type="range"
                      min={0.25}
                      max={4}
                      step={0.25}
                      value={speed}
                      disabled={isExporting}
                      onChange={(event) => setSpeed(event.currentTarget.valueAsNumber)}
                      className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="studio-scale">
                        {t('common.tools.mp4GifStudio.page.editor.outputScale')}
                      </Label>
                      <span className="font-mono text-sm font-medium tabular-nums">{scale}%</span>
                    </div>
                    <input
                      id="studio-scale"
                      type="range"
                      min={25}
                      max={100}
                      step={5}
                      value={scale}
                      disabled={isExporting}
                      onChange={(event) => setScaleOverride(event.currentTarget.valueAsNumber)}
                      className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                    />
                  </div>
                </CardContent>
              </Card>

              <CollapsibleSection
                title={t('common.tools.mp4GifStudio.page.crop.fineTune')}
                icon={<Crop className="h-5 w-5" aria-hidden="true" />}
                data-testid="studio-crop-fine-tune"
              >
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={isExporting}
                    onClick={() => setCrop(FULL_CROP)}
                  >
                    {t('common.tools.mp4GifStudio.page.crop.reset')}
                  </Button>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {(['x', 'y', 'width', 'height'] as const).map((field) => (
                    <div key={field} className="space-y-1.5">
                      <Label htmlFor={`studio-crop-${field}`}>
                        {t(`common.tools.mp4GifStudio.page.crop.${field}`)} (%)
                      </Label>
                      <Input
                        id={`studio-crop-${field}`}
                        type="number"
                        min={field === 'width' || field === 'height' ? 5 : 0}
                        max={100}
                        step={0.1}
                        value={Number(crop[field].toFixed(1))}
                        disabled={isExporting}
                        onChange={(event) =>
                          updateCropField(field, event.currentTarget.valueAsNumber)
                        }
                      />
                    </div>
                  ))}
                </div>
              </CollapsibleSection>

              <CollapsibleSection
                title={t('common.tools.mp4GifStudio.page.advanced.title')}
                icon={<SlidersHorizontal className="h-5 w-5" aria-hidden="true" />}
                data-testid="studio-advanced"
              >
                <p className="text-xs leading-relaxed text-muted-foreground">
                                      {t(`common.tools.mp4GifStudio.page.export.${format}Description`)}
                                    </p>
                  {format === 'mp4' && (
                    <div className="space-y-5">
                      <fieldset className="space-y-3">
                        <legend className="text-sm font-medium">
                          {t('common.tools.mp4GifStudio.page.export.rateControl')}
                        </legend>
                        <RadioGroup
                          value={mp4RateControl}
                          onValueChange={(value) =>
                            setMp4RateControl(value as 'bitrate' | 'quality')
                          }
                          disabled={isExporting}
                          className="grid grid-cols-2 gap-2"
                        >
                          {(['bitrate', 'quality'] as const).map((option) => (
                            <Label
                              key={option}
                              htmlFor={`studio-rate-control-${option}`}
                              className={`cursor-pointer rounded-md border px-3 py-2 text-center text-sm transition-colors ${
                                mp4RateControl === option
                                  ? 'border-primary bg-primary/10 text-primary'
                                  : 'hover:bg-muted'
                              }`}
                            >
                              <RadioGroupItem
                                id={`studio-rate-control-${option}`}
                                value={option}
                                className="sr-only"
                              />
                              {t(`common.tools.mp4GifStudio.page.export.rateControl${option === 'bitrate' ? 'Bitrate' : 'Quality'}`)}
                            </Label>
                          ))}
                        </RadioGroup>
                      </fieldset>

                      {mp4RateControl === 'bitrate' ? (
                        <div className="space-y-2">
                          <div className="flex items-center justify-between gap-3">
                            <Label htmlFor="studio-video-bitrate">
                              {t('common.tools.mp4GifStudio.page.export.videoBitrate')}
                            </Label>
                            <span className="font-mono text-sm tabular-nums">{videoBitrateKbps} kbps</span>
                          </div>
                          <input
                            id="studio-video-bitrate"
                            type="range"
                            min={250}
                            max={12000}
                            step={250}
                            value={videoBitrateKbps}
                            disabled={isExporting}
                            onChange={(event) => setVideoBitrateKbps(event.currentTarget.valueAsNumber)}
                            className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                          />
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <Label htmlFor="studio-mp4-crf">
                            {t('common.tools.mp4GifStudio.page.export.qualityCrf')}
                          </Label>
                          <Input
                            id="studio-mp4-crf"
                            type="number"
                            min={0}
                            max={51}
                            step={1}
                            value={mp4Crf}
                            disabled={isExporting}
                            onChange={(event) => {
                              const value = event.currentTarget.valueAsNumber
                              if (Number.isFinite(value)) {
                                setMp4Crf(clamp(Math.round(value), 0, 51))
                              }
                            }}
                          />
                          <p className="text-xs text-muted-foreground">
                            {t('common.tools.mp4GifStudio.page.export.qualityCrfHint')}
                          </p>
                        </div>
                      )}

                      <div className="space-y-1.5">
                        <Label htmlFor="studio-mp4-fps">
                          {t('common.tools.mp4GifStudio.page.export.frameRate')}
                        </Label>
                        <Select
                          value={String(mp4FrameRate)}
                          onValueChange={(value) =>
                            setMp4FrameRate(
                              value === 'source' ? 'source' : (Number(value) as 24 | 30 | 60)
                            )
                          }
                          disabled={isExporting}
                        >
                          <SelectTrigger id="studio-mp4-fps">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="source">
                              {t('common.tools.mp4GifStudio.page.export.sourceFrameRate')}
                            </SelectItem>
                            <SelectItem value="24">24 FPS</SelectItem>
                            <SelectItem value="30">30 FPS</SelectItem>
                            <SelectItem value="60">60 FPS</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="studio-include-audio"
                          checked={includeAudio && Boolean(metadata?.hasAudio)}
                          disabled={!metadata || isExporting || !metadata.hasAudio}
                          onCheckedChange={(checked) => setIncludeAudio(checked === true)}
                        />
                        <Label htmlFor="studio-include-audio" className="cursor-pointer">
                          {t('common.tools.mp4GifStudio.page.export.includeAudio')}
                        </Label>
                      </div>

                      {includeAudio && metadata?.hasAudio && (
                        <div className="space-y-1.5">
                          <Label htmlFor="studio-audio-bitrate">
                            {t('common.tools.mp4GifStudio.page.export.audioBitrate')}
                          </Label>
                          <Select
                            value={String(audioBitrateKbps)}
                            onValueChange={(value) => setAudioBitrateKbps(Number(value))}
                            disabled={isExporting}
                          >
                            <SelectTrigger id="studio-audio-bitrate">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {[64, 96, 128, 192, 256].map((bitrate) => (
                                <SelectItem key={bitrate} value={String(bitrate)}>
                                  {bitrate} kbps
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}

                      {estimatedMp4Size > 0 && (
                        <div className="rounded-md bg-muted/50 px-3 py-2 text-sm">
                          {t('common.tools.mp4GifStudio.page.export.estimatedSize')}:{' '}
                          <strong>{formatStudioBytes(estimatedMp4Size)}</strong>
                        </div>
                      )}
                    </div>
                  )}

                  {format === 'gif' && (
                    <div className="space-y-5">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor="studio-gif-fps">
                            {t('common.tools.mp4GifStudio.page.export.frameRate')}
                          </Label>
                          <span className="font-mono text-sm tabular-nums">{gifFps} FPS</span>
                        </div>
                        <input
                          id="studio-gif-fps"
                          type="range"
                          min={5}
                          max={30}
                          step={1}
                          value={gifFps}
                          disabled={isExporting}
                          onChange={(event) => setGifFps(event.currentTarget.valueAsNumber)}
                          className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                        />
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor="studio-gif-colors">
                            {t('common.tools.mp4GifStudio.page.export.colorCount')}
                          </Label>
                          <span className="font-mono text-sm tabular-nums">{gifColors}</span>
                        </div>
                        <input
                          id="studio-gif-colors"
                          type="range"
                          min={32}
                          max={256}
                          step={16}
                          value={gifColors}
                          disabled={isExporting}
                          onChange={(event) => setGifColors(event.currentTarget.valueAsNumber)}
                          className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="studio-gif-dither">
                          {t('common.tools.mp4GifStudio.page.export.dithering')}
                        </Label>
                        <Select
                          value={gifDither}
                          onValueChange={(value) =>
                            setGifDither(
                              value as 'none' | 'bayer' | 'floyd_steinberg' | 'sierra2_4a'
                            )
                          }
                          disabled={isExporting}
                        >
                          <SelectTrigger id="studio-gif-dither">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">
                              {t('common.tools.mp4GifStudio.page.export.ditherNone')}
                            </SelectItem>
                            <SelectItem value="bayer">
                              {t('common.tools.mp4GifStudio.page.export.ditherBayer')}
                            </SelectItem>
                            <SelectItem value="floyd_steinberg">
                              {t('common.tools.mp4GifStudio.page.export.ditherFloydSteinberg')}
                            </SelectItem>
                            <SelectItem value="sierra2_4a">
                              {t('common.tools.mp4GifStudio.page.export.ditherSierra2_4a')}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <fieldset className="space-y-3 border-t pt-5">
                        <legend className="text-sm font-medium">
                          {t('common.tools.mp4GifStudio.page.export.gifOptimization')}
                        </legend>
                        <div className="flex items-start gap-2">
                          <Checkbox
                            id="studio-gif-drop-second"
                            checked={gifDropEverySecondFrame}
                            disabled={isExporting}
                            onCheckedChange={(checked) =>
                              setGifDropEverySecondFrame(checked === true)
                            }
                          />
                          <Label htmlFor="studio-gif-drop-second" className="cursor-pointer leading-5">
                            {t('common.tools.mp4GifStudio.page.export.dropEverySecondFrame')}
                          </Label>
                        </div>
                        <div className="flex items-start gap-2">
                          <Checkbox
                            id="studio-gif-remove-duplicates"
                            checked={gifRemoveDuplicateFrames}
                            disabled={isExporting}
                            onCheckedChange={(checked) =>
                              setGifRemoveDuplicateFrames(checked === true)
                            }
                          />
                          <Label htmlFor="studio-gif-remove-duplicates" className="cursor-pointer leading-5">
                            {t('common.tools.mp4GifStudio.page.export.removeDuplicateFrames')}
                          </Label>
                        </div>
                        <div className="flex items-start gap-2">
                          <Checkbox
                            id="studio-gif-optimize-regions"
                            checked={gifOptimizeChangedRegions}
                            disabled={isExporting}
                            onCheckedChange={(checked) =>
                              setGifOptimizeChangedRegions(checked === true)
                            }
                          />
                          <Label htmlFor="studio-gif-optimize-regions" className="cursor-pointer leading-5">
                            {t('common.tools.mp4GifStudio.page.export.optimizeChangedRegions')}
                          </Label>
                        </div>
                        <div className="space-y-2">
                          <div className="flex items-center justify-between gap-3">
                            <Label htmlFor="studio-gif-gifsicle-lossy">
                              {t('common.tools.mp4GifStudio.page.export.gifsicleLossy')}
                            </Label>
                            <span className="font-mono text-sm tabular-nums">
                              {gifGifsicleLossy === 0
                                ? t('common.tools.mp4GifStudio.page.export.gifsicleLossyOff')
                                : gifGifsicleLossy}
                            </span>
                          </div>
                          <input
                            id="studio-gif-gifsicle-lossy"
                            type="range"
                            min={0}
                            max={MAX_GIFSICLE_LOSSY}
                            step={5}
                            value={gifGifsicleLossy}
                            disabled={isExporting}
                            onChange={(event) =>
                              setGifGifsicleLossy(event.currentTarget.valueAsNumber)
                            }
                            className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                          />
                          <p className="text-xs leading-relaxed text-muted-foreground">
                            {t('common.tools.mp4GifStudio.page.export.gifsicleLossyHint')}
                          </p>
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {t('common.tools.mp4GifStudio.page.export.gifOptimizationHint')}
                        </p>
                      </fieldset>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="studio-gif-loop"
                          checked={gifLoopForever}
                          disabled={isExporting}
                          onCheckedChange={(checked) => setGifLoopForever(checked === true)}
                        />
                        <Label htmlFor="studio-gif-loop" className="cursor-pointer">
                          {t('common.tools.mp4GifStudio.page.export.loopForever')}
                        </Label>
                      </div>
                    </div>
                  )}

                  {format === 'webp' && (
                    <div className="space-y-5">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor="studio-webp-fps">
                            {t('common.tools.mp4GifStudio.page.export.frameRate')}
                          </Label>
                          <span className="font-mono text-sm tabular-nums">{webpFps} FPS</span>
                        </div>
                        <input
                          id="studio-webp-fps"
                          type="range"
                          min={5}
                          max={30}
                          step={1}
                          value={webpFps}
                          disabled={isExporting}
                          onChange={(event) => setWebpFps(event.currentTarget.valueAsNumber)}
                          className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                        />
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor="studio-webp-quality">
                            {t('common.tools.mp4GifStudio.page.export.webpQuality')}
                          </Label>
                          <span className="font-mono text-sm tabular-nums">{webpQuality}</span>
                        </div>
                        <input
                          id="studio-webp-quality"
                          type="range"
                          min={10}
                          max={100}
                          step={5}
                          value={webpQuality}
                          disabled={isExporting}
                          onChange={(event) => setWebpQuality(event.currentTarget.valueAsNumber)}
                          className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                        />
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <Label htmlFor="studio-webp-compression">
                            {t('common.tools.mp4GifStudio.page.export.compressionLevel')}
                          </Label>
                          <span className="font-mono text-sm tabular-nums">{webpCompressionLevel}</span>
                        </div>
                        <input
                          id="studio-webp-compression"
                          type="range"
                          min={0}
                          max={6}
                          step={1}
                          value={webpCompressionLevel}
                          disabled={isExporting}
                          onChange={(event) =>
                            setWebpCompressionLevel(event.currentTarget.valueAsNumber)
                          }
                          className="h-2 w-full cursor-pointer accent-primary disabled:cursor-not-allowed"
                        />
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="studio-webp-lossless"
                          checked={webpLossless}
                          disabled={isExporting}
                          onCheckedChange={(checked) => setWebpLossless(checked === true)}
                        />
                        <Label htmlFor="studio-webp-lossless" className="cursor-pointer">
                          {t('common.tools.mp4GifStudio.page.export.lossless')}
                        </Label>
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="studio-webp-loop"
                          checked={webpLoopForever}
                          disabled={isExporting}
                          onCheckedChange={(checked) => setWebpLoopForever(checked === true)}
                        />
                        <Label htmlFor="studio-webp-loop" className="cursor-pointer">
                          {t('common.tools.mp4GifStudio.page.export.loopForever')}
                        </Label>
                      </div>
                    </div>
                  )}
                  {estimatedMemoryBytes > 0 && (
                    <p
                      className={
                        exceedsMemoryLimit
                          ? 'text-sm text-destructive'
                          : 'text-sm text-muted-foreground'
                      }
                    >
                      {t('common.tools.mp4GifStudio.page.export.estimatedMemory')}:{' '}
                      {formatStudioBytes(estimatedMemoryBytes)} /{' '}
                      {formatStudioBytes(MAX_ESTIMATED_MEMORY_BYTES)}
                      {exceedsMemoryLimit && canTryBrowserExport && (
                        <span className="mt-1 block text-xs text-muted-foreground">
                          {t('common.tools.mp4GifStudio.page.export.memoryBrowserHint')}
                        </span>
                      )}
                    </p>
                  )}
              </CollapsibleSection>

              <Card role="region" aria-labelledby="studio-source-heading">
                <CardHeader className="pb-4">
                  <CardTitle id="studio-source-heading" className="text-lg">
                    {t('common.tools.mp4GifStudio.page.source.title')}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-3">
                    <div>
                      <dt className="text-muted-foreground">
                        {t('common.tools.mp4GifStudio.page.source.fileSize')}
                      </dt>
                      <dd className="mt-1 font-medium">
                        {sourceFile ? formatStudioBytes(sourceFile.size) : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">
                        {t('common.tools.mp4GifStudio.page.source.resolution')}
                      </dt>
                      <dd className="mt-1 font-medium">
                        {metadata ? `${metadata.width} × ${metadata.height}` : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">
                        {t('common.tools.mp4GifStudio.page.source.duration')}
                      </dt>
                      <dd className="mt-1 font-medium">
                        {metadata ? formatStudioTime(metadata.duration) : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">
                        {t('common.tools.mp4GifStudio.page.source.frameRate')}
                      </dt>
                      <dd className="mt-1 font-medium">
                        {metadata ? `${metadata.fps.toFixed(2)} FPS` : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">
                        {t('common.tools.mp4GifStudio.page.source.audio')}
                      </dt>
                      <dd className="mt-1 font-medium">
                        {metadata?.hasAudio
                          ? t('common.tools.mp4GifStudio.page.source.yes')
                          : metadata
                            ? t('common.tools.mp4GifStudio.page.source.no')
                            : '-'}
                      </dd>
                    </div>
                  </dl>
                </CardContent>
              </Card>
            </>
          )}
        </div>

        {result && result.settings === settings && resultUrl && (
          <Card role="region" aria-labelledby="studio-result-heading" data-testid="studio-result">
            <CardHeader>
              <CardTitle id="studio-result-heading">
                {t('common.tools.mp4GifStudio.page.result.title')}
              </CardTitle>
              <CardDescription>
                {result.format !== 'ogg' && (
                  <>
                    {result.geometry.width} × {result.geometry.height} ·{' '}
                  </>
                )}
                {formatStudioTime(result.effectiveDuration)} ·{' '}
                {formatStudioBytes(result.size)}
              </CardDescription>
              {result.vp9Fallback && (
                <p className="text-sm text-muted-foreground" data-testid="studio-vp9-fallback">
                  {t('common.tools.mp4GifStudio.page.result.vp9Fallback')}
                </p>
              )}
            </CardHeader>
            <CardContent className="grid gap-5 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
              <div className="overflow-hidden rounded-lg border bg-zinc-950 p-3">
                {result.format === 'ogg' ? (
                  <audio
                    src={resultUrl}
                    controls
                    aria-label={t('common.tools.mp4GifStudio.page.result.previewAlt')}
                    className="w-full"
                  />
                ) : result.format === 'mp4' ? (
                  <video
                    src={resultUrl}
                    controls
                    playsInline
                    aria-label={t('common.tools.mp4GifStudio.page.result.previewAlt')}
                    className="mx-auto max-h-[480px] max-w-full"
                  />
                ) : (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={resultUrl}
                    alt={t('common.tools.mp4GifStudio.page.result.previewAlt')}
                    className="mx-auto max-h-[480px] max-w-full"
                  />
                )}
              </div>
              <div className="space-y-3 md:min-w-48">
                <div className="rounded-md bg-muted/50 p-3 text-sm">
                  <p className="text-muted-foreground">
                    {t('common.tools.mp4GifStudio.page.result.outputSize')}
                  </p>
                  <p className="mt-1 text-lg font-semibold">{formatStudioBytes(result.size)}</p>
                </div>
                <div className="rounded-md bg-muted/50 p-3 text-sm" data-testid="studio-result-engine">
                  <p className="text-muted-foreground">
                    {t('common.tools.mp4GifStudio.page.engine.usedLabel')}
                  </p>
                  <p className="mt-1 font-medium">{t(EXPORT_ENGINE_LABEL_KEYS[result.engine])}</p>
                </div>
                <Button asChild className="w-full">
                  <a href={resultUrl} download={result.fileName}>
                    <Download className="mr-2 h-4 w-4" aria-hidden="true" />
                    {t('common.tools.mp4GifStudio.page.result.download')}
                  </a>
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {sourceFile && (
          <div
            role="region"
            aria-labelledby="studio-export-heading"
            data-testid="studio-export-bar"
            ref={exportBarRef}
            className="fixed inset-x-0 bottom-0 z-40 border-t bg-background shadow-[0_-4px_16px_rgba(0,0,0,0.06)]"
          >
            {errorMessage && (
              <div className="mx-auto max-w-5xl px-4 pt-3">{errorAlert}</div>
            )}
            <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <h2 id="studio-export-heading" className="sr-only">
                {t('common.tools.mp4GifStudio.page.export.title')}
              </h2>
              <fieldset disabled={isExporting} className="min-w-0">
                <legend className="sr-only">
                  {t('common.tools.mp4GifStudio.page.export.outputFormat')}
                </legend>
                <RadioGroup
                  value={format}
                  onValueChange={handleFormatChange}
                  className="grid grid-cols-4 gap-1.5"
                  aria-label={t('common.tools.mp4GifStudio.page.export.outputFormat')}
                >
                  {(['mp4', 'gif', 'webp', 'ogg'] as const).map((option) => {
                    // Ogg is audio only, so it needs a source with an audio track.
                    const unavailable = option === 'ogg' && !metadata?.hasAudio
                    return (
                    <Label
                      key={option}
                      htmlFor={`studio-format-${option}`}
                      title={
                        option === 'ogg'
                          ? t('common.tools.mp4GifStudio.page.export.oggAudioOnly')
                          : undefined
                      }
                      className={`flex items-center justify-center rounded-md border px-3 py-2 text-sm font-semibold transition-colors ${
                        unavailable
                          ? 'cursor-not-allowed opacity-50'
                          : format === option
                            ? 'cursor-pointer border-primary bg-primary/10 text-primary'
                            : 'cursor-pointer hover:bg-muted'
                      }`}
                    >
                      <RadioGroupItem
                        id={`studio-format-${option}`}
                        value={option}
                        disabled={unavailable}
                        className="sr-only"
                      />
                      {option.toUpperCase()}
                    </Label>
                    )
                  })}
                </RadioGroup>
              </fieldset>
              <div className="flex items-center gap-2">
                <Checkbox
                  id="studio-auto-download"
                  checked={autoDownload}
                  disabled={isExporting}
                  onCheckedChange={(checked) => setAutoDownload(checked === true)}
                />
                <Label htmlFor="studio-auto-download" className="cursor-pointer text-sm">
                  {t('common.tools.mp4GifStudio.page.export.autoDownload')}
                </Label>
              </div>
              {exceedsMemoryLimit && (
                <p className="basis-full text-xs text-destructive sm:order-last">
                  {t('common.tools.mp4GifStudio.page.export.estimatedMemory')}:{' '}
                  {formatStudioBytes(estimatedMemoryBytes)} /{' '}
                  {formatStudioBytes(MAX_ESTIMATED_MEMORY_BYTES)}
                </p>
              )}
              <Button
                type="button"
                size="lg"
                className="ml-auto min-w-40 bg-primary text-primary-foreground hover:bg-primary/90"
                disabled={
                  // Analysis and preview jobs share FFmpeg and set the phase when they finish.
                  isBusy ||
                  !outputGeometry ||
                  (exceedsMemoryLimit && !canTryBrowserExport)
                }
                onClick={() => void handleExport()}
                data-testid="studio-export-button"
              >
                {isExporting && (
                  <LoaderCircle className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                {t('common.tools.mp4GifStudio.page.export.exportButton')} {format.toUpperCase()}
                {isExporting && <span className="ml-2 font-mono tabular-nums">{progress}%</span>}
              </Button>
            </div>
          </div>
        )}
      </div>
    </UtilsLayout>
  )
}
