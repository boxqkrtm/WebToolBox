/** A progress reading: `percent` (0-100) observed at `time` (ms, any monotonic clock). */
export interface ProgressSample {
  time: number
  percent: number
}

/** Short jobs finish before an estimate is useful, so none is shown until this much time passes. */
export const ETA_MIN_ELAPSED_MS = 5_000
/** The rate comes from the recent samples only, so it follows speed changes between passes. */
export const ETA_WINDOW_MS = 15_000

/**
 * Adds a sample and drops the ones that fell out of the window, keeping at least two. Progress
 * that went backwards (a retry with another engine) starts the samples over.
 */
export function addProgressSample(
  samples: ProgressSample[],
  sample: ProgressSample
): ProgressSample[] {
  const last = samples[samples.length - 1]
  if (last && sample.percent < last.percent) return [sample]
  const next = [...samples, sample]
  while (next.length > 2 && next[1].time <= sample.time - ETA_WINDOW_MS) {
    next.shift()
  }
  return next
}

/**
 * Seconds left at `now`, from the progress rate over the sampled window, or `null` while there
 * is no forward progress to measure.
 */
export function estimateRemainingSeconds(
  samples: ProgressSample[],
  now: number
): number | null {
  if (samples.length < 2) return null
  const first = samples[0]
  const last = samples[samples.length - 1]
  const progressed = last.percent - first.percent
  const elapsed = last.time - first.time
  if (progressed <= 0 || elapsed <= 0) return null

  const remainingMs = ((100 - last.percent) * elapsed) / progressed - (now - last.time)
  return Math.max(0, Math.ceil(remainingMs / 1000))
}

/** Formats seconds as `mm:ss`; minutes keep counting past 59 (`75:03`). */
export function formatRemainingTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}
