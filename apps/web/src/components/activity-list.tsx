import type { AuditRecord, IntegrationOverview } from "@integragents/contracts"

import { AuditOutcomeBadge } from "@/components/audit-outcome"
import { ToolIdentity } from "@/components/integrations/connection-identity"
import { Card } from "@/components/ui/card"
import { when } from "@/lib/format"

export function ActivityList({
  records,
  integrations
}: {
  readonly records: ReadonlyArray<AuditRecord>
  readonly integrations: ReadonlyArray<IntegrationOverview>
}) {
  return (
    <Card className="py-0">
      <ul className="grid grid-cols-1 gap-x-6 divide-y sm:grid-cols-[minmax(0,1fr)_auto_auto_auto]">
        {records.map((record) => (
          <li key={record.id} className="col-span-full grid grid-cols-subgrid items-center gap-y-2 px-4 py-3">
            <ToolIdentity
              connection={record.connection}
              alias={record.alias}
              tool={record.tool}
              integrations={integrations}
            />
            <div className="flex flex-wrap items-center gap-2 pl-10 sm:contents">
              <span className="text-muted-foreground hidden text-xs sm:block">{record.caller.credentialName}</span>
              <AuditOutcomeBadge outcome={record.outcome} />
              <time
                dateTime={record.createdAt.toISOString()}
                className="text-muted-foreground text-right text-xs whitespace-nowrap tabular-nums"
              >
                {when(record.createdAt)}
              </time>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  )
}
