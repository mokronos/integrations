import { Link, useNavigate, useSearchParams } from "react-router"
import { ArrowLeft, ArrowRight, Check, CheckCircle2, Plug } from "lucide-react"
import { Option, Schema } from "effect"
import { whenPresent } from "@integragents/contracts"

import { useSession } from "@/components/auth-gate"
import { ConnectTabs } from "@/components/profiles/connect-tabs"
import { AddIntegrationDialog } from "@/components/integrations/add-integration-dialog"
import { ConnectDialog, ReauthorizeDialog, reauthorizationMethod } from "@/components/integrations/connect-dialog"
import { LoadingRows, QueryError } from "@/components/page"
import { AuditOutcomeBadge } from "@/components/audit-outcome"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { CopyField } from "@/components/ui/copy-field"
import { pluralise } from "@/lib/format"
import * as gateway from "@/lib/gateway"
import { useIntegrations, useGatewayUrls, useOAuthGrants, useOwnOwner, useProfiles, useQuery } from "@/lib/queries"

const Step = Schema.Literals(["connect", "agent", "verify"])
type Step = typeof Step.Type
const steps: ReadonlyArray<{ readonly id: Step; readonly title: string }> = [
  { id: "connect", title: "Connect a service" },
  { id: "agent", title: "Sign your agent in" },
  { id: "verify", title: "Try it out" }
]

export function OnboardingRoute() {
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const session = useSession()
  const integrations = useIntegrations()
  const ownOwner = useOwnOwner()
  const profiles = useProfiles()
  const urls = useGatewayUrls()
  const step = Option.getOrElse(Schema.decodeUnknownOption(Step)(params.get("step")), () => "connect")
  const stepIndex = steps.findIndex((entry) => entry.id === step)
  const selected = integrations.data?.find((integration) => integration.slug === params.get("integration"))
  const profile = (profiles.data ?? [])
    .map((entry) => entry.profile)
    .find((entry) => entry.revokedAt === null && !entry.capabilities.includes("administer_gateway"))

  const go = (next: Step, values: Readonly<Record<string, string>> = {}) => {
    setParams((current) => {
      const updated = new URLSearchParams(current)
      updated.set("step", next)
      for (const [key, value] of Object.entries(values)) updated.set(key, value)
      return updated
    })
  }
  const finish = () => {
    if (session?.authenticated) localStorage.setItem(`gateway-onboarding:${session.tenantId}`, "done")
    void navigate("/")
  }
  const grants = useOAuthGrants()
  const signedIn = (grants.data ?? []).filter((grant) => grant.profileId === profile?.id && grant.revokedAt === null)
  const activity = useQuery({
    queryKey: ["onboarding-activity", profile?.id],
    queryFn: () => gateway.listAudit({ ...whenPresent("profileId", profile?.id), limit: 5, offset: 0 }),
    enabled: step === "verify" && profile !== undefined
  })

  return (
    <div className="mx-auto w-full max-w-3xl space-y-8 px-4 py-4 sm:px-6 sm:py-10">
      <div className="flex items-center justify-between gap-4">
        <span className="text-muted-foreground text-sm font-medium">Getting started</span>
        <Button variant="ghost" size="sm" onClick={finish}>
          Set up later
        </Button>
      </div>
      <ol aria-label="Setup progress" className="grid grid-cols-3 gap-2">
        {steps.map((entry, index) => (
          <li key={entry.id} aria-current={step === entry.id ? "step" : undefined} className="space-y-2">
            <div className={`h-1 rounded-full ${index <= stepIndex ? "bg-primary" : "bg-muted"}`} />
            <span
              className={`flex items-center gap-1.5 text-xs sm:text-sm ${step === entry.id ? "font-medium" : "text-muted-foreground"}`}
            >
              {index < stepIndex ? <Check className="size-3 shrink-0" /> : <span>{index + 1}.</span>}
              {entry.title}
            </span>
          </li>
        ))}
      </ol>

      {step === "connect" ? (
        <>
          <div className="space-y-3">
            <div className="bg-primary/10 text-primary flex size-12 items-center justify-center rounded-2xl">
              <Plug className="size-6" />
            </div>
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
              Your accounts. Your agent. Your rules.
            </h1>
            <p className="text-muted-foreground max-w-xl text-base leading-relaxed">
              Start with one service. Your agent can read from it right away and asks you before it changes anything.
            </p>
          </div>
          <Card>
            <CardHeader>
              <CardTitle>Connect your first service</CardTitle>
              <CardDescription>Find an MCP server, or paste the URL of one you already use.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="flex flex-wrap gap-2">
                <AddIntegrationDialog onInstalled={(slug) => go("connect", { integration: slug })} />
              </div>
              <QueryError error={integrations.error} />
              {integrations.isPending ? (
                <LoadingRows rows={2} />
              ) : (
                integrations.data?.map((integration) => (
                  <div
                    key={integration.slug}
                    className={`space-y-3 rounded-xl border p-4 ${selected?.slug === integration.slug ? "border-primary/50 bg-primary/5" : ""}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="font-medium">{integration.name}</p>
                        <p className="text-muted-foreground text-sm">
                          {pluralise(integration.connections.length, "account")}
                        </p>
                      </div>
                      <ConnectDialog integration={integration} />
                    </div>
                    {integration.connections
                      .filter((entry) => entry.owner === "org" || entry.owner === ownOwner)
                      .map((entry) => {
                        const reauthorize = reauthorizationMethod(integration, entry, ownOwner)
                        return entry.status === "connected" ? (
                          <button
                            key={entry.address}
                            type="button"
                            onClick={() => go("agent")}
                            className="hover:bg-accent focus-visible:ring-ring flex w-full items-center justify-between gap-3 rounded-lg border px-4 py-3 text-left text-sm outline-none focus-visible:ring-2 disabled:opacity-50"
                          >
                            <span>
                              <span className="font-medium">{entry.name}</span>
                              <span className="text-muted-foreground ml-2">Connected</span>
                            </span>
                            <ArrowRight className="size-4" />
                          </button>
                        ) : (
                          <div
                            key={entry.address}
                            className="flex items-center justify-between gap-3 rounded-lg border px-4 py-3"
                          >
                            <span>
                              <span className="font-medium">{entry.name}</span>
                              <span className="text-muted-foreground ml-2">Sign in again to continue</span>
                            </span>
                            {reauthorize === undefined ? null : (
                              <ReauthorizeDialog integration={integration} connection={entry} method={reauthorize} />
                            )}
                          </div>
                        )
                      })}
                  </div>
                ))
              )}
            </CardContent>
          </Card>
          <QueryError error={profiles.error} />
        </>
      ) : null}

      {step === "agent" || step === "verify" ? (
        profiles.isPending || (profiles.isFetching && profile === undefined) ? (
          <LoadingRows />
        ) : profile === undefined ? (
          <Card>
            <CardContent className="space-y-4 py-6">
              <p>Your agents need a profile to connect to.</p>
              <Button render={<Link to="/profiles" />}>Create a profile</Button>
            </CardContent>
          </Card>
        ) : (
          <>
            <div className="space-y-2">
              <h1 className="text-3xl font-semibold tracking-tight">
                {step === "agent" ? "Sign your agent in." : "Make your first call."}
              </h1>
              <p className="text-muted-foreground">
                {step === "agent"
                  ? "Your app opens the browser to connect. There is no key to copy."
                  : "Ask your agent to use a connected tool, and watch the call arrive."}
              </p>
            </div>
            {step === "agent" ? (
              <Card>
                <CardContent className="space-y-5 py-6">
                  <QueryError error={urls.error} />
                  {urls.data?.gatewayUrl !== undefined && urls.data.mcpUrl !== undefined ? (
                    <ConnectTabs
                      profileName={profile.name}
                      gatewayUrl={urls.data.gatewayUrl}
                      mcpUrl={urls.data.mcpUrl}
                    />
                  ) : (
                    <p className="text-sm">
                      The gateway needs a reachable public URL before it can provide a configuration.
                    </p>
                  )}
                  <QueryError error={grants.error} />
                  <p role="status" className="flex items-center gap-2 text-sm">
                    {signedIn.length === 0 ? (
                      <span className="text-muted-foreground">Waiting for an app to sign in…</span>
                    ) : (
                      <>
                        <CheckCircle2 className="text-primary size-4" />
                        {[...new Set(signedIn.map((grant) => grant.applicationName))].join(", ")} signed in.
                      </>
                    )}
                  </p>
                  <div className="flex justify-between">
                    <Button variant="ghost" onClick={() => go("connect")}>
                      <ArrowLeft className="size-4" />
                      Back
                    </Button>
                    <Button variant={signedIn.length === 0 ? "outline" : "default"} onClick={() => go("verify")}>
                      Try it out
                      <ArrowRight className="size-4" />
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ) : (
              <>
                <Card>
                  <CardContent className="space-y-5 py-6">
                    <div className="space-y-3">
                      <p className="font-medium">Ask your agent to try a tool</p>
                      <CopyField
                        value="List the tools available through my integrations gateway. Pick a read-only tool, explain what it will read, and call it. If approval is required, show me the approval link and wait for my decision."
                        label="First task"
                        multiline
                      />
                      <p className="text-muted-foreground text-sm">
                        For an action that changes something, ask your agent to prepare the call. Review its exact
                        arguments in{" "}
                        <Link to="/approvals" target="_blank" className="text-foreground underline">
                          Approvals
                        </Link>{" "}
                        before allowing it to run.
                      </p>
                    </div>
                    <div className="space-y-2 border-t pt-5">
                      <p className="font-medium">Activity from {profile.name}</p>
                      <QueryError error={activity.error} />
                      {activity.data?.records.length ? (
                        activity.data.records.map((record) => (
                          <div key={record.id} className="flex items-center justify-between gap-3 text-sm">
                            <code className="min-w-0 truncate">{record.tool ?? "Access check"}</code>
                            <AuditOutcomeBadge outcome={record.outcome} />
                          </div>
                        ))
                      ) : (
                        <p className="text-muted-foreground text-sm">
                          Waiting for your first call. This updates automatically.
                        </p>
                      )}
                    </div>
                  </CardContent>
                </Card>
                <div className="flex justify-between">
                  <Button variant="ghost" onClick={() => go("agent")}>
                    <ArrowLeft className="size-4" />
                    Configuration
                  </Button>
                  <Button onClick={finish}>
                    Open dashboard
                    <ArrowRight className="size-4" />
                  </Button>
                </div>
              </>
            )}
          </>
        )
      ) : null}
    </div>
  )
}
