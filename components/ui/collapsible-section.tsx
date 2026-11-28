import type { ReactNode } from "react"
import { ChevronDown } from "lucide-react"

import { cn } from "@/lib/utils"

type CollapsibleSectionProps = {
  title: ReactNode
  icon?: ReactNode
  defaultOpen?: boolean
  className?: string
  contentClassName?: string
  children: ReactNode
  "data-testid"?: string
}

/** A card that starts collapsed; native <details> keeps it keyboard and screen reader friendly. */
export function CollapsibleSection({
  title,
  icon,
  defaultOpen = false,
  className,
  contentClassName,
  children,
  "data-testid": testId,
}: CollapsibleSectionProps) {
  return (
    <details
      open={defaultOpen}
      data-testid={testId}
      className={cn(
        "group rounded-lg border bg-card text-card-foreground shadow-sm dark:border-border/60",
        className
      )}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-6 py-4 text-lg font-semibold leading-none tracking-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        {icon}
        {title}
        <ChevronDown
          className="ml-auto h-5 w-5 text-muted-foreground transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className={cn("space-y-5 border-t px-6 py-5", contentClassName)}>{children}</div>
    </details>
  )
}
