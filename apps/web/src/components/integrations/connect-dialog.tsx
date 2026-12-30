import {
  customHeadersTemplate,
  onlyAccount,
  privateAccount,
  whenPresent,
  type AuthMethod,
  type Connection,
  type ConnectionOwner,
  type IntegrationOverview
} from "@integragents/contracts"
import { Check, KeyRound, Plus, RotateCw, X } from "lucide-react"
import { useEffect, useState } from "react"

import { AuthMethodDetails, Scopes } from "@/components/integrations/auth-method-details"
import { ErrorNotice } from "@/components/error-notice"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import * as gateway from "@/lib/gateway"
import { keys, useInvalidate, useMutation, useOAuthCallbackUrl, useOAuthSession, useOwnOwner } from "@/lib/queries"
import { AwaitingAuthorization, OAuthClientFields } from "./oauth-flow"
import { OAuthSetupPanel } from "./oauth-setup-panel"

const needsClientMessage =
  "This provider needs an OAuth application of its own. Fill in the client ID and secret above, then sign in again."

const credentialLabel = (method: AuthMethod): string => {
  const placement = method.placements?.[0]
  if (method.kind === "apikey") return placement?.name ?? "API key"
  if (placement?.prefix.trim().toLowerCase() === "basic") return "Username and password, as username:password"
  if (placement?.prefix.trim().toLowerCase() === "bearer") return "API key or access token"
  return "Credential"
}

export function ConnectDialog({ integration }: { readonly integration: IntegrationOverview }) {
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" />}>Connect</DialogTrigger>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-xl">
        <ConnectFlow integration={integration} onDone={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  )
}

interface HeaderEntry {
  readonly name: string
  readonly value: string
}

const noHeaders: ReadonlyArray<HeaderEntry> = [{ name: "", value: "" }]

const namesHeaders = (method: AuthMethod | undefined): boolean => method?.template === customHeadersTemplate

type SignInWay = "account" | "key" | "headers"

const wayOf = (method: AuthMethod): SignInWay =>
  method.kind === "oauth" ? "account" : namesHeaders(method) ? "headers" : "key"

const wayLinks: ReadonlyArray<{ readonly way: SignInWay; readonly label: string }> = [
  { way: "account", label: "Sign in instead" },
  { way: "key", label: "Use an API key instead" },
  { way: "headers", label: "Advanced: custom headers" }
]

/** An account by its name, and whether everybody shares it. */
export interface AccountChoice {
  readonly name: string
  readonly shared: boolean
}

/** How to sign in to a lapsed connection again; nothing for another person's, which only they can. */
export const reauthorizationMethod = (
  integration: IntegrationOverview,
  connection: Connection,
  ownOwner: ConnectionOwner | undefined
): AuthMethod | undefined =>
  (connection.owner === "org" || connection.owner === ownOwner) && connection.status === "reauthorization_required"
    ? integration.authMethods.find((method) => method.kind === "oauth" && method.template === connection.template)
    : undefined

export function ReauthorizeDialog({
  integration,
  connection,
  method
}: {
  readonly integration: IntegrationOverview
  readonly connection: Connection
  readonly method: AuthMethod
}) {
  const [open, setOpen] = useState(false)
  const invalidate = useInvalidate()
  const oauth = useOAuthConnect(integration, { name: connection.name, shared: connection.owner === "org" }, method)

  useEffect(() => {
    if (oauth.connected) invalidate(keys.integrations)
  }, [oauth.connected, invalidate])

  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (!next) oauth.reset()
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setOpen(true)
          oauth.start()
        }}
      >
        <RotateCw />
        Reauthorize
      </Button>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {oauth.connected ? `${integration.name} reauthorized` : `Reauthorize ${connection.name}`}
          </DialogTitle>
          <DialogDescription>
            {oauth.connected
              ? "The connection has a fresh token and its tools work again."
              : `Sign in to ${integration.name} again to renew this connection's token.`}
          </DialogDescription>
        </DialogHeader>
        {oauth.connected ? (
          <Alert>
            <Check />
            <AlertTitle>Connection ready</AlertTitle>
            <AlertDescription>OAuth authorization completed successfully.</AlertDescription>
          </Alert>
        ) : (
          oauth.fields
        )}
        <DialogFooter>
          {oauth.connected ? <Button onClick={() => changeOpen(false)}>Done</Button> : oauth.authorizeButton}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ConnectFlow({
  integration,
  account,
  description = `Let your agents use ${integration.name}.`,
  onDone
}: {
  readonly integration: IntegrationOverview
  /** The account to connect, when it is not the person's to choose. */
  readonly account?: AccountChoice
  readonly description?: string
  readonly onDone?: () => void
}) {
  const ownOwner = useOwnOwner()
  const hasPrivate = integration.connections.some((held) => held.owner === ownOwner && held.name === privateAccount)
  const [entered, setEntered] = useState<string>()
  const [shared, setShared] = useState(account?.shared ?? false)
  const name = account?.name ?? entered ?? (shared || hasPrivate ? "" : privateAccount)
  const [template, setTemplate] = useState(integration.authMethods[0]?.template)
  const method = integration.authMethods.find((candidate) => candidate.template === template)
  const way = method === undefined ? undefined : wayOf(method)
  const choices = integration.authMethods.filter((candidate) => wayOf(candidate) === way)
  const otherWays = wayLinks.flatMap((link) => {
    const first = integration.authMethods.find((candidate) => wayOf(candidate) === link.way)
    return first === undefined || link.way === way || (way === "account" && link.way === "headers")
      ? []
      : [{ label: link.label, template: first.template }]
  })
  const connection = name.trim()

  const invalidate = useInvalidate()
  const [credential, setCredential] = useState("")
  const [headers, setHeaders] = useState(noHeaders)
  const values = namesHeaders(method)
    ? Object.fromEntries(headers.map((header) => [header.name.trim(), header.value.trim()]))
    : { token: credential }
  const credentialComplete = Object.entries(values).every(([name, value]) => name !== "" && value.trim() !== "")
  const connect = useMutation({
    mutationFn: (method: AuthMethod) =>
      gateway.createConnection({
        integration: integration.slug,
        connection: method.kind === "none" ? onlyAccount : connection,
        shared: method.kind === "none" || shared,
        template: method.template,
        ...whenPresent("values", method.kind === "none" ? undefined : values)
      })
  })

  const oauth = useOAuthConnect(integration, { name: connection, shared }, method)
  const connected = connect.data !== undefined || oauth.connected

  useEffect(() => {
    if (connected) invalidate(keys.integrations)
  }, [connected, invalidate])

  const selectMethod = (next: string) => {
    setTemplate(next)
    setCredential("")
    setHeaders(noHeaders)
    connect.reset()
    oauth.reset()
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{connected ? `${integration.name} connected` : `Connect ${integration.name}`}</DialogTitle>
        <DialogDescription>
          {connected ? "The gateway verified the connection and stored its credential securely." : description}
        </DialogDescription>
      </DialogHeader>

      {connected ? (
        <Alert>
          <Check />
          <AlertTitle>Connection ready</AlertTitle>
          <AlertDescription>
            {connect.data === undefined
              ? "OAuth authorization completed successfully."
              : `${connect.data.tools.length} ${connect.data.tools.length === 1 ? "tool is" : "tools are"} available.`}
          </AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-4">
          {account !== undefined || method?.kind === "none" ? null : (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="connect-name">Account name</Label>
                <Input
                  id="connect-name"
                  value={name}
                  onChange={(event) => setEntered(event.target.value)}
                  placeholder={shared ? "team" : "work"}
                  disabled={oauth.waiting}
                />
                <p className="text-muted-foreground text-xs">
                  Tells several accounts of {integration.name} apart. Your agent sees it in each tool&apos;s name.
                </p>
              </div>
              <label className="flex items-center gap-3">
                <Switch checked={shared} onCheckedChange={setShared} disabled={oauth.waiting} />
                <span className="min-w-0 text-sm">
                  Shared
                  <span className="text-muted-foreground block text-xs">
                    Everyone on this gateway uses this account. Off, only you do.
                  </span>
                </span>
              </label>
            </div>
          )}

          {choices.length > 1 ? (
            <div className="space-y-2" role="radiogroup" aria-label="Authentication method">
              <Label>Authentication method</Label>
              {choices.map((candidate) => (
                <AuthMethodDetails
                  key={candidate.id}
                  method={candidate}
                  selected={candidate.template === template}
                  onSelect={oauth.waiting ? undefined : selectMethod}
                />
              ))}
            </div>
          ) : null}

          {method === undefined ? (
            <ErrorNotice
              title="Authentication unavailable"
              step="Selecting an authentication method"
              error={new Error("This integration has no usable authentication option.")}
            />
          ) : method.kind === "oauth" ? (
            oauth.fields
          ) : namesHeaders(method) ? (
            <HeaderFields headers={headers} onChange={setHeaders} />
          ) : (
            <CredentialField method={method} value={credential} onChange={setCredential} />
          )}

          {otherWays.length === 0 ? null : (
            <div className="flex flex-wrap gap-x-4">
              {otherWays.map((other) => (
                <Button
                  key={other.template}
                  variant="link"
                  size="sm"
                  className="h-auto px-0"
                  onClick={() => selectMethod(other.template)}
                  disabled={oauth.waiting || connect.isPending}
                >
                  {other.label}
                </Button>
              ))}
            </div>
          )}

          {connect.error === null ? null : (
            <ErrorNotice
              title="Connection failed"
              step="Saving the credential and verifying the endpoint"
              error={connect.error}
              onRetry={() => {
                if (method !== undefined) connect.mutate(method)
              }}
            />
          )}
        </div>
      )}

      <DialogFooter>
        {connected ? (
          onDone === undefined ? null : (
            <Button onClick={onDone}>Done</Button>
          )
        ) : method?.kind === "oauth" ? (
          oauth.authorizeButton
        ) : (
          <Button
            onClick={() => {
              if (method !== undefined) connect.mutate(method)
            }}
            disabled={
              connect.isPending ||
              method === undefined ||
              (method.kind !== "none" && connection.length === 0) ||
              (method.kind !== "none" && !credentialComplete)
            }
          >
            {connect.isPending ? "Saving and verifying…" : "Connect and verify"}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

function CredentialField({
  method,
  value,
  onChange
}: {
  readonly method: AuthMethod
  readonly value: string
  readonly onChange: (value: string) => void
}) {
  if (method.kind === "none") {
    return (
      <Alert>
        <Check />
        <AlertTitle>No credential required</AlertTitle>
        <AlertDescription>The gateway will verify the endpoint and create an addressable connection.</AlertDescription>
      </Alert>
    )
  }
  const label = credentialLabel(method)
  return (
    <div className="space-y-1.5 rounded-lg border p-3">
      <Label htmlFor="credential">{label}</Label>
      <Input
        id="credential"
        type="password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Paste it here"
      />
    </div>
  )
}

function HeaderFields({
  headers,
  onChange
}: {
  readonly headers: ReadonlyArray<HeaderEntry>
  readonly onChange: (headers: ReadonlyArray<HeaderEntry>) => void
}) {
  const change = (position: number, changed: Partial<HeaderEntry>) =>
    onChange(headers.map((header, index) => (index === position ? { ...header, ...changed } : header)))
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <Label>Headers</Label>
      {headers.map((header, index) => (
        <div key={index} className="flex gap-2">
          <Input
            aria-label={`Header ${index + 1} name`}
            value={header.name}
            onChange={(event) => change(index, { name: event.target.value })}
            placeholder="X-API-Key"
            className="font-mono"
          />
          <Input
            aria-label={`Header ${index + 1} value`}
            type="password"
            value={header.value}
            onChange={(event) => change(index, { value: event.target.value })}
            placeholder="Value"
          />
          {headers.length === 1 ? null : (
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Remove header ${index + 1}`}
              onClick={() => onChange(headers.filter((_, position) => position !== index))}
            >
              <X />
            </Button>
          )}
        </div>
      ))}
      <Button variant="outline" size="sm" onClick={() => onChange([...headers, { name: "", value: "" }])}>
        <Plus />
        Add header
      </Button>
      <p className="text-muted-foreground text-xs">
        Sent with every request, exactly as entered. The provider&apos;s documentation names them.
      </p>
    </div>
  )
}

type OAuthFailure = { readonly title: string; readonly step: string; readonly error: Error }

function useOAuthConnect(integration: IntegrationOverview, account: AccountChoice, method: AuthMethod | undefined) {
  const { data: callbackUrl } = useOAuthCallbackUrl()
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  const [replaceSavedClient, setReplaceSavedClient] = useState(false)
  const [popupBlocked, setPopupBlocked] = useState(false)
  const savedClientId = integration.savedOAuthClients.find((saved) => saved.template === method?.template)?.clientId
  const enteringClient = savedClientId === undefined || replaceSavedClient

  const start = useMutation({
    mutationFn: (method: AuthMethod) =>
      gateway.startOAuth({
        integration: integration.slug,
        connection: account.name,
        shared: account.shared,
        template: method.template,
        ...whenPresent("clientId", enteringClient ? clientId.trim() || undefined : undefined),
        ...whenPresent("clientSecret", enteringClient ? clientSecret || undefined : undefined)
      }),
    onSuccess: (started) => {
      if (started.state.status === "needs-client") setReplaceSavedClient(true)
      if (started.state.status !== "pending") return
      // `noopener` would make `window.open` answer null even when the tab opened.
      const opened = window.open(started.state.authorizationUrl, "_blank")
      if (opened !== null) opened.opener = null
      setPopupBlocked(opened === null)
    }
  })
  const session = useOAuthSession(start.data?.state.status === "pending" ? start.data.id : undefined)
  const state = session.data?.state ?? start.data?.state
  const waiting = state?.status === "pending"

  const failure = ((): OAuthFailure | undefined => {
    if (start.error !== null)
      return { title: "OAuth could not start", step: "Preparing authorization with the gateway", error: start.error }
    const step =
      session.data === undefined
        ? "Preparing authorization with the provider"
        : "Provider authorization and token exchange"
    if (state?.status === "failed")
      return { title: "OAuth authorization has a problem", step, error: state.error ?? new Error(state.message) }
    if (state?.status === "needs-client")
      return { title: "OAuth authorization has a problem", step, error: new Error(needsClientMessage) }
    if (session.error !== null)
      return {
        title: "OAuth authorization has a problem",
        step: "Checking OAuth status with the gateway",
        error: session.error
      }
    if (waiting && popupBlocked) {
      return {
        title: "OAuth authorization has a problem",
        step: "Opening the provider authorization page",
        error: new Error("The browser blocked the new tab. Open the authorization link below to continue.")
      }
    }
    return undefined
  })()

  const fields =
    method === undefined ? null : (
      <div className="space-y-3">
        <Scopes key={method.template} scopes={method.oauth?.scopes ?? []} />
        {method.oauth?.supportsDynamicRegistration === true && !replaceSavedClient ? null : enteringClient ? (
          <div className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
            <OAuthSetupPanel method={method} callbackUrl={callbackUrl} />
            <OAuthClientFields
              idPrefix="oauth"
              clientId={clientId}
              clientSecret={clientSecret}
              onClientIdChange={setClientId}
              onClientSecretChange={setClientSecret}
              disabled={waiting}
            />
            {savedClientId === undefined ? null : (
              <Button
                variant="link"
                size="sm"
                className="w-fit px-0 sm:col-span-2"
                onClick={() => setReplaceSavedClient(false)}
                disabled={waiting}
              >
                Keep the saved client
              </Button>
            )}
          </div>
        ) : (
          <Alert>
            <KeyRound />
            <AlertTitle>Using saved OAuth client</AlertTitle>
            <AlertDescription className="space-y-1">
              <p className="break-all font-mono text-xs">{savedClientId}</p>
              <Button
                variant="link"
                size="sm"
                className="h-auto px-0"
                onClick={() => setReplaceSavedClient(true)}
                disabled={waiting}
              >
                Use a different client
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {state?.status === "pending" ? (
          <AwaitingAuthorization
            description="Complete the provider page. The dashboard is checking the gateway for the result."
            authorizationUrl={state.authorizationUrl}
          />
        ) : null}
        {failure === undefined ? null : <ErrorNotice {...failure} />}
      </div>
    )

  const authorize = () => {
    if (method !== undefined) start.mutate(method)
  }

  return {
    fields,
    authorizeButton: (
      <Button onClick={authorize} disabled={start.isPending || waiting || account.name.length === 0}>
        {waiting ? "Waiting for sign-in…" : start.isPending ? "Preparing sign-in…" : `Sign in with ${integration.name}`}
      </Button>
    ),
    waiting,
    connected: state?.status === "connected",
    start: authorize,
    reset: () => {
      start.reset()
      setClientId("")
      setClientSecret("")
      setReplaceSavedClient(false)
      setPopupBlocked(false)
    }
  }
}
