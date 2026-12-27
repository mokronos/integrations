import { ChevronLeft, ChevronRight } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Select } from "@/components/ui/select"
import type { PageRange } from "@/lib/gateway"
import { cn } from "@/lib/utils"

export const firstPage: PageRange = { limit: 50, offset: 0 }

const limitOptions = [50, 100, 250, 500].map((value) => ({ value: String(value), label: String(value) }))

export function Pagination({
  range: { limit, offset },
  shown,
  total,
  onChange,
  className
}: {
  readonly range: PageRange
  readonly shown: number
  readonly total: number
  readonly onChange: (range: PageRange) => void
  readonly className?: string
}) {
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2", className)}>
      <span className="text-muted-foreground text-xs">
        {total === 0 ? "No records" : `${offset + 1}–${Math.min(offset + shown, total)} of ${total}`}
      </span>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-xs">Rows per page</span>
        <Select
          aria-label="Rows per page"
          className="w-20"
          value={String(limit)}
          onValueChange={(next) => {
            if (next !== null) onChange({ limit: Number.parseInt(next, 10), offset: 0 })
          }}
          items={limitOptions}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={offset === 0}
          onClick={() => onChange({ limit, offset: Math.max(0, offset - limit) })}
        >
          <ChevronLeft className="size-3" /> Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={offset + shown >= total}
          onClick={() => onChange({ limit, offset: offset + limit })}
        >
          Next <ChevronRight className="size-3" />
        </Button>
      </div>
    </div>
  )
}
