import type { AuditApproval, AuditRecord } from "@integragents/contracts"

import { CallOrigin } from "@/components/call-origin"
import { Field, Fields, JsonFields } from "@/components/fields"
import { QueryError } from "@/components/page"
import { Skeleton } from "@/components/ui/skeleton"
import { useAuditedCall } from "@/lib/queries"

const approvalLabels = {
  approved: "Approved",
  approved_always: "Approved, always from now on",
  saved_approval: "Ran by a saved approval"
} as const satisfies Record<AuditApproval, string>

export function AuditedCallDetails({ record }: { readonly record: AuditRecord }) {
  const call = useAuditedCall(record.id)
  return (
    <div className="space-y-3">
      <QueryError error={call.error} />
      {call.isPending ? <Skeleton className="h-16 w-full" /> : null}
      <Fields>
        {call.data === undefined ? null : call.data.arguments === null ? (
          <Field label="Arguments">Not kept for this call.</Field>
        ) : (
          <JsonFields value={call.data.arguments} label="Arguments" />
        )}
        {record.message === null ? null : <Field label="Message">{record.message}</Field>}
        {record.approval === null ? null : <Field label="Approval">{approvalLabels[record.approval]}</Field>}
        <CallOrigin profileId={record.profileId} caller={record.caller} />
      </Fields>
    </div>
  )
}
