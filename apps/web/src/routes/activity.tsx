import { useMemo, useState } from "react"
import { Activity, Filter, X } from "lucide-react"

import { ActivityList } from "@/components/activity-list"
import { outcomes } from "@/components/audit-outcome"
import { EmptyCard, LoadingRows, Page, QueryError, ReloadButton } from "@/components/page"
import { firstPage, Pagination } from "@/components/pagination"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import type { AuditQuery } from "@/lib/gateway"
import { whenPresent } from "@integragents/contracts"
import { useAudit, useProfiles } from "@/lib/queries"
import { Option, Schema } from "effect"
import { AuditOutcome } from "@integragents/contracts"

const ALL = "all"
const decodeOutcomeFilter = Schema.decodeUnknownSync(Schema.Union([AuditOutcome, Schema.Literal(ALL)]))
const decodeInstant = Schema.decodeUnknownOption(Schema.DateFromString)
const instantFilter = (value: string): Date | undefined => Option.getOrUndefined(decodeInstant(value))
const outcomeOptions = [
  { value: ALL, label: "Any outcome" },
  ...Object.entries(outcomes).map(([value, { label }]) => ({ value, label }))
]

type Filters = {
  readonly profileId: string
  readonly tool: string
  readonly outcome: AuditOutcome | typeof ALL
  readonly since: string
}

const emptyFilters = (): Filters => ({ profileId: ALL, tool: "", outcome: ALL, since: "" })
const optionalText = (value: string): string | undefined => (value.trim().length === 0 ? undefined : value.trim())

export function ActivityRoute() {
  const [range, setRange] = useState(firstPage)
  const [draft, setDraft] = useState<Filters>(emptyFilters)
  const [filters, setFilters] = useState<Filters>(emptyFilters)

  const profiles = useProfiles()
  const profileOptions = [
    { value: ALL, label: "Any profile" },
    ...(profiles.data ?? []).map((entry) => ({ value: entry.profile.id, label: entry.profile.name }))
  ]
  const query = useMemo<AuditQuery>(
    () => ({
      ...range,
      ...whenPresent("profileId", profiles.data?.find((entry) => entry.profile.id === filters.profileId)?.profile.id),
      ...whenPresent("tool", optionalText(filters.tool)),
      ...whenPresent("outcome", filters.outcome === ALL ? undefined : filters.outcome),
      ...whenPresent("since", instantFilter(filters.since))
    }),
    [filters, range, profiles.data]
  )
  const audit = useAudit(query)
  const records = audit.data?.records ?? []
  const total = audit.data?.total ?? 0
  const filtered = Object.values(filters).some((value) => value !== "" && value !== ALL)

  return (
    <Page
      title="Activity"
      description="Every call made through the gateway, including ones that waited for approval."
      actions={<ReloadButton query={audit} />}
    >
      <QueryError error={audit.error} />
      <Card>
        <CardContent className="grid min-w-0 gap-2 md:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1.1fr)_auto]">
          <Select
            aria-label="Profile"
            className="w-full"
            value={draft.profileId}
            onValueChange={(value) => setDraft({ ...draft, profileId: value ?? ALL })}
            items={profileOptions}
          />
          <Input
            aria-label="Tool"
            value={draft.tool}
            onChange={(event) => setDraft({ ...draft, tool: event.target.value })}
            placeholder="Tool"
          />
          <Select
            aria-label="Outcome"
            className="w-full"
            value={draft.outcome}
            onValueChange={(value) => setDraft({ ...draft, outcome: decodeOutcomeFilter(value) })}
            items={outcomeOptions}
          />
          <Input
            type="datetime-local"
            value={draft.since}
            onChange={(event) => setDraft({ ...draft, since: event.target.value })}
            aria-label="Since"
          />
          <div className="flex gap-1">
            <Button
              onClick={() => {
                setFilters(draft)
                setRange({ ...range, offset: 0 })
              }}
            >
              <Filter className="size-3" /> Apply
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Clear filters"
              disabled={!filtered && Object.values(draft).every((value) => value === "" || value === ALL)}
              onClick={() => {
                const cleared = emptyFilters()
                setDraft(cleared)
                setFilters(cleared)
                setRange({ ...range, offset: 0 })
              }}
            >
              <X className="size-4" />
            </Button>
          </div>
        </CardContent>
      </Card>

      {audit.isPending ? (
        <LoadingRows rows={6} />
      ) : audit.data === undefined ? null : records.length === 0 ? (
        <EmptyCard icon={Activity}>No calls match.</EmptyCard>
      ) : (
        <Card className="gap-0 py-0">
          <ActivityList records={records} />
          <Pagination
            className="border-t px-4 py-2"
            range={range}
            shown={records.length}
            total={total}
            onChange={setRange}
          />
        </Card>
      )}
    </Page>
  )
}
