import { Link, Navigate } from "react-router"
import { Activity, AlertTriangle, ArrowRight, Circle, CircleCheck, PartyPopper } from "lucide-react"

import { useSession } from "@/components/auth-gate"
import { ApprovalList } from "@/components/approvals/approval-list"
import { ActivityList } from "@/components/activity-list"
import { integrationHost, whenPresent } from "@integragents/contracts"
import { IntegrationIcon } from "@/components/integrations/integration-icon"
import { EmptyCard, LoadingRows, Page, QueryError, Section } from "@/components/page"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui/item"
import { pluralise } from "@/lib/format"
import { useApprovals, useIntegrations, useOverview, useOwnOwner } from "@/lib/queries"

/** Pending calls shown here before the rest wait on the Approvals page. */
const pendingShown = 3

type SetupStep = { readonly complete: boolean; readonly to: string; readonly label: string }

function SetupSteps({ steps }: { readonly steps: ReadonlyArray<SetupStep> }) {
  return (
    <Card className="gap-0 divide-y py-0">
      {steps.map(({ complete, to, label }) => (
        <Link
          key={label}
          to={to}
          className="hover:bg-muted focus-visible:bg-muted flex items-center gap-3 px-4 py-3 outline-none"
        >
          {complete ? (
            <CircleCheck className="text-primary size-5 shrink-0" />
          ) : (
            <Circle className="text-muted-foreground size-5 shrink-0" />
          )}
          <span className={complete ? "text-muted-foreground" : "font-medium"}>{label}</span>
          <ArrowRight className="text-muted-foreground ml-auto size-4 shrink-0" />
        </Link>
      ))}
    </Card>
  )
}

export function HomeRoute() {
  const overview = useOverview()
  const integrations = useIntegrations()
  const pending = useApprovals()
  const session = useSession()
  const ownOwner = useOwnOwner()
  const counts = overview.data

  if (
    counts !== undefined &&
    counts.connections === 0 &&
    counts.profileTools === 0 &&
    session?.authenticated &&
    localStorage.getItem(`gateway-onboarding:${session.tenantId}`) !== "done"
  ) {
    return <Navigate to="/onboarding" replace />
  }

  const broken = (integrations.data ?? []).flatMap((integration) =>
    integration.connections
      .filter(({ owner, status }) => status !== "connected" && (owner === "org" || owner === ownOwner))
      .map((connection) => ({
        key: `${integration.slug}/${connection.owner}/${connection.name}`,
        integration,
        title: `${integration.name} needs you to sign in again`,
        detail: connection.name
      }))
  )
  const waiting = pending.data ?? []
  const steps: ReadonlyArray<SetupStep> =
    counts === undefined
      ? []
      : [
          { complete: counts.connections > 0, to: "/integrations", label: "Connect a service" },
          { complete: counts.profileTools > 0, to: "/profiles", label: "Turn on tools for your agents" }
        ]
  const stepsLeft = steps.filter((step) => !step.complete).length

  return (
    <Page title="Home">
      <QueryError error={overview.error ?? integrations.error ?? pending.error} />

      <Section
        title="Needs your attention"
        {...whenPresent(
          "action",
          waiting.length > pendingShown ? { label: `All ${waiting.length} approvals`, to: "/approvals" } : undefined
        )}
      >
        {pending.isPending || integrations.isPending ? (
          <LoadingRows rows={2} />
        ) : waiting.length === 0 && broken.length === 0 ? (
          pending.data === undefined || integrations.data === undefined ? null : (
            <EmptyCard icon={PartyPopper}>Nothing is waiting for you.</EmptyCard>
          )
        ) : (
          <>
            {broken.map((issue) => (
              <Item key={issue.key} variant="outline" className="border-destructive/40">
                <ItemMedia>
                  <IntegrationIcon host={integrationHost(issue.integration)} size={24} />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>
                    <AlertTriangle className="text-destructive size-4" />
                    {issue.title}
                  </ItemTitle>
                  <ItemDescription className="line-clamp-1">{issue.detail}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button size="sm" render={<Link to={`/integrations/${issue.integration.slug}`} />}>
                    Fix
                  </Button>
                </ItemActions>
              </Item>
            ))}
            {waiting.length === 0 ? null : <ApprovalList approvals={waiting.slice(0, pendingShown)} />}
          </>
        )}
      </Section>

      {stepsLeft === 0 ? null : (
        <Section title="Get started" description={`${pluralise(stepsLeft, "step")} left`}>
          <SetupSteps steps={steps} />
        </Section>
      )}

      <Section title="Recent activity" action={{ label: "View all", to: "/activity" }}>
        {overview.isPending ? (
          <LoadingRows rows={5} />
        ) : counts === undefined ? null : counts.recentActivity.length === 0 ? (
          <EmptyCard icon={Activity}>No calls yet.</EmptyCard>
        ) : (
          <Card className="py-0">
            <ActivityList records={counts.recentActivity} />
          </Card>
        )}
      </Section>
    </Page>
  )
}
