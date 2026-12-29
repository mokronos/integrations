import { useState } from "react"
import { Link, useNavigate, useSearchParams } from "react-router"
import { ArrowLeft, ArrowRight, Check, CheckCircle2, Plug, ShieldCheck } from "lucide-react"
import { Option, Schema } from "effect"
import { profileConnectionRef, whenPresent } from "@integragents/contracts"

import { useSession } from "@/components/auth-gate"
import { ConnectTabs } from "@/components/profiles/connect-tabs"
import { AddIntegrationDialog } from "@/components/integrations/add-integration-dialog"
import { ConnectDialog, ReauthorizeDialog, reauthorizationMethod } from "@/components/integrations/connect-dialog"
import { ErrorNotice } from "@/components/error-notice"
import { LoadingRows, QueryError } from "@/components/page"
import { Badge } from "@/components/ui/badge"
import { AuditOutcomeBadge } from "@/components/audit-outcome"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { CopyField } from "@/components/ui/copy-field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select } from "@/components/ui/select"
import { connectionTools } from "@/lib/connection-tools"
import { pluralise } from "@/lib/format"
import * as gateway from "@/lib/gateway"
import {
  keys,
  useIntegrations,
  useGatewayUrls,
  useInvalidate,
  useMutation,
  useOAuthGrants,
  useOwnOwner,
  useProfiles,
  useQuery
} from "@/lib/queries"
import { withMember } from "@/lib/utils"
import type { Connection, IntegrationOverview } from "@integragents/contracts"

const Step = Schema.Literals(["connect", "access", "agent", "verify"])
type Step = typeof Step.Type
const steps: ReadonlyArray<{ readonly id: Step; readonly title: string }> = [
  { id: "connect", title: "Connect a service" },
  { id: "access", title: "Choose tools" },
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
  const connection = selected?.connections.find((entry) => entry.address === params.get("connection"))
  const usable = (profiles.data ?? [])
    .map((entry) => entry.profile)
    .filter((entry) => entry.revokedAt === null && !entry.capabilities.includes("administer_gateway"))
  const profile = usable.find((entry) => entry.id === params.get("profile"))
  const [existingProfile, setExistingProfile] = useState("")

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
      <ol aria-label="Setup progress" className="grid grid-cols-4 gap-2">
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
              Start with one service. You’ll choose what your agent can do and which calls need your approval. The
              gateway holds the service’s credentials.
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
                            onClick={() => go("access", { integration: integration.slug, connection: entry.address })}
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
          {usable.length > 0 ? (
            <div className="space-y-2 rounded-xl border border-dashed p-4">
              <Label htmlFor="existing-profile">Already have a profile? Continue with it.</Label>
              <div className="flex flex-wrap gap-2">
                <Select
                  id="existing-profile"
                  className="min-w-0 flex-1"
                  value={existingProfile}
                  onValueChange={(value) => setExistingProfile(value ?? "")}
                  items={[
                    { value: "", label: "Choose a profile" },
                    ...usable.map((entry) => ({ value: entry.id, label: entry.name }))
                  ]}
                />
                <Button
                  variant="outline"
                  disabled={!existingProfile}
                  onClick={() => {
                    go("agent", { profile: existingProfile })
                  }}
                >
                  Use profile
                </Button>
              </div>
            </div>
          ) : null}
          <QueryError error={profiles.error} />
        </>
      ) : null}

      {step === "access" ? (
        selected !== undefined && connection !== undefined ? (
          <AccessStep
            key={connection.address}
            integration={selected}
            connection={connection}
            onBack={() => go("connect")}
            onCreated={(id) => go("agent", { profile: id })}
          />
        ) : (
          <Card>
            <CardContent className="space-y-4 py-6">
              <p>Choose a connected account to set up access.</p>
              <Button onClick={() => go("connect")}>Choose a service</Button>
            </CardContent>
          </Card>
        )
      ) : null}

      {step === "agent" || step === "verify" ? (
        profiles.isPending || (profiles.isFetching && profile === undefined) ? (
          <LoadingRows />
        ) : profile === undefined ? (
          <Card>
            <CardContent className="space-y-4 py-6">
              <p>This profile is no longer available. Choose one to continue.</p>
              <Button onClick={() => go("connect")}>Choose a profile</Button>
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
                  ? `Your app opens the browser; choose ${profile.name} there. There is no key to copy.`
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

function AccessStep({
  integration,
  connection,
  onBack,
  onCreated
}: {
  readonly integration: IntegrationOverview
  readonly connection: Connection
  readonly onBack: () => void
  readonly onCreated: (profileId: string) => void
}) {
  const invalidate = useInvalidate()
  const [name, setName] = useState("")
  const [filter, setFilter] = useState("")
  const [enabled, setEnabled] = useState<ReadonlySet<string>>(new Set())
  const [reviewAll, setReviewAll] = useState(false)
  const [connects, setConnects] = useState(true)
  const tools = connectionTools(integration, connection)
  const selected = tools.filter((tool) => enabled.has(tool.name))
  const create = useMutation({
    mutationFn: () =>
      gateway.createProfile({
        name: name.trim(),
        capabilities: connects ? ["provision_connections"] : [],
        tools: selected.map((tool) => ({
          connection: profileConnectionRef(connection.owner, connection.integration, connection.name),
          tool: tool.name,
          decision: reviewAll ? "require_approval" : tool.defaultDecision
        }))
      }),
    onSuccess: (profile) => {
      invalidate(keys.profiles, keys.overview)
      onCreated(profile.id)
    }
  })
  return (
    <>
      <div className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Give it just the access it needs.</h1>
        <p className="text-muted-foreground">
          Choose tools on {integration.name} · {connection.name}. You can change these choices later.
        </p>
      </div>
      <Card>
        <CardContent className="space-y-5 py-6">
          <div className="space-y-2">
            <Label htmlFor="onboarding-profile-name">Name this profile</Label>
            <Input
              id="onboarding-profile-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Research assistant"
              disabled={create.isPending}
            />
            <p className="text-muted-foreground text-xs">
              Every app you trust the same way can share it, each with its own key.
            </p>
          </div>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="onboarding-tool-filter">Tools it may use</Label>
              <span className="text-muted-foreground text-xs">{selected.length} selected</span>
            </div>
            <Input
              id="onboarding-tool-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Find a tool…"
            />
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={create.isPending}
                onClick={() =>
                  setEnabled(new Set(tools.filter((tool) => tool.defaultDecision === "allow").map((tool) => tool.name)))
                }
              >
                Select read-only tools
              </Button>
              <Button variant="ghost" size="sm" disabled={create.isPending} onClick={() => setEnabled(new Set())}>
                Clear selection
              </Button>
            </div>
            <div className="max-h-72 divide-y overflow-y-auto rounded-lg border">
              {tools
                .filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(filter.toLowerCase()))
                .map((tool) => (
                  <label key={tool.name} className="hover:bg-accent/40 flex cursor-pointer items-start gap-3 p-3">
                    <input
                      type="checkbox"
                      checked={enabled.has(tool.name)}
                      disabled={create.isPending}
                      onChange={(event) =>
                        setEnabled((current) => withMember(current, tool.name, event.target.checked))
                      }
                      className="accent-primary mt-1 size-4 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="break-all font-mono text-xs">{tool.name}</span>
                      <span className="text-muted-foreground mt-1 block line-clamp-2 text-xs">{tool.description}</span>
                    </span>
                    <Badge variant="secondary">
                      {reviewAll || tool.defaultDecision === "require_approval" ? "Approval" : "Read-only"}
                    </Badge>
                  </label>
                ))}
              {tools.length === 0 ? (
                <p className="text-muted-foreground p-4 text-sm">
                  No tools are available. Reconnect the service to continue.
                </p>
              ) : null}
            </div>
          </div>
          <div className="bg-muted/40 space-y-3 rounded-xl p-4">
            <p className="flex items-center gap-2 text-sm font-medium">
              <ShieldCheck className="size-4" />
              You stay in control
            </p>
            <p className="text-muted-foreground text-sm">
              Read-only tools can run directly. Other tools require your approval for each call. Its apps cannot manage
              the gateway or approve their own requests.
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={reviewAll}
                disabled={create.isPending}
                onChange={(event) => setReviewAll(event.target.checked)}
                className="accent-primary size-4"
              />
              Ask me before every call, including reads
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={connects}
                disabled={create.isPending}
                onChange={(event) => setConnects(event.target.checked)}
                className="accent-primary size-4"
              />
              Let it ask me to connect more services when it needs them
            </label>
          </div>
          {create.error === null ? null : <ErrorNotice title="Could not create the profile" error={create.error} />}
          <div className="flex justify-between gap-3">
            <Button variant="ghost" onClick={onBack} disabled={create.isPending}>
              <ArrowLeft className="size-4" />
              Back
            </Button>
            <Button
              disabled={!name.trim() || selected.length === 0 || create.isPending}
              onClick={() => create.mutate()}
            >
              {create.isPending ? "Creating profile…" : "Create profile"}
              <ArrowRight className="size-4" />
            </Button>
          </div>
        </CardContent>
      </Card>
    </>
  )
}
