import { useEffect, useState, type ReactNode } from "react"
import { Option, Schema } from "effect"
import { Check, CheckCheck, ChevronRight, X } from "lucide-react"
import { toast } from "sonner"

import { CallOrigin } from "@/components/call-origin"
import { Field, Fields, JsonFields } from "@/components/fields"
import { Collapsible, JsonView } from "@/components/json-view"
import { ToolIdentity } from "@/components/integrations/connection-identity"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { argumentAt, groupApprovals, pathLabel, splitArguments } from "@/lib/approval-groups"
import { pluralise, until, when } from "@/lib/format"
import { cn, withMember } from "@/lib/utils"
import * as gateway from "@/lib/gateway"
import { keys, useIntegrations, useInvalidate, useMutation } from "@/lib/queries"
import {
  ApprovalStatus,
  argumentsPreview,
  type ApprovalId,
  type ApprovalVerdict,
  type ArgumentPath,
  type IntegrationOverview,
  type JsonObject,
  type ListedApproval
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
  pending: "accent",
  executing: "secondary",
  approved: "secondary",
  denied: "destructive",
  expired: "outline"
} satisfies Readonly<Record<ApprovalStatus, "accent" | "secondary" | "destructive" | "outline">>

type Decision = {
  readonly verdict: ApprovalVerdict
  readonly ids: readonly [ApprovalId, ...Array<ApprovalId>]
  readonly remember: boolean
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

function CardHead({
  approval,
  integrations,
  asked,
  children
}: {
  readonly approval: ListedApproval
  readonly integrations: ReadonlyArray<IntegrationOverview>
  readonly asked: string
  readonly children: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <ToolIdentity connection={null} alias={approval.alias} tool={approval.tool} integrations={integrations} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground text-xs">{asked}</span>
        {children}
      </div>
    </div>
  )
}

const expiryOf = (expiresAt: Date | null): string => {
  if (expiresAt === null) return "waits until decided"
  const left = until(expiresAt)
  return left === "expired" ? left : `expires ${left}`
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
      <CardContent className="space-y-3">
        <CardHead
          approval={approval}
          integrations={integrations}
          asked={
            approval.status === "pending"
              ? `asked ${when(approval.createdAt)} · ${expiryOf(approval.expiresAt)}`
              : `asked ${when(approval.createdAt)}`
          }
        >
          <Badge variant={statusVariant[approval.status]}>{approval.status}</Badge>
        </CardHead>

        {approval.status === "executing" ? (
          <p role="status" className="text-sm text-muted-foreground">
            Execution has started. If it was interrupted, the action may already have completed. Check the connected
            service before requesting it again; the gateway will not rerun this approval.
          </p>
        ) : null}
        {approval.status === "pending" ? (
          <Fields>
            <JsonFields value={approval.arguments} label="Arguments" />
            <CallOrigin profileId={approval.profileId} caller={approval.caller} />
          </Fields>
        ) : (
          <Collapsible label="Call" summary={argumentsPreview(approval.arguments)}>
            <Fields>
              <JsonFields value={approval.arguments} label="Arguments" />
              <CallOrigin profileId={approval.profileId} caller={approval.caller} />
            </Fields>
          </Collapsible>
        )}
        <Deliveries approvals={[approval]} />
        {approval.result === null ? null : <JsonView value={approval.result} label="Result" />}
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

/** What sets one call of a group apart from the others, by the paths they disagree on. */
const differences = (approval: ListedApproval, varying: ReadonlyArray<ArgumentPath>): JsonObject =>
  Object.fromEntries(
    varying.flatMap((path) => {
      const value = argumentAt(approval.arguments, path)
      return value === undefined ? [] : [[pathLabel(path), value]]
    })
  )

function GroupedCall({
  approval,
  varying,
  selected,
  checkbox
}: {
  readonly approval: ListedApproval
  readonly varying: ReadonlyArray<ArgumentPath>
  readonly selected: boolean
  readonly checkbox: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const own = differences(approval, varying)
  const preview = argumentsPreview(own)
  const asked = askedBy(approval)
  return (
    <li id={`approval-${approval.id}`} className={selected ? "bg-muted" : undefined}>
      <div className="flex min-w-0 items-center gap-3 px-3">
        {checkbox}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
          className="focus-visible:bg-muted/50 flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 text-left text-xs outline-none"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className={cn("truncate", preview === "" ? "text-muted-foreground" : "font-mono")}>
              {preview === "" ? when(approval.createdAt) : preview}
            </span>
            {approval.error === null ? null : <span className="text-destructive truncate">{approval.error}</span>}
          </span>
          <Badge variant={statusVariant[approval.status]}>{approval.status}</Badge>
          <ChevronRight
            aria-hidden
            className={cn("text-muted-foreground size-4 shrink-0 transition-transform", open && "rotate-90")}
          />
        </button>
      </div>
      {open ? (
        <div className="space-y-3 px-3 pt-1 pb-3 sm:pl-10">
          <Fields>
            {preview === "" ? null : <JsonFields value={own} label="Arguments" />}
            <Field label="Asked">{when(approval.createdAt)}</Field>
            {approval.error === null ? null : <Field label="Error">{approval.error}</Field>}
            {asked === undefined ? null : <Field label="Waiting for an answer">{asked}</Field>}
          </Fields>
          {approval.result === null ? null : <JsonView value={approval.result} label="Result" />}
        </div>
      ) : null}
    </li>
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
  const decide = useDecision(() => setExcluded(new Set()))

  const toggle = (id: ApprovalId) => setExcluded((current) => withMember(current, id, !current.has(id)))
  const allChosen = decidable.length > 0 && chosen.length === decidable.length
  const [first] = approvals
  if (first === undefined) return null

  return (
    <Card className={approvals.some((approval) => approval.id === selected) ? "ring-2 ring-primary" : undefined}>
      <CardContent className="space-y-3">
        <CardHead
          approval={first}
          integrations={integrations}
          asked={[
            `first asked ${when(first.createdAt)}`,
            earliestExpiry === undefined ? undefined : expiryOf(earliestExpiry)
          ]
            .filter((part) => part !== undefined)
            .join(" · ")}
        >
          {counts.map(([status, count]) => (
            <Badge key={status} variant={statusVariant[status]}>
              {count} {status}
            </Badge>
          ))}
        </CardHead>

        <Fields>
          {Object.keys(shared).length === 0 ? null : <JsonFields value={shared} label="Arguments" />}
          <CallOrigin profileId={first.profileId} caller={first.caller} />
        </Fields>

        <div className="overflow-hidden rounded-md border">
          <label className="bg-muted/30 flex items-center gap-3 border-b px-3 py-2 text-xs">
            <input
              type="checkbox"
              aria-label="Select every pending call"
              className="accent-primary size-4"
              checked={allChosen}
              disabled={decidable.length === 0 || decide.isPending}
              onChange={() => setExcluded(allChosen ? new Set(decidable.map((approval) => approval.id)) : new Set())}
            />
            <span className="min-w-0 truncate">
              <span className="font-medium">{pluralise(approvals.length, "call")}</span>
              <span className="text-muted-foreground">
                {varying.length === 0
                  ? " with identical arguments"
                  : ` that differ in ${varying.map(pathLabel).join(", ")}`}
              </span>
            </span>
          </label>
          <ul className="max-h-[32rem] divide-y overflow-auto">
            {approvals.map((approval) => {
              const canDecide = decidable.includes(approval)
              return (
                <GroupedCall
                  key={approval.id}
                  approval={approval}
                  varying={varying}
                  selected={approval.id === selected}
                  checkbox={
                    <input
                      type="checkbox"
                      aria-label={`Include ${approval.id}`}
                      className="accent-primary size-4 shrink-0"
                      checked={canDecide && !excluded.has(approval.id)}
                      disabled={!canDecide || decide.isPending}
                      onChange={() => toggle(approval.id)}
                    />
                  }
                />
              )
            })}
          </ul>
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
