import { ChevronRight, ExternalLink, RefreshCcw } from "lucide-react"
import { useNavigate } from "react-router"
import { toast } from "sonner"
import { connectionRefOf, profileConnectionRef } from "@integragents/contracts"

import { AuthMethodDetails } from "@/components/integrations/auth-method-details"
import { ErrorNotice } from "@/components/error-notice"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmButton } from "@/components/ui/confirm-button"
import { EditableTitle } from "@/components/ui/editable-title"
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item"
import { pluralise, when } from "@/lib/format"
import * as gateway from "@/lib/gateway"
import { keys, useInvalidate, useMutation, useOwnOwner } from "@/lib/queries"
import { type Connection, type IntegrationOverview } from "@integragents/contracts"
import { cn } from "@/lib/utils"
import { ConnectDialog, ReauthorizeDialog, reauthorizationMethod } from "./connect-dialog"
import { ConnectionBadge } from "./connection-badge"
import { ConnectionIdentity } from "./connection-identity"
import { IntegrationCapabilities } from "./integration-capabilities"
import { integrationHost } from "@integragents/contracts"
import { IntegrationIcon } from "./integration-icon"
import { toastError } from "@/lib/errors"
const connectionAuthLabel = (integration: IntegrationOverview, connection: Connection): string =>
  integration.authMethods.find((method) => method.template === connection.template)?.label ??
  `Unavailable method (${connection.template})`
function RemoveIntegration({ integration }: { readonly integration: IntegrationOverview }) {
  const invalidate = useInvalidate()
  const navigate = useNavigate()
  const remove = useMutation({
    mutationFn: () => gateway.removeIntegration(integration.slug),
    onSuccess: (result) => {
      invalidate(keys.integrations, keys.overview)
      toast.success(`${integration.name} removed`, {
        description:
          result.connections.length === 0
            ? undefined
            : `${pluralise(result.connections.length, "connection")} removed with it.`
      })
      void navigate("/integrations")
    },
    onError: (error: Error) => toastError("Could not remove the integration", error)
  })

  return (
    <ConfirmButton
      label="Remove"
      title={`Remove ${integration.name}?`}
      description="The gateway forgets this integration and its tools. Any workflow addressing them stops resolving. Discovering the same URL again installs it fresh."
      confirmLabel="Remove"
      pendingLabel="Removing…"
      pending={remove.isPending}
      onConfirm={() => remove.mutateAsync().then(() => undefined)}
    >
      {integration.connections.length === 0 ? null : (
        <div className="space-y-1 text-sm">
          <p>
            {pluralise(integration.connections.length, "connection")} goes with it, along with the stored credentials
            and every policy rule naming them:
          </p>
          <ul className="text-muted-foreground list-inside list-disc font-mono text-xs">
            {integration.connections.map((connection) => (
              <li key={connection.address}>{connection.name}</li>
            ))}
          </ul>
        </div>
      )}
    </ConfirmButton>
  )
}

function IntegrationName({ integration }: { readonly integration: IntegrationOverview }) {
  const invalidate = useInvalidate()
  const rename = useMutation({
    mutationFn: (name: string) => gateway.renameIntegration({ slug: integration.slug, name }),
    onSuccess: (result) => {
      invalidate(keys.integrations, keys.overview)
      toast.success(`Now called ${result.name}`)
    },
    onError: (error: Error) => toastError("Could not rename it", error)
  })
  return (
    <CardTitle className="min-w-0 truncate">
      <EditableTitle value={integration.name} onSave={(name) => rename.mutate(name)} saving={rename.isPending} />
    </CardTitle>
  )
}

function ConnectionRow({
  integration,
  connection,
  onDisconnect,
  disconnecting
}: {
  readonly integration: IntegrationOverview
  readonly connection: Connection
  readonly onDisconnect: () => Promise<void>
  readonly disconnecting: boolean
}) {
  const ownOwner = useOwnOwner()
  const reauthorize = reauthorizationMethod(integration, connection, ownOwner)
  const shared = connection.owner === "org"
  return (
    <li className="min-w-0">
      <Item variant="outline" size="sm">
        <ItemContent>
          <ItemTitle>
            <ConnectionIdentity
              connection={(connection.owner === ownOwner ? profileConnectionRef : connectionRefOf)(
                connection.owner,
                connection.integration,
                connection.name
              )}
              integration={integration}
              showIntegration={false}
            />
            <Badge variant={connection.status === "connected" ? "default" : "destructive"}>
              {connection.status === "connected" ? "connected" : "reauthorization required"}
            </Badge>
          </ItemTitle>
          <ItemDescription className="flex flex-wrap items-center gap-2">
            {connection.expiresAt === undefined || connection.expiresAt === null ? null : (
              <span>expires {when(new Date(connection.expiresAt))}</span>
            )}
            <span>via {connectionAuthLabel(integration, connection)}</span>
          </ItemDescription>
          {connection.oauthScope === undefined || connection.oauthScope === null ? null : (
            <ItemDescription>OAuth scopes: {connection.oauthScope}</ItemDescription>
          )}
          {connection.error === undefined ? null : <p className="text-destructive mt-1 text-xs">{connection.error}</p>}
        </ItemContent>
        <ItemActions>
          {reauthorize === undefined ? null : (
            <ReauthorizeDialog integration={integration} connection={connection} method={reauthorize} />
          )}
          <ConfirmButton
            label="Disconnect"
            title={`Disconnect ${connection.name}?`}
            description={
              shared
                ? "The stored credential is deleted and every profile loses this account's tools. Connecting again later starts fresh."
                : "The stored credential is deleted. Profiles keep the tools, and an agent that calls one asks for a new sign-in."
            }
            confirmLabel="Disconnect"
            pendingLabel="Disconnecting…"
            pending={disconnecting}
            onConfirm={onDisconnect}
          />
        </ItemActions>
      </Item>
    </li>
  )
}

type DriftReport = Awaited<ReturnType<typeof gateway.refreshDrift>>[number]

/** What the last check found. The gateway keeps no copy: the tools it read are what the next check compares with. */
function DriftSummary({ report }: { readonly report: DriftReport }) {
  if (report.baseline || report.entries.length === 0) {
    return (
      <p role="status" className="text-muted-foreground text-sm">
        {report.baseline
          ? "First check: the current tools are recorded, and the next check compares with them."
          : "No tool changes since the last check."}
      </p>
    )
  }
  return (
    <div role="status" className="space-y-2">
      <p className="text-sm">{pluralise(report.entries.length, "tool change")} since the last check</p>
      <ul className="max-h-60 space-y-1 overflow-auto text-xs">
        {report.entries.map((entry) => (
          <li key={`${entry.connection} ${entry.tool}`} className="flex items-center gap-2">
            <Badge variant={entry.kind === "removed" ? "destructive" : "outline"}>{entry.kind}</Badge>
            <span className="min-w-0 truncate font-mono">{entry.tool}</span>
            <span className="text-muted-foreground shrink-0">{entry.connection}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function IntegrationDetail({ integration }: { readonly integration: IntegrationOverview }) {
  const invalidate = useInvalidate()

  const disconnect = useMutation({
    mutationFn: gateway.removeConnection,
    onSuccess: () => {
      invalidate(keys.integrations, keys.profiles)
      toast.success("Connection removed")
    }
  })
  const drift = useMutation({
    mutationFn: () => gateway.refreshDrift(integration.slug),
    onError: (error: Error) => toastError("Could not check for changes", error)
  })

  const checked = drift.data?.find((report) => report.integration === integration.slug)

  return (
    <div className="min-w-0 space-y-4">
      <Card>
        <CardHeader>
          <div className="flex min-w-0 items-center gap-2">
            <IntegrationIcon host={integrationHost(integration)} size={20} />
            <IntegrationName integration={integration} />
            <ConnectionBadge integration={integration} />
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                title="Re-read the tools and compare them with the last check"
                onClick={() => drift.mutate()}
                disabled={drift.isPending}
              >
                <RefreshCcw className={cn("size-3", drift.isPending && "animate-spin")} />
                Check for changes
              </Button>
              <ConnectDialog key={integration.slug} integration={integration} />
              <RemoveIntegration integration={integration} />
            </div>
          </div>
          {integration.description.length === 0 ? null : (
            <p className="text-muted-foreground text-sm">{integration.description}</p>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          {checked === undefined ? null : <DriftSummary report={checked} />}
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wide">Connections</p>
            {integration.connections.length === 0 ? (
              <p className="text-muted-foreground text-sm">Not connected yet. Connect an account to use its tools.</p>
            ) : (
              <ul className="space-y-2">
                {integration.connections.map((connection) => (
                  <ConnectionRow
                    key={connection.address}
                    integration={integration}
                    connection={connection}
                    onDisconnect={() => disconnect.mutateAsync(connection).then(() => undefined)}
                    disconnecting={disconnect.isPending}
                  />
                ))}
              </ul>
            )}
            {disconnect.error === null ? null : (
              <ErrorNotice title="Disconnect failed" step="Removing the stored connection" error={disconnect.error} />
            )}
          </div>

          <details className="group">
            <summary className="text-muted-foreground hover:text-foreground flex w-fit cursor-pointer list-none items-center gap-1 text-xs [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3 transition-transform group-open:rotate-90" />
              Details and sign-in options
            </summary>
            <div className="mt-3 space-y-4">
              <dl className="grid gap-3 text-sm sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-xs uppercase">Slug</dt>
                  <dd>
                    <code className="break-all font-mono">{integration.slug}</code>
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-xs uppercase">Kind</dt>
                  <dd>{integration.kind}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-xs uppercase">Authentication</dt>
                  <dd>{integration.requiresAuthentication ? "Required" : "Not required"}</dd>
                </div>
              </dl>
              {integration.displayUrl === undefined ? null : (
                <a
                  className="text-primary inline-flex max-w-full items-center gap-1 break-all text-sm hover:underline"
                  href={integration.displayUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {integration.displayUrl}
                  <ExternalLink className="size-3 shrink-0" />
                </a>
              )}
              {integration.authMethods.length === 0 ? (
                <p className="text-destructive text-sm">No supported authentication option was discovered.</p>
              ) : (
                <div className="grid gap-2 xl:grid-cols-2">
                  {integration.authMethods.map((method) => (
                    <AuthMethodDetails key={method.id} method={method} />
                  ))}
                </div>
              )}
            </div>
          </details>
        </CardContent>
      </Card>

      <IntegrationCapabilities integration={integration} />
    </div>
  )
}
