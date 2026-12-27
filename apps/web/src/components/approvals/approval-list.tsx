import { useEffect, useState } from "react"
import { Option, Schema } from "effect"
import { Check, CheckCheck, ChevronRight, X } from "lucide-react"
import { Link } from "react-router"
import { toast } from "sonner"

import { JsonView } from "@/components/json-view"
import { ToolIdentity } from "@/components/integrations/connection-identity"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { argumentAt, groupApprovals, splitArguments } from "@/lib/approval-groups"
import { pluralise, until, when } from "@/lib/format"
import { cn } from "@/lib/utils"
import * as gateway from "@/lib/gateway"
import { keys, useIntegrations, useInvalidate, useMutation, useProfiles } from "@/lib/queries"
import {
  ApprovalStatus,
  isJsonString,
  type ApprovalId,
  type ArgumentPath,
  type ApprovalVerdict,
  type Caller,
  type IntegrationOverview,
  type Json,
  type ListedApproval,
  type ProfileId
} from "@integragents/contracts"
import { toastError } from "@/lib/errors"

const askedMessage = Schema.decodeUnknownOption(Schema.Struct({ params: Schema.Struct({ message: Schema.String }) }))

/** What an approved call asks whoever made it, in the tool's words. */
const askedBy = (approval: ListedApproval): string | undefined =>
  approval.question === null
    ? undefined
    : Object.values(approval.question.inputRequests)
        .flatMap((request) => Option.toArray(Option.map(askedMessage(request), ({ params }) => params.message)))
        .join(" · ")

const statusVariant = {
  pending: "default",
  executing: "secondary",
  approved: "secondary",
  denied: "destructive",
  expired: "outline"
} satisfies Readonly<Record<ApprovalStatus, "default" | "secondary" | "destructive" | "outline">>

type Decision = {
  readonly verdict: ApprovalVerdict
  readonly ids: readonly [ApprovalId, ...Array<ApprovalId>]
  readonly remember?: boolean
}

function useDecision(onDecided?: () => void) {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ verdict, ids, remember }: Decision) => gateway.decideApprovals(verdict, ids, remember),
    onSuccess: ({ results, rule }, { verdict }) => {
      invalidate(["approvals"], ["audit"], ["profiles"], keys.overview)
      onDecided?.()
      const refused = results.filter((result) => result.status === "refused")
      const failed = results.filter((result) => result.status === "decided" && result.approval.error !== null)
      const asking = results.filter((result) => result.status === "decided" && result.approval.question !== null)
      const done = results.length - refused.length - failed.length - asking.length
      const summary = [
        done === 0 && asking.length > 0
          ? undefined
          : `${verdict === "approve" ? "Approved and performed" : "Denied"} ${pluralise(done, "call")}`,
        asking.length === 0 ? undefined : `${pluralise(asking.length, "approved call")} waiting for an answer`,
        rule === undefined ? undefined : "matching calls will be approved from now on"
      ]
        .filter((part) => part !== undefined)
        .join(" · ")
      if (refused.length + failed.length === 0) toast.success(summary)
      else
        toast.error(summary, {
          description: [
            ...failed.map((result) => (result.status === "decided" ? result.approval.error : null)),
            ...refused.map((result) => (result.status === "refused" ? result.error : null))
          ]
            .filter((line) => line !== null)
            .join("\n")
        })
    },
    onError: (error: Error) => toastError("Could not decide", error)
  })
}

function DecisionButtons({
  ids,
  disabled,
  decide,
  count
}: {
  readonly ids: ReadonlyArray<ApprovalId>
  readonly disabled: boolean
  readonly decide: ReturnType<typeof useDecision>
  readonly count?: number
}) {
  const [head, ...rest] = ids
  const run = (verdict: ApprovalVerdict, remember: boolean) => {
    if (head !== undefined) decide.mutate({ verdict, ids: [head, ...rest], remember })
  }
  const blocked = disabled || decide.isPending || head === undefined
  const suffix = count === undefined ? "" : ` ${count}`
  return (
    <>
      <Button size="sm" onClick={() => run("approve", false)} disabled={blocked}>
        <Check className="size-3" />
        Approve{suffix} and run
      </Button>
      <Button
        size="sm"
        variant="secondary"
        onClick={() => run("approve", true)}
        disabled={blocked}
        title="Approve these and every later call to this tool whose arguments fit the same pattern"
      >
        <CheckCheck className="size-3" />
        Always approve
      </Button>
      <Button
        size="sm"
        variant="outline"
        onClick={() => run("deny", false)}
        disabled={decide.isPending || head === undefined}
      >
        <X className="size-3" />
        Deny{suffix}
      </Button>
    </>
  )
}

/** Which profile asked, and through which app. */
export function Origin({
  profileId,
  caller,
  className
}: {
  readonly profileId: ProfileId
  readonly caller: Caller
  readonly className?: string
}) {
  const profile = useProfiles().data?.find((entry) => entry.profile.id === profileId)?.profile
  const via = [caller.credentialName, caller.agent].filter((part) => part !== null).join(" · ")
  return (
    <span className={cn("text-muted-foreground ml-auto text-xs", className)}>
      <Link to={`/profiles/${profileId}`} className="text-foreground hover:underline">
        {profile?.name ?? "Unknown profile"}
      </Link>
      {via.length === 0 ? null : <> via {via}</>}
    </span>
  )
}

/** The longest delay a browser's timer keeps; it fires at once for a longer one. */
const longestTimer = 2 ** 31 - 1

const useExpired = (expiresAt: Date | null): boolean => {
  const [now, setNow] = useState(() => Date.now())
  const expired = expiresAt !== null && expiresAt.getTime() <= now
  useEffect(() => {
    if (expiresAt === null || expired) return
    const remaining = Math.max(0, expiresAt.getTime() - Date.now())
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(remaining, longestTimer))
    return () => window.clearTimeout(timer)
  }, [expiresAt, expired, now])
  return expired
}

function ApprovalCard({
  approval,
  selected,
  integrations
}: {
  readonly approval: ListedApproval
  readonly selected: boolean
  readonly integrations: ReadonlyArray<IntegrationOverview>
}) {
  const expired = useExpired(approval.status === "pending" ? approval.expiresAt : null)
  const asked = askedBy(approval)
  const decide = useDecision()

  return (
    <Card id={`approval-${approval.id}`} className={selected ? "ring-2 ring-primary" : undefined}>
      <CardContent className="space-y-3 p-4">
        <div className="flex min-w-0 items-start gap-2">
          <ToolIdentity
            connection={null}
            alias={approval.alias}
            tool={approval.tool}
            integrations={integrations}
            className="min-h-0 flex-1"
          />
          <Badge variant={statusVariant[approval.status]}>{approval.status}</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground text-xs">asked {when(approval.createdAt)}</span>
          {approval.status === "pending" || approval.expiresAt !== null ? (
            <span className={expired ? "text-destructive text-xs" : "text-muted-foreground text-xs"}>
              ·{" "}
              {approval.expiresAt === null
                ? "waits until decided"
                : approval.status === "pending"
                  ? until(approval.expiresAt)
                  : when(approval.expiresAt)}
            </span>
          ) : null}
          <Origin profileId={approval.profileId} caller={approval.caller} />
        </div>

        {approval.status === "executing" ? (
          <p role="status" className="text-sm text-muted-foreground">
            Execution has started. If it was interrupted, the action may already have completed. Check the connected
            service before requesting it again; the gateway will not rerun this approval.
          </p>
        ) : null}
        <JsonView value={approval.arguments} label="arguments" defaultOpen={approval.status === "pending"} />
        <Deliveries approvals={[approval]} />
        {approval.result === null ? null : <JsonView value={approval.result} label="result" />}
        {approval.error === null ? null : <p className="text-destructive text-sm">{approval.error}</p>}
        {asked === undefined ? null : (
          <p role="status" className="text-muted-foreground text-sm">
            The tool asked its caller first: “{asked}” It finishes once they answer.
          </p>
        )}

        {approval.status === "pending" ? (
          <div className="flex flex-wrap gap-2">
            <DecisionButtons ids={[approval.id]} disabled={expired} decide={decide} />
            {expired ? (
              <span className="text-muted-foreground self-center text-xs">
                Expired — the invocation does not happen.
              </span>
            ) : null}
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">
            {approval.decidedBy === null ? "Settled" : `Decided by ${approval.decidedBy}`} {when(approval.decidedAt)}
          </p>
        )}
      </CardContent>
    </Card>
  )
}

const pathLabel = (path: ArgumentPath): string => (path.length === 0 ? "arguments" : path.join("."))

const cellText = (value: Json | undefined): string =>
  value === undefined ? "—" : isJsonString(value) ? value : JSON.stringify(value)

function Deliveries({ approvals }: { readonly approvals: ReadonlyArray<ListedApproval> }) {
  const deliveries = approvals.flatMap((approval) => approval.deliveries)
  if (deliveries.length === 0) return null
  return (
    <div className="flex flex-wrap gap-2">
      {deliveries.map((delivery) => (
        <Badge key={delivery.id} variant={delivery.status === "failed" ? "destructive" : "outline"}>
          {delivery.destinationName}: {delivery.status}
          {delivery.attempts > 0 ? ` (${delivery.attempts})` : ""}
        </Badge>
      ))}
    </div>
  )
}

function ApprovalGroupCard({
  approvals,
  selected,
  integrations
}: {
  readonly approvals: ReadonlyArray<ListedApproval>
  readonly selected: string | null
  readonly integrations: ReadonlyArray<IntegrationOverview>
}) {
  const [open, setOpen] = useState(true)
  const [excluded, setExcluded] = useState<ReadonlySet<ApprovalId>>(new Set())
  const { shared, varying } = splitArguments(approvals.map((approval) => approval.arguments))
  const decidable = approvals.filter(
    (approval) =>
      approval.status === "pending" && (approval.expiresAt === null || approval.expiresAt.getTime() > Date.now())
  )
  const chosen = decidable.filter((approval) => !excluded.has(approval.id)).map((approval) => approval.id)
  const counts = ApprovalStatus.literals
    .map((status) => [status, approvals.filter((approval) => approval.status === status).length] as const)
    .filter(([, count]) => count > 0)
  const earliestExpiry = decidable.reduce<Date | undefined>(
    (earliest, approval) =>
      approval.expiresAt !== null && (earliest === undefined || approval.expiresAt < earliest)
        ? approval.expiresAt
        : earliest,
    undefined
  )
  const showOutcome = approvals.some(
    (approval) => approval.result !== null || approval.error !== null || approval.question !== null
  )

  const decide = useDecision(() => setExcluded(new Set()))

  const toggle = (id: ApprovalId) =>
    setExcluded((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const allChosen = decidable.length > 0 && chosen.length === decidable.length
  const [first] = approvals
  if (first === undefined) return null

  return (
    <Card className={approvals.some((approval) => approval.id === selected) ? "ring-2 ring-primary" : undefined}>
      <CardContent className="space-y-3 p-4">
        <div className="flex min-w-0 items-start gap-2">
          <ToolIdentity
            connection={null}
            alias={first.alias}
            tool={first.tool}
            integrations={integrations}
            className="min-h-0 flex-1"
          />
          {counts.map(([status, count]) => (
            <Badge key={status} variant={statusVariant[status]}>
              {count} {status}
            </Badge>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground text-xs">
            {pluralise(approvals.length, "call")} · first asked {when(first.createdAt)}
          </span>
          {earliestExpiry === undefined ? null : (
            <span className="text-muted-foreground text-xs">· {until(earliestExpiry)}</span>
          )}
          <Origin profileId={first.profileId} caller={first.caller} />
        </div>

        <JsonView value={shared} label="shared arguments" defaultOpen={decidable.length > 0} />

        <div className="space-y-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 max-w-full gap-1 px-1.5 font-mono text-xs"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
          >
            <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
            <span className="font-medium">calls</span>
            <span className="text-muted-foreground truncate font-normal">
              · {varying.length === 0 ? "identical arguments" : `differ in ${varying.map(pathLabel).join(", ")}`}
            </span>
          </Button>
          {open ? (
            <div className="max-h-96 overflow-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8">
                      <input
                        type="checkbox"
                        aria-label="Select every pending call"
                        className="accent-primary size-4 align-middle"
                        checked={allChosen}
                        disabled={decidable.length === 0 || decide.isPending}
                        onChange={() =>
                          setExcluded(allChosen ? new Set(decidable.map((approval) => approval.id)) : new Set())
                        }
                      />
                    </TableHead>
                    {varying.map((path) => (
                      <TableHead key={pathLabel(path)} className="font-mono text-xs">
                        {pathLabel(path)}
                      </TableHead>
                    ))}
                    <TableHead>Status</TableHead>
                    {showOutcome ? <TableHead>Outcome</TableHead> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {approvals.map((approval) => {
                    const canDecide = decidable.includes(approval)
                    return (
                      <TableRow
                        key={approval.id}
                        id={`approval-${approval.id}`}
                        data-state={approval.id === selected ? "selected" : undefined}
                      >
                        <TableCell>
                          <input
                            type="checkbox"
                            aria-label={`Include ${approval.id}`}
                            className="accent-primary size-4 align-middle"
                            checked={canDecide && !excluded.has(approval.id)}
                            disabled={!canDecide || decide.isPending}
                            onChange={() => toggle(approval.id)}
                          />
                        </TableCell>
                        {varying.map((path) => {
                          const text = cellText(argumentAt(approval.arguments, path))
                          return (
                            <TableCell
                              key={pathLabel(path)}
                              className="max-w-64 truncate font-mono text-xs"
                              title={text}
                            >
                              {text}
                            </TableCell>
                          )
                        })}
                        <TableCell>
                          <Badge variant={statusVariant[approval.status]}>{approval.status}</Badge>
                        </TableCell>
                        {showOutcome ? (
                          <TableCell className="max-w-64 text-xs">
                            {approval.error !== null ? (
                              <span className="text-destructive">{approval.error}</span>
                            ) : approval.question !== null ? (
                              <span className="text-muted-foreground">Waiting for an answer: {askedBy(approval)}</span>
                            ) : approval.result === null ? null : (
                              <JsonView value={approval.result} label="result" />
                            )}
                          </TableCell>
                        ) : null}
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          ) : null}
        </div>

        <Deliveries approvals={approvals} />

        {decidable.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            <DecisionButtons ids={chosen} disabled={false} decide={decide} count={chosen.length} />
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

/** Grouped approval cards, decidable in place. */
export function ApprovalList({
  approvals,
  selected = null
}: {
  readonly approvals: ReadonlyArray<ListedApproval>
  readonly selected?: string | null
}) {
  const integrations = useIntegrations()
  return (
    <div className="space-y-3">
      {groupApprovals(approvals).map((group) => {
        const [only, ...others] = group
        if (only === undefined) return null
        return others.length === 0 ? (
          <ApprovalCard
            key={only.id}
            approval={only}
            selected={only.id === selected}
            integrations={integrations.data ?? []}
          />
        ) : (
          <ApprovalGroupCard
            key={only.groupId}
            approvals={group}
            selected={selected}
            integrations={integrations.data ?? []}
          />
        )
      })}
    </div>
  )
}
