import { argumentsPreview, type Json } from "@integragents/contracts"
import { ChevronRight } from "lucide-react"
import { useState, type ReactNode } from "react"

import { Fields, JsonFields } from "@/components/fields"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export function Collapsible({
  label,
  summary,
  children
}: {
  readonly label: string
  readonly summary?: string
  readonly children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="min-w-0 space-y-2">
      <Button
        variant="ghost"
        size="sm"
        className="-ml-1.5 h-7 max-w-full gap-1 px-1.5 text-xs"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="font-medium">{label}</span>
        {summary === undefined || open ? null : (
          <span className="text-muted-foreground truncate font-mono font-normal">{summary}</span>
        )}
      </Button>
      {open ? children : null}
    </div>
  )
}

export function JsonView({ value, label }: { readonly value: Json; readonly label: string }) {
  return (
    <Collapsible label={label} summary={argumentsPreview(value)}>
      <Fields>
        <JsonFields value={value} label={label} />
      </Fields>
    </Collapsible>
  )
}
