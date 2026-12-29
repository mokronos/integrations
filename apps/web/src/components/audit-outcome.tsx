import { Badge } from "@/components/ui/badge"
import type { AuditOutcome } from "@integragents/contracts"

export const outcomes = {
  succeeded: { label: "Succeeded", short: "Succeeded", variant: "secondary" },
  failed: { label: "Failed", short: "Failed", variant: "destructive" },
  denied: { label: "Denied", short: "Denied", variant: "destructive" },
  pending: { label: "Approval requested", short: "Asked", variant: "accent" }
} as const satisfies Readonly<
  Record<
    AuditOutcome,
    { readonly label: string; readonly short: string; readonly variant: "secondary" | "destructive" | "accent" }
  >
>

export function AuditOutcomeBadge({ outcome }: { readonly outcome: AuditOutcome }) {
  const { label, short, variant } = outcomes[outcome]
  return (
    <Badge variant={variant} title={label}>
      {short}
    </Badge>
  )
}
