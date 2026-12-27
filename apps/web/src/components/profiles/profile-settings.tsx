import { useState } from "react"
import { Link } from "react-router"
import { toast } from "sonner"
import { Option, Schema } from "effect"
import {
  ApprovalGroupWindowMinutes,
  ApprovalMethod,
  McpSurface,
  type ApprovalDestinationId,
  ProfileCapability,
  type Profile
} from "@integragents/contracts"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import * as gateway from "@/lib/gateway"
import {
  keys,
  useApprovalDestinations,
  useInvalidate,
  useMutation,
  useProfileApprovalDestinations
} from "@/lib/queries"
import { toastError } from "@/lib/errors"
import { ErrorNotice } from "@/components/error-notice"

const decodeGroupWindow = (text: string): ApprovalGroupWindowMinutes | undefined =>
  text.trim() === ""
    ? undefined
    : Schema.decodeUnknownOption(ApprovalGroupWindowMinutes)(Number(text)).pipe(Option.getOrUndefined)

const mcpSurfaceOptions: ReadonlyArray<{
  readonly value: McpSurface
  readonly label: string
  readonly description: string
}> = [
  {
    value: "tools",
    label: "Every tool in the app's list",
    description:
      "Right for apps that search their own tools or write code against them, such as Claude Code, Codex and OpenCode."
  },
  {
    value: "discovery",
    label: "Through the gateway's search",
    description:
      "The app sees four tools to search, describe and call the rest. For apps that load every tool into the conversation, when this profile has many."
  }
]

const approvalMethodOptions: ReadonlyArray<{
  readonly value: ApprovalMethod
  readonly label: string
  readonly description: string
}> = [
  {
    value: "elicitation",
    label: "Ask in the app",
    description:
      "MCP apps that support it ask you right in the conversation; anyone holding this profile's credential can answer. Other callers get an approval link."
  },
  {
    value: "link",
    label: "Approval link",
    description: "Calls that ask return a link to approve them in the dashboard."
  },
  {
    value: "none",
    label: "Dashboard only",
    description: "Calls that ask carry no link; approve them from Approvals or a notification."
  }
]

function Toggle({
  label,
  description,
  checked,
  disabled,
  onChange
}: {
  readonly label: string
  readonly description: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly onChange: (checked: boolean) => void
}) {
  return (
    <label className="flex items-start gap-3">
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} />
      <span className="text-sm">
        {label}
        <span className="text-muted-foreground block text-xs">{description}</span>
      </span>
    </label>
  )
}

function Setting({
  title,
  description,
  children
}: {
  readonly title: string
  readonly description?: React.ReactNode
  readonly children: React.ReactNode
}) {
  return (
    <div className="grid gap-2 border-b py-4 last:border-b-0 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)] sm:gap-6">
      <div className="space-y-1">
        <p className="text-sm font-medium">{title}</p>
        {description === undefined ? null : <p className="text-muted-foreground text-xs">{description}</p>}
      </div>
      <div className="min-w-0 space-y-2">{children}</div>
    </div>
  )
}

export function ProfileSettings({ profile }: { readonly profile: Profile }) {
  const destinations = useApprovalDestinations()
  const assigned = useProfileApprovalDestinations(profile.id)
  const failed = assigned.error ?? destinations.error
  if (failed !== null) {
    return (
      <ErrorNotice
        title="Could not load this profile's settings"
        error={failed}
        onRetry={() => {
          void assigned.refetch()
          void destinations.refetch()
        }}
      />
    )
  }
  if (assigned.isPending || destinations.isPending) return null
  return (
    <SettingsForm
      key={profile.id}
      profile={profile}
      destinations={destinations.data ?? []}
      assigned={assigned.data ?? []}
    />
  )
}

/** What a person changed and has not saved; everything else shows what the gateway holds now. */
type Edits = {
  readonly capabilities: ReadonlyMap<ProfileCapability, boolean>
  readonly destinations: ReadonlyMap<ApprovalDestinationId, boolean>
  readonly approvalMethod?: ApprovalMethod
  readonly mcpSurface?: McpSurface
  readonly groupWindow?: string
  readonly includeNewTools?: boolean
}

const noEdits: Edits = { capabilities: new Map(), destinations: new Map() }

const withEdits = <A,>(stored: ReadonlyArray<A>, edits: ReadonlyMap<A, boolean>): ReadonlySet<A> =>
  new Set([...stored, ...edits.keys()].filter((entry) => edits.get(entry) ?? true))

function SettingsForm({
  profile,
  destinations,
  assigned
}: {
  readonly profile: Profile
  readonly destinations: ReadonlyArray<{
    readonly id: ApprovalDestinationId
    readonly name: string
    readonly url: string
  }>
  readonly assigned: ReadonlyArray<ApprovalDestinationId>
}) {
  const invalidate = useInvalidate()
  const [edits, setEdits] = useState(noEdits)
  const edit = (change: Partial<Edits>) => setEdits((current) => ({ ...current, ...change }))
  const capabilities = withEdits(profile.capabilities, edits.capabilities)
  const approvalMethod = edits.approvalMethod ?? profile.approvalMethod
  const mcpSurface = edits.mcpSurface ?? profile.mcpSurface
  const groupWindow = edits.groupWindow ?? String(profile.approvalGroupWindowMinutes)
  const includeNewTools = edits.includeNewTools ?? profile.includeNewTools
  const destinationIds = withEdits(assigned, edits.destinations)
  const groupWindowMinutes = decodeGroupWindow(groupWindow)
  const disabled = profile.revokedAt !== null

  const setCapability = (capability: ProfileCapability, held: boolean) =>
    edit({ capabilities: new Map(edits.capabilities).set(capability, held) })

  const save = useMutation({
    mutationFn: async () => {
      await gateway.updateProfileSettings(profile.id, {
        capabilities: ProfileCapability.literals.filter((value) => capabilities.has(value)),
        approvalMethod,
        mcpSurface,
        approvalGroupWindowMinutes: groupWindowMinutes ?? profile.approvalGroupWindowMinutes,
        includeNewTools
      })
      if (edits.destinations.size > 0) {
        await gateway.replaceProfileApprovalDestinations(profile.id, [...destinationIds])
      }
    },
    onSuccess: async () => {
      await invalidate(keys.profiles)
      setEdits((current) => (current === edits ? noEdits : current))
      toast.success("Settings saved")
    },
    onError: (error: Error) => toastError("Could not save settings", error)
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>Settings</CardTitle>
        <CardDescription>Shared by every app that uses this profile.</CardDescription>
      </CardHeader>
      <CardContent>
        <Setting title="New services" description="How this profile gets tools it does not have yet.">
          <Toggle
            label="Agents can connect services"
            description="An agent that lacks a service finds it and asks you to sign in. What it connects joins this profile: tools that only read run directly, the rest ask."
            checked={capabilities.has("provision_connections")}
            disabled={disabled}
            onChange={(checked) => setCapability("provision_connections", checked)}
          />
          <Toggle
            label="Also take services connected elsewhere"
            description="Turns on what you or another profile connects later, with the same defaults."
            checked={includeNewTools}
            disabled={disabled}
            onChange={(checked) => edit({ includeNewTools: checked })}
          />
        </Setting>
        <Setting title="Finding tools" description="What an MCP app sees when it connects.">
          <Select
            className="w-full sm:w-72"
            value={mcpSurface}
            onValueChange={(next) => {
              if (next !== null) edit({ mcpSurface: Schema.decodeUnknownSync(McpSurface)(next) })
            }}
            items={mcpSurfaceOptions}
            disabled={disabled}
          />
          <p className="text-muted-foreground text-xs">
            {mcpSurfaceOptions.find((option) => option.value === mcpSurface)?.description}
          </p>
        </Setting>
        <Setting title="Approvals" description="How a call that asks reaches you.">
          <Select
            className="w-full sm:w-72"
            value={approvalMethod}
            onValueChange={(next) => {
              if (next !== null) edit({ approvalMethod: Schema.decodeUnknownSync(ApprovalMethod)(next) })
            }}
            items={approvalMethodOptions}
            disabled={disabled}
          />
          <p className="text-muted-foreground text-xs">
            {approvalMethodOptions.find((option) => option.value === approvalMethod)?.description}
          </p>
          <div className="flex items-center gap-2 pt-1">
            <Label htmlFor="settings-group-window" className="font-normal">
              Group calls to the same tool within
            </Label>
            <Input
              id="settings-group-window"
              className="w-20"
              type="number"
              inputMode="numeric"
              min={0}
              max={1440}
              value={groupWindow}
              onChange={(event) => edit({ groupWindow: event.target.value })}
              aria-invalid={groupWindowMinutes === undefined}
              disabled={disabled}
            />
            <span className="text-sm">minutes</span>
          </div>
          <p className="text-muted-foreground text-xs">
            Grouped calls are decided together and notify once. 0 keeps every call separate.
          </p>
        </Setting>
        <Setting
          title="Notifications"
          description={
            <>
              Webhooks told about every call that asks.{" "}
              <Link to="/settings" className="underline">
                Manage destinations
              </Link>
            </>
          }
        >
          {destinations.length === 0 ? (
            <p className="text-muted-foreground text-sm">No destinations yet.</p>
          ) : (
            destinations.map((destination) => (
              <label key={destination.id} className="flex items-center gap-3">
                <Switch
                  checked={destinationIds.has(destination.id)}
                  disabled={disabled}
                  onCheckedChange={(checked) =>
                    edit({ destinations: new Map(edits.destinations).set(destination.id, checked) })
                  }
                />
                <span className="min-w-0 text-sm">
                  {destination.name}
                  <span className="text-muted-foreground block truncate text-xs">{destination.url}</span>
                </span>
              </label>
            ))
          )}
        </Setting>
        <Setting title="Administration" description="Beyond calling tools.">
          <Toggle
            label="Administer the gateway"
            description="Its apps may manage profiles, keys, approvals, and the activity log over the HTTP API and ii, never over MCP."
            checked={capabilities.has("administer_gateway")}
            disabled={disabled}
            onChange={(checked) => setCapability("administer_gateway", checked)}
          />
        </Setting>
      </CardContent>
      <CardFooter className="justify-end">
        <Button onClick={() => save.mutate()} disabled={disabled || save.isPending || groupWindowMinutes === undefined}>
          {save.isPending ? "Saving…" : "Save settings"}
        </Button>
      </CardFooter>
    </Card>
  )
}
