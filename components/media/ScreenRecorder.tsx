import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Circle, Pause, Play, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/lib/i18n/i18nContext'

type RecordingState = 'idle' | 'recording' | 'paused'

type ScreenRecorderProps = {
  onRecorded: (file: File) => void
  onRecordingChange?: (recording: boolean) => void
  onError?: (message: string) => void
  disabled?: boolean
}

// Chrome and Firefox record WebM; Safari only records MP4.
const RECORDING_MIME_TYPES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4',
]

const subscribeToNothing = () => () => {}
const getServerSupportSnapshot = () => false

function hasScreenRecordingSupport() {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  )
}

function pickRecordingMimeType() {
  return RECORDING_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type)) ?? ''
}

function formatElapsed(totalSeconds: number) {
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

export default function ScreenRecorder({
  onRecorded,
  onRecordingChange,
  onError,
  disabled = false,
}: ScreenRecorderProps) {
  const { t } = useI18n()
  const supported = useSyncExternalStore(
    subscribeToNothing,
    hasScreenRecordingSupport,
    getServerSupportSnapshot
  )
  const [state, setState] = useState<RecordingState>('idle')
  const [elapsedSeconds, setElapsedSeconds] = useState(0)

  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // Elapsed time excludes pauses: finished segments plus the running one.
  const accumulatedMsRef = useRef(0)
  const segmentStartRef = useRef(0)
  const callbacksRef = useRef({ onRecorded, onRecordingChange, onError })

  useEffect(() => {
    callbacksRef.current = { onRecorded, onRecordingChange, onError }
  }, [onError, onRecorded, onRecordingChange])

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const startTimer = useCallback(() => {
    stopTimer()
    segmentStartRef.current = Date.now()
    timerRef.current = setInterval(() => {
      const runningMs = Date.now() - segmentStartRef.current
      setElapsedSeconds(Math.floor((accumulatedMsRef.current + runningMs) / 1000))
    }, 250)
  }, [stopTimer])

  const releaseStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }, [])

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      // stop() also works while paused and fires onstop with the final data.
      recorder.stop()
    } else {
      releaseStream()
    }
  }, [releaseStream])

  const startRecording = useCallback(async () => {
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
    } catch (error) {
      // Closing the share picker is not an error worth showing.
      if (error instanceof DOMException && error.name === 'NotAllowedError') return
      console.error(error)
      callbacksRef.current.onError?.(t('common.tools.mp4GifStudio.page.recorder.startFailed'))
      return
    }

    const mimeType = pickRecordingMimeType()
    let recorder: MediaRecorder
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
    } catch (error) {
      console.error(error)
      stream.getTracks().forEach((track) => track.stop())
      callbacksRef.current.onError?.(t('common.tools.mp4GifStudio.page.recorder.startFailed'))
      return
    }

    const chunks: Blob[] = []
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.onstop = () => {
      stopTimer()
      releaseStream()
      recorderRef.current = null
      setState('idle')
      setElapsedSeconds(0)
      callbacksRef.current.onRecordingChange?.(false)

      const type = (recorder.mimeType || mimeType || 'video/webm').split(';')[0]
      const blob = new Blob(chunks, { type })
      if (blob.size === 0) {
        callbacksRef.current.onError?.(t('common.tools.mp4GifStudio.page.recorder.empty'))
        return
      }
      const extension = type === 'video/mp4' ? 'mp4' : 'webm'
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      callbacksRef.current.onRecorded(new File([blob], `recording_${stamp}.${extension}`, { type }))
    }

    // Chrome's "Stop sharing" bar ends the video track without touching the recorder.
    stream.getVideoTracks().forEach((track) => {
      track.addEventListener('ended', stopRecording, { once: true })
    })

    streamRef.current = stream
    recorderRef.current = recorder
    accumulatedMsRef.current = 0
    setElapsedSeconds(0)
    recorder.start(1000)
    startTimer()
    setState('recording')
    callbacksRef.current.onRecordingChange?.(true)
  }, [releaseStream, startTimer, stopRecording, stopTimer, t])

  const pauseRecording = useCallback(() => {
    const recorder = recorderRef.current
    if (recorder?.state !== 'recording') return
    recorder.pause()
    accumulatedMsRef.current += Date.now() - segmentStartRef.current
    stopTimer()
    setState('paused')
  }, [stopTimer])

  const resumeRecording = useCallback(() => {
    const recorder = recorderRef.current
    if (recorder?.state !== 'paused') return
    recorder.resume()
    startTimer()
    setState('recording')
  }, [startTimer])

  useEffect(() => {
    return () => {
      // Leaving the page drops the recording instead of loading it into a gone editor.
      const recorder = recorderRef.current
      if (recorder) {
        recorder.ondataavailable = null
        recorder.onstop = null
        if (recorder.state !== 'inactive') recorder.stop()
      }
      if (timerRef.current) clearInterval(timerRef.current)
      streamRef.current?.getTracks().forEach((track) => track.stop())
    }
  }, [])

  if (!supported) return null

  if (state === 'idle') {
    return (
      <Button
        type="button"
        variant="outline"
        onClick={() => void startRecording()}
        disabled={disabled}
        data-testid="studio-record-button"
        className="border-zinc-600 bg-transparent text-zinc-100 hover:bg-zinc-900 hover:text-zinc-50"
      >
        <Circle className="mr-2 h-4 w-4 fill-red-500 text-red-500" aria-hidden="true" />
        {t('common.tools.mp4GifStudio.page.recorder.start')}
      </Button>
    )
  }

  return (
    <div className="flex flex-wrap items-center justify-center gap-3" data-testid="studio-recorder">
      <span className="flex items-center gap-2 text-sm text-zinc-200">
        <span
          className={`h-2.5 w-2.5 rounded-full bg-red-500 ${state === 'recording' ? 'animate-pulse' : 'opacity-50'}`}
          aria-hidden="true"
        />
        {state === 'recording'
          ? t('common.tools.mp4GifStudio.page.recorder.recording')
          : t('common.tools.mp4GifStudio.page.recorder.paused')}
        <span
          className="font-mono font-semibold"
          aria-label={t('common.tools.mp4GifStudio.page.recorder.duration')}
          data-testid="studio-recorder-duration"
        >
          {formatElapsed(elapsedSeconds)}
        </span>
      </span>
      {state === 'recording' ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={pauseRecording}
          className="border-zinc-600 bg-transparent text-zinc-100 hover:bg-zinc-900 hover:text-zinc-50"
        >
          <Pause className="mr-2 h-4 w-4" aria-hidden="true" />
          {t('common.tools.mp4GifStudio.page.recorder.pause')}
        </Button>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={resumeRecording}
          className="border-zinc-600 bg-transparent text-zinc-100 hover:bg-zinc-900 hover:text-zinc-50"
        >
          <Play className="mr-2 h-4 w-4" aria-hidden="true" />
          {t('common.tools.mp4GifStudio.page.recorder.resume')}
        </Button>
      )}
      <Button type="button" variant="destructive" size="sm" onClick={stopRecording}>
        <Square className="mr-2 h-4 w-4 fill-current" aria-hidden="true" />
        {t('common.tools.mp4GifStudio.page.recorder.stop')}
      </Button>
    </div>
  )
}
