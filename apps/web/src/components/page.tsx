import { useState, type ReactNode } from "react"
import type { UseQueryResult } from "@tanstack/react-query"
import { Check, RefreshCw, type LucideIcon } from "lucide-react"
import { Link } from "react-router"

import { ErrorNotice } from "@/components/error-notice"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

export function Page({
  title,
  description,
  actions,
  children
}: {
  readonly title: ReactNode
  readonly description?: string
  readonly actions?: ReactNode
  readonly children: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-4 p-4 sm:gap-6 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">{title}</h1>
          {description === undefined ? null : <p className="text-muted-foreground text-sm">{description}</p>}
        </div>
        {actions === undefined ? null : <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  )
}

export function Section({
  title,
  description,
  action,
  children
}: {
  readonly title: string
  readonly description?: string
  readonly action?: { readonly label: string; readonly to: string }
  readonly children: ReactNode
}) {
  return (
    <section className="space-y-3">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="font-medium">
          {title}
          {description === undefined ? null : (
            <span className="text-muted-foreground ml-2 text-sm font-normal">{description}</span>
          )}
        </h2>
        {action === undefined ? null : (
          <Link to={action.to} className="text-muted-foreground hover:text-foreground shrink-0 text-sm">
            {action.label}
          </Link>
        )}
      </div>
      {children}
    </section>
  )
}

export function EmptyCard({ icon: Icon, children }: { readonly icon: LucideIcon; readonly children: string }) {
  return (
    <Card>
      <CardContent className="text-muted-foreground flex items-center gap-3">
        <Icon className="size-4 shrink-0" />
        {children}
      </CardContent>
    </Card>
  )
}

export function ReloadButton({ query }: { readonly query: Pick<UseQueryResult, "refetch"> }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle")
  const refresh = () => {
    setState("busy")
    void query.refetch().finally(() => {
      setState("done")
      setTimeout(() => setState("idle"), 1200)
    })
  }
  return (
    <Button variant="outline" size="icon" onClick={refresh} disabled={state !== "idle"} aria-label="Refresh">
      {state === "done" ? (
        <Check className="size-4 animate-in fade-in zoom-in-50 duration-200" />
      ) : (
        <RefreshCw className={cn("size-4", state === "busy" && "animate-spin")} />
      )}
    </Button>
  )
}

export function QueryError({ error }: { readonly error: Error | null | undefined }) {
  if (error === null || error === undefined) return null
  return <ErrorNotice title="Could not load this page" error={error} />
}

export function LoadingRows({ rows = 4 }: { readonly rows?: number }) {
  return (
    <div className="space-y-2">
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-12 w-full" />
      ))}
    </div>
  )
}
