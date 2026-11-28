import * as SliderPrimitive from "@radix-ui/react-slider"

import { formatStudioTime, roundToTimeStep } from "@/components/media/TimeRangeControl"

export interface PlaybackSeekBarProps {
  /** Seeking is limited to this trimmed range, not the whole source. */
  range: readonly [number, number]
  value: number
  onSeek: (time: number) => void
  label: string
  disabled?: boolean
  className?: string
}

export function PlaybackSeekBar({
  range,
  value,
  onSeek,
  label,
  disabled = false,
  className,
}: PlaybackSeekBarProps) {
  const [start, end] = range
  const isEmpty = !(end > start)
  const position = Math.min(Math.max(value, start), end)

  return (
    <SliderPrimitive.Root
      min={start}
      max={isEmpty ? start + 0.001 : end}
      step={0.001}
      value={[position]}
      onValueChange={([next]) => {
        if (Number.isFinite(next)) onSeek(Math.min(roundToTimeStep(next), end))
      }}
      disabled={disabled || isEmpty}
      data-testid="studio-seekbar"
      className={[
        "relative flex h-6 w-full touch-none select-none items-center data-[disabled]:opacity-50",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-secondary">
        <SliderPrimitive.Range className="absolute h-full bg-primary" />
      </SliderPrimitive.Track>
      <SliderPrimitive.Thumb
        aria-label={label}
        aria-valuetext={formatStudioTime(position)}
        className="block h-4 w-4 rounded-full border-2 border-primary bg-background ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none"
      />
    </SliderPrimitive.Root>
  )
}
