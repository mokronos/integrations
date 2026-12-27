import { Option, Schema } from "effect"
import { ConnectionName, IntegrationSlug, ConnectionOwner, ToolName } from "./vocabulary.ts"

export const ToolAddress = Schema.String.check(Schema.isPattern(/^tools\.[^.]+\.(org|user:[^.]+)\.[^.]+\..+$/)).pipe(
  Schema.brand("ToolAddress")
)
export type ToolAddress = typeof ToolAddress.Type

export const ConnectionAddress = Schema.String.check(Schema.isPattern(/^tools\.[^.]+\.(org|user:[^.]+)\.[^.]+$/)).pipe(
  Schema.brand("ConnectionAddress")
)
export type ConnectionAddress = typeof ConnectionAddress.Type

export interface ParsedToolAddress {
  readonly integration: IntegrationSlug
  readonly owner: ConnectionOwner
  readonly connection: ConnectionName
  readonly tool: ToolName
}

const decodeParts = Schema.decodeUnknownOption(
  Schema.Struct({
    integration: IntegrationSlug,
    owner: ConnectionOwner,
    connection: ConnectionName,
    tool: ToolName
  })
)

export const parseToolAddress = (address: string): Option.Option<ParsedToolAddress> => {
  const segments = address.split(".")
  const [prefix, integration, owner, connection] = segments
  if (prefix !== "tools" || segments.length < 5) return Option.none()
  if (integration === undefined || owner === undefined || connection === undefined) {
    return Option.none()
  }
  return decodeParts({
    integration,
    owner,
    connection,
    tool: segments.slice(4).join(".")
  })
}

export const toolAddress = (parts: ParsedToolAddress): ToolAddress =>
  ToolAddress.make(`tools.${parts.integration}.${parts.owner}.${parts.connection}.${parts.tool}`)

export const connectionAddress = (parts: {
  readonly owner: ConnectionOwner
  readonly integration: IntegrationSlug
  readonly connection: ConnectionName
}): ConnectionAddress => ConnectionAddress.make(`tools.${parts.integration}.${parts.owner}.${parts.connection}`)

const frontDoorLabels = new Set(["mcp", "api", "www", "tools"])

export const serviceLabel = (hostname: string): string => {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host
  const labels = host.split(".")
  if (labels.length < 2) return host
  const named = labels.slice(0, -1)
  const specific = named.filter((label) => !frontDoorLabels.has(label))
  return specific[0] ?? named[0] ?? host
}

export const serviceName = (hostname: string): string => {
  const label = serviceLabel(hostname)
  return label.charAt(0).toUpperCase() + label.slice(1)
}

export const slugify = (value: string): Option.Option<IntegrationSlug> =>
  Schema.decodeUnknownOption(IntegrationSlug)(
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
  )
