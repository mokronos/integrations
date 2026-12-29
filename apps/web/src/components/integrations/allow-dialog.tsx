import { useParams, useSearchParams } from "react-router"
import { Check } from "lucide-react"
import type { Connection, IntegrationOverview, Profile } from "@integragents/contracts"
import { privateAccount, profileConnectionRef, sameConnectionRef } from "@integragents/contracts"

import { ErrorNotice } from "@/components/error-notice"
import { QueryError } from "@/components/page"
import { ConnectFlow, type AccountChoice } from "@/components/integrations/connect-dialog"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { connectionTools } from "@/lib/connection-tools"
import { pluralise } from "@/lib/format"
import * as gateway from "@/lib/gateway"
import {
  keys,
  useIntegrations,
  useInvalidate,
  useMutation,
  useOwnOwner,
  useProfiles,
  useProfileTools
} from "@/lib/queries"

/**
 * An agent never carries a credential and never gives itself a connection it
 * did not make, so `connect_service` sends a person here with
 * `?allow=<profile>&account=<connection>`, and `&shared=true` for a shared one: to connect the service, and to let
 * the agent's profile use it.
 */
export function AllowDialog() {
  const { slug } = useParams()
  const [params, setParams] = useSearchParams()
  const integrations = useIntegrations()
  const profiles = useProfiles()
  const integration = integrations.data?.find((candidate) => candidate.slug === slug)
  const profile = profiles.data?.find((entry) => entry.profile.id === params.get("allow"))?.profile
  const ownOwner = useOwnOwner()
  const account: AccountChoice = {
    name: params.get("account") ?? privateAccount,
    shared: params.get("shared") === "true"
  }
  const owner = account.shared ? "org" : ownOwner

  if (!params.has("allow") || integrations.isPending || profiles.isPending) return null

  const close = () => {
    const next = new URLSearchParams(params)
    next.delete("allow")
    next.delete("account")
    next.delete("shared")
    setParams(next, { replace: true })
  }

  const connected = integration?.connections.find(
    (connection) => connection.owner === owner && connection.name === account.name && connection.status === "connected"
  )

  const unread = integrations.data === undefined || profiles.data === undefined

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-xl">
        {unread ? (
          <>
            <DialogHeader>
              <DialogTitle>Could not open this link</DialogTitle>
              <DialogDescription>The gateway did not say which service and profile it is for.</DialogDescription>
            </DialogHeader>
            <QueryError error={integrations.error ?? profiles.error} />
            <DialogFooter>
              <Button
                onClick={() => {
                  void integrations.refetch()
                  void profiles.refetch()
                }}
              >
                Try again
              </Button>
            </DialogFooter>
          </>
        ) : integration === undefined || profile === undefined || profile.revokedAt !== null ? (
          <>
            <DialogHeader>
              <DialogTitle>This link no longer works</DialogTitle>
              <DialogDescription>
                The service or the profile it was made for is gone. Ask the agent to connect the service again.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={close}>Close</Button>
            </DialogFooter>
          </>
        ) : connected !== undefined ? (
          <AllowStep integration={integration} profile={profile} account={connected} onDone={close} />
        ) : (
          <ConnectFlow
            integration={integration}
            account={account}
            description={`An agent using ${profile.name} asked for this. What you enter goes straight to the gateway; the agent never sees it.`}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function AllowStep({
  integration,
  profile,
  account,
  onDone
}: {
  readonly integration: IntegrationOverview
  readonly profile: Profile
  readonly account: Connection
  readonly onDone: () => void
}) {
  const invalidate = useInvalidate()
  const enabled = useProfileTools(profile.id)
  const connection = profileConnectionRef(account.owner, account.integration, account.name)
  const offered = connectionTools(integration, account)
  const asking = offered.filter((tool) => tool.defaultDecision === "require_approval").length
  const held = enabled.data?.filter((tool) => sameConnectionRef(tool.connection, connection)) ?? []

  const allow = useMutation({
    mutationFn: () =>
      gateway.replaceProfileTools(profile.id, [
        ...(enabled.data ?? []).map((entry) => ({
          connection: entry.connection,
          tool: entry.tool,
          decision: entry.decision
        })),
        ...offered.map((tool) => ({ connection, tool: tool.name, decision: tool.defaultDecision }))
      ]),
    onSuccess: () => invalidate(keys.profiles)
  })

  if (enabled.error !== null) {
    return (
      <ErrorNotice title="Could not load the profile" error={enabled.error} onRetry={() => void enabled.refetch()} />
    )
  }
  if (enabled.isPending) return null

  if (held.length > 0) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{integration.name} is ready</DialogTitle>
          <DialogDescription>You can close this page and go back to your agent.</DialogDescription>
        </DialogHeader>
        <Alert>
          <Check />
          <AlertTitle>{profile.name} can use it</AlertTitle>
          <AlertDescription>
            {pluralise(held.length, "tool")} on. Change any of them on the profile&apos;s page.
          </AlertDescription>
        </Alert>
        <DialogFooter>
          <Button onClick={onDone}>Done</Button>
        </DialogFooter>
      </>
    )
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          Let {profile.name} use {integration.name}?
        </DialogTitle>
        <DialogDescription>
          An agent asked for this. {integration.name} is connected as {account.name}; every app on the {profile.name}{" "}
          profile gets it.
        </DialogDescription>
      </DialogHeader>
      {offered.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          This account offers no tools, so there is nothing to allow. Check {integration.name} for changes, then open
          the link again.
        </p>
      ) : (
        <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
          <li>Runs directly: {pluralise(offered.length - asking, "tool")} that can only read.</li>
          <li>Asks you before each call: {pluralise(asking, "tool")} that can change something.</li>
        </ul>
      )}
      {allow.error === null ? null : <ErrorNotice title="Could not turn the tools on" error={allow.error} />}
      <DialogFooter>
        <Button variant="outline" onClick={onDone}>
          Not now
        </Button>
        <Button disabled={allow.isPending || offered.length === 0} onClick={() => allow.mutate()}>
          {allow.isPending ? "Allowing…" : "Allow"}
        </Button>
      </DialogFooter>
    </>
  )
}
