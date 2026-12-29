import {
  aliasForConnection,
  connectionOwner,
  connectionSubject,
  integrationHost,
  onlyAccount,
  profileConnectionRef
} from "@integragents/contracts"

import { IntegrationIcon } from "@/components/integrations/integration-icon"
import { Badge } from "@/components/ui/badge"
import type { ConnectionRef, IntegrationOverview } from "@integragents/contracts"
import { useOwnOwner } from "@/lib/queries"
import { cn } from "@/lib/utils"

/** Whose account it is, unless it belongs to the person looking. */
const useOwnerLabel = (connection: ConnectionRef | null): string | undefined => {
  const ownOwner = useOwnOwner()
  if (connection === null || connectionOwner(connection) === ownOwner) return undefined
  return connection.owner === "org" ? "Shared" : connectionSubject(connection)
}

export function connectionForAlias(
  alias: string | null,
  integrations: ReadonlyArray<IntegrationOverview>
): ConnectionRef | null {
  if (alias === null) return null
  for (const integration of integrations) {
    for (const connection of integration.connections) {
      const ref = profileConnectionRef(connection.owner, connection.integration, connection.name)
      if (aliasForConnection(ref) === alias) return ref
    }
  }
  return null
}

export function ConnectionIdentity({
  connection,
  className
}: {
  readonly connection: ConnectionRef
  readonly className?: string
}) {
  const owner = useOwnerLabel(connection)
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      <span className="truncate">{connection.name === onlyAccount ? "Default connection" : connection.name}</span>
      {owner === undefined ? null : (
        <Badge variant="outline" className="shrink-0 text-[10px]">
          {owner}
        </Badge>
      )}
    </span>
  )
}

export function ToolIdentity({
  connection,
  alias,
  tool,
  integrations,
  className
}: {
  readonly connection: ConnectionRef | null
  readonly alias: string | null
  readonly tool: string | null
  readonly integrations: ReadonlyArray<IntegrationOverview>
  readonly className?: string
}) {
  const resolved = connection ?? connectionForAlias(alias, integrations)
  const integration = integrations.find((entry) => entry.slug === resolved?.integration)
  const owner = useOwnerLabel(resolved)
  const account =
    resolved === null
      ? (alias ?? "Connection unavailable")
      : [integration?.name ?? resolved.integration, resolved.name === onlyAccount ? undefined : resolved.name, owner]
          .filter((part) => part !== undefined)
          .join(" · ")
  return (
    <span className={cn("flex min-w-0 items-center gap-3", className)}>
      <IntegrationIcon
        host={resolved === null ? undefined : integrationHost(integration ?? { slug: resolved.integration })}
        size={28}
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="break-all font-mono text-sm leading-snug font-medium">{tool ?? "Unknown tool"}</span>
        <span className="text-muted-foreground text-xs break-words">{account}</span>
      </span>
    </span>
  )
}
