import { summarize } from "@integragents/contracts"
import type { Integration, Profile } from "@integragents/contracts"
import type { EffectiveTool } from "@integragents/gateway-core"

/** An upstream server's own instructions are passed on, up to this much of each. */
const upstreamInstructionsLimit = 2_000

const clipped = (text: string): string =>
  text.length <= upstreamInstructionsLimit ? text : `${text.slice(0, upstreamInstructionsLimit)}…`

interface Connected {
  readonly alias: string
  readonly name: string
  readonly description: string
}

const connecting =
  "When a task needs a service you have no tool for, find it with `search_services` and connect it with " +
  "`connect_service`: your user signs in, and its tools become yours."

export const mayConnect = (profile: Profile): boolean => profile.capabilities.includes("provision_connections")

/** Some hosts repeat a server's instructions on each of its tools, and here every tool is one. */
const beside = (profile: Profile, connected: ReadonlyArray<Connected>): string =>
  [
    "Calls external services through a gateway that holds their credentials. Tools are named `<connection alias>__<tool>`.",
    ...(mayConnect(profile) ? [connecting] : []),
    ...connected.flatMap(({ alias, description }) =>
      description.length === 0 ? [] : [`${alias}: ${summarize(description)}`]
    )
  ].join("\n")

const guide = (profile: Profile, connected: ReadonlyArray<Connected>): string =>
  [
    `This is the integrations gateway, calling external services for the profile "${profile.name}". ` +
      "It holds every credential; none ever reaches you.",
    "Find a tool with `search_tools`, read its arguments and result with `describe_tools`, and call it with " +
      "`call_tool`. A call that comes back pending waits for a human; `check_approval` holds until they decide.",
    ...(mayConnect(profile) ? [connecting] : []),
    "A tool's result arrives as structured content, ready to pass to the next call. Files and media arrive " +
      "inline or as resource links you read with resources/read.",
    ...(connected.length === 0 ? [] : ["# Connected integrations"]),
    ...connected.map(({ alias, name, description }) => {
      const heading = `## ${name} (${alias})`
      return description.length === 0 ? heading : `${heading}\n${clipped(description)}`
    })
  ].join("\n\n")

/**
 * What an MCP client is told about this server: how its tools are reached, and
 * each connected integration with the instructions its own server gave.
 */
export const instructionsFor = (
  profile: Profile,
  effective: ReadonlyArray<EffectiveTool>,
  integrations: ReadonlyArray<Integration>
): string => {
  const described = new Map(integrations.map((integration) => [integration.slug, integration]))
  const connections = new Map(effective.map((tool) => [tool.alias, tool.connection]))
  const connected = [...connections].map(([alias, connection]) => {
    const integration = described.get(connection.integration)
    return {
      alias,
      name: integration?.name ?? connection.integration,
      description: integration?.description.trim() ?? ""
    }
  })
  return profile.mcpSurface === "tools" ? beside(profile, connected) : guide(profile, connected)
}
