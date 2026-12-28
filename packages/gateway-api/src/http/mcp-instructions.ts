import { aliasForConnection, summarize } from "@integragents/contracts"
import type { ConnectionRef, Integration, Profile } from "@integragents/contracts"

const naming =
  "Calls external services through a gateway that holds their credentials; none ever reaches you. Tools are named " +
  "`<service>__<account>__<tool>`, or `<service>__<tool>` for a service with only one account. A name that starts " +
  "with `shared__` uses an account everybody on the gateway shares rather than your user's own."

const connecting =
  "When a task needs a service you have no tool for, find it with `search_services` and connect it with " +
  "`connect_service`: your user signs in, and its tools become yours."

export const mayConnect = (profile: Profile): boolean => profile.capabilities.includes("provision_connections")

/** An MCP server's instructions are written for the agent; an OpenAPI document's description is not, and can fill pages. */
const saidBy = ({ kind, description }: Integration): string =>
  kind === "openapi" ? summarize(description) : description.trim()

/**
 * What an MCP client is told about this server: how its tools are named, and
 * for each connected service the instructions its own server gave, once
 * however many accounts it has.
 */
export const instructionsFor = (
  profile: Profile,
  connections: ReadonlyArray<ConnectionRef>,
  integrations: ReadonlyArray<Integration>
): string => {
  const services = Map.groupBy(connections, (connection) => connection.integration)
  const described = integrations.flatMap((integration) => {
    const accounts = services.get(integration.slug)
    const said = saidBy(integration)
    if (accounts === undefined || said.length === 0) return []
    const names = accounts.map((account) => `\`${aliasForConnection(account)}__*\``).join(", ")
    return [`# ${integration.name}\n\nTools: ${names}\n\n${said}`]
  })
  return [naming, ...(mayConnect(profile) ? [connecting] : []), ...described].join("\n\n")
}
