import type { AuditId, AuditRecord } from "@integragents/contracts"
import { ChevronRight } from "lucide-react"
import { useState } from "react"

import { AuditedCallDetails } from "@/components/audited-call-details"
import { AuditOutcomeBadge } from "@/components/audit-outcome"
import { ToolIdentity } from "@/components/integrations/connection-identity"
import { when } from "@/lib/format"
import { useIntegrations } from "@/lib/queries"
import { cn, withMember } from "@/lib/utils"

const refusal = (record: AuditRecord): string | null =>
  record.outcome === "failed" || record.outcome === "denied" ? record.message : null

function CallSummary({ record }: { readonly record: AuditRecord }) {
  const refused = refusal(record)
  return (
    <span className="col-span-2 flex min-w-0 flex-col gap-0.5 pl-10 text-xs empty:hidden @3xl:col-span-1 @3xl:pl-0 @3xl:empty:flex">
      {record.argumentsPreview === null ? null : (
        <span className="truncate font-mono">
          {record.argumentsPreview === "" ? (
            <span className="text-muted-foreground font-sans">No arguments</span>
          ) : (
            record.argumentsPreview
          )}
        </span>
      )}
      {refused === null ? null : <span className="text-destructive truncate">{refused}</span>}
    </span>
  )
}

export function ActivityList({ records }: { readonly records: ReadonlyArray<AuditRecord> }) {
  const integrations = useIntegrations().data ?? []
  const [opened, setOpened] = useState<ReadonlySet<AuditId>>(new Set())
  return (
    <div className="@container">
      <ul className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-5 divide-y @3xl:grid-cols-[fit-content(16rem)_minmax(0,1fr)_auto_auto_auto_auto]">
        {records.map((record) => {
          const open = opened.has(record.id)
          return (
            <li key={record.id} className="col-span-full grid grid-cols-subgrid">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpened((current) => withMember(current, record.id, !open))}
                className="hover:bg-muted/50 focus-visible:bg-muted/50 col-span-full grid cursor-pointer grid-cols-subgrid items-center gap-y-2 px-4 py-3 text-left outline-none"
              >
                <ToolIdentity
                  connection={record.connection}
                  alias={record.alias}
                  tool={record.tool}
                  integrations={integrations}
                />
                <ChevronRight
                  aria-hidden
                  className={cn(
                    "text-muted-foreground size-4 shrink-0 transition-transform @3xl:order-last",
                    open && "rotate-90"
                  )}
                />
                <CallSummary record={record} />
                <span className="col-span-2 flex flex-wrap items-center gap-2 pl-10 @3xl:contents">
                  <span className="text-muted-foreground hidden max-w-40 truncate text-xs @3xl:block">
                    {record.caller.credentialName}
                  </span>
                  <AuditOutcomeBadge outcome={record.outcome} />
                  <time
                    dateTime={record.createdAt.toISOString()}
                    className="text-muted-foreground text-right text-xs whitespace-nowrap tabular-nums"
                  >
                    {when(record.createdAt)}
                  </time>
                </span>
              </button>
              {open ? (
                <div className="col-span-full min-w-0 px-4 pt-1 pb-4 @3xl:pl-14">
                  <AuditedCallDetails record={record} />
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
