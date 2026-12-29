import { useState } from "react"
import type { ReactNode } from "react"
import { Link } from "react-router"
import type { OAuthConsentDecision, ProfileId } from "@integragents/contracts"

import type { OAuthConsent } from "@/lib/gateway"
import { decideDeviceConsent, decideOAuthConsent, getDeviceConsent, getOAuthConsent } from "@/lib/gateway"
import { useMutation, useQuery } from "@/lib/queries"
import { AuthPage } from "@/components/auth-page"
import { ErrorNotice } from "@/components/error-notice"
import { IntegrationIcon } from "@/components/integrations/integration-icon"
import { Logo } from "@/components/logo"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"

/** The site an app answers for: the one that publishes its document, or else the one it sends people back to. */
const applicationHost = ({ application, request }: OAuthConsent): string | undefined =>
  application.kind === "cimd"
    ? URL.parse(application.clientIdentifier)?.hostname
    : request.redirect?.local === false
      ? request.redirect.hostname
      : undefined

function ConnectingMark({ host }: { readonly host: string | undefined }) {
  return (
    <div className="flex items-center gap-3">
      <span className="bg-card flex size-14 items-center justify-center rounded-2xl border">
        <IntegrationIcon host={host} size={30} />
      </span>
      <span className="bg-border h-px w-6" />
      <span className="bg-card flex size-14 items-center justify-center rounded-2xl border">
        <Logo className="size-7" />
      </span>
    </div>
  )
}

function ConsentForm({
  view,
  error,
  busy,
  notice,
  onDecide
}: {
  readonly view: OAuthConsent
  readonly error: Error | null
  readonly busy: boolean
  readonly notice?: ReactNode
  readonly onDecide: (decision: OAuthConsentDecision) => void
}) {
  const [chosenProfileId, setProfileId] = useState<ProfileId | undefined>()
  const ordinary = view.profiles.find((profile) => !profile.capabilities.includes("administer_gateway"))
  const profileId = chosenProfileId ?? (ordinary ?? view.profiles[0])?.id
  const redirect = view.request.redirect

  return (
    <AuthPage
      mark={<ConnectingMark host={applicationHost(view)} />}
      title={`Connect ${view.application.name} to Integrations`}
      subtitle={redirect === undefined || redirect.local ? undefined : redirect.hostname}
    >
      <div className="space-y-4">
        {notice}
        {profileId === undefined ? (
          <Button className="h-11 w-full" render={<Link to="/profiles" />}>
            Create a profile
          </Button>
        ) : (
          <>
            <div className="grid gap-2">
              <Label>Profile</Label>
              <Select
                aria-label="Profile"
                className="w-full px-3 data-[size=default]:h-11"
                value={profileId}
                onValueChange={(value) => setProfileId(view.profiles.find((profile) => profile.id === value)?.id)}
                items={view.profiles.map((profile) => ({
                  value: profile.id,
                  label: profile.capabilities.includes("administer_gateway") ? `${profile.name} (admin)` : profile.name
                }))}
              />
            </div>
            <Button
              className="h-11 w-full"
              disabled={busy}
              onClick={() => onDecide({ decision: "approve", profileId })}
            >
              {busy ? "Connecting…" : "Connect"}
            </Button>
          </>
        )}
        <Button
          variant="ghost"
          className="text-muted-foreground h-11 w-full"
          disabled={busy}
          onClick={() => onDecide({ decision: "deny" })}
        >
          Cancel
        </Button>
        {error === null ? null : <ErrorNotice title="Could not connect" error={error} />}
      </div>
    </AuthPage>
  )
}

export function OAuthConsentRoute() {
  const requestId = new URLSearchParams(window.location.search).get("request") ?? ""
  const consent = useQuery({
    queryKey: ["oauth-consent", requestId],
    queryFn: () => getOAuthConsent(requestId),
    refetchOnWindowFocus: false
  })
  const decide = useMutation({
    mutationFn: (decision: OAuthConsentDecision) => decideOAuthConsent(requestId, decision),
    onSuccess: (redirect) => window.location.assign(redirect)
  })

  if (consent.data !== undefined) {
    return (
      <ConsentForm
        view={consent.data}
        error={decide.error}
        busy={decide.isPending || decide.isSuccess}
        onDecide={decide.mutate}
      />
    )
  }
  if (consent.error !== null) {
    return (
      <AuthPage title="Start again from your app">
        <ErrorNotice title="This request is not open" error={consent.error} />
      </AuthPage>
    )
  }
  return (
    <AuthPage title={<Skeleton className="h-7 w-56" />}>
      <div className="space-y-4" aria-hidden>
        <Skeleton className="h-11 w-full" />
        <Skeleton className="h-11 w-full" />
      </div>
    </AuthPage>
  )
}

/**
 * Where a person confirms the code a device without a browser, such as `i`
 * in an agent's sandbox, showed them. The device then holds a token for the
 * profile chosen here; the person never hands it a key.
 */
export function OAuthDeviceRoute() {
  const [typed, setTyped] = useState(() => new URLSearchParams(window.location.search).get("user_code") ?? "")
  const [code, setCode] = useState(typed)
  const consent = useQuery({
    queryKey: ["oauth-device", code],
    queryFn: () => getDeviceConsent(code),
    enabled: code !== "",
    refetchOnWindowFocus: false,
    retry: false
  })
  const decide = useMutation({
    mutationFn: (decision: OAuthConsentDecision) => decideDeviceConsent(code, decision)
  })

  if (decide.isSuccess) {
    return (
      <AuthPage
        title={decide.data ? `${consent.data?.application.name ?? "Device"} is connected` : "Not connected"}
        subtitle="You can close this tab."
      />
    )
  }

  if (consent.data !== undefined && consent.error === null) {
    return (
      <ConsentForm
        view={consent.data}
        error={decide.error}
        busy={decide.isPending}
        notice={
          <div className="text-center">
            <p className="font-mono text-2xl tracking-widest">{code.toUpperCase()}</p>
            <p className="text-muted-foreground mt-1.5 text-sm">Your terminal should show this code.</p>
          </div>
        }
        onDecide={decide.mutate}
      />
    )
  }

  return (
    <AuthPage title="Enter the code from your terminal">
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          const entered = typed.trim()
          if (entered === code) void consent.refetch()
          else setCode(entered)
        }}
      >
        <Input
          aria-label="Code"
          autoFocus
          autoComplete="off"
          placeholder="BCDF-GHJK"
          className="h-12 text-center font-mono text-lg uppercase tracking-widest md:text-lg"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
        <Button type="submit" className="h-11 w-full" disabled={typed.trim() === "" || consent.isFetching}>
          {consent.isFetching ? "Checking…" : "Continue"}
        </Button>
        {consent.error === null ? null : (
          <ErrorNotice title="That code is not waiting for approval" error={consent.error} />
        )}
      </form>
    </AuthPage>
  )
}
