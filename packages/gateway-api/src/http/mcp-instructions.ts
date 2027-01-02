import { aliasForConnection, onlyAccount, summarize } from "@integragents/contracts"
import type { ConnectionRef, Integration, Profile } from "@integragents/contracts"
import { isConnected } from "./resources.ts"
import type { HeldAccount } from "./resources.ts"

const naming =
  "Calls external services through a gateway that holds their credentials; none ever reaches you. Tools are named " +
  "`<service>__<account>__<tool>`, or `<service>__<tool>` for a service with only one account."

const sharing =
  "A name that starts with `shared__` uses an account everybody on the gateway shares rather than your user's own."

const connecting =
  "When a task needs a service you have no tool for, find it with `search_services` and connect it with " +
  "`connect_service`: your user signs in, and its tools become yours."

const commandLine =
  "If you have a shell, `i` calls the same tools from it: use it to send a local file to a tool, save a file a tool " +
  "returns, or chain and repeat calls. `set_up_cli` installs it and logs it in, without your user."

export const mayConnect = (profile: Profile): boolean => profile.capabilities.includes("provision_connections")

/** An MCP server's instructions are written for the agent; an OpenAPI document's description is not, and can fill pages. */
const saidBy = ({ kind, description }: Integration): string =>
  kind === "openapi" ? summarize(description) : description.trim()

const isShared = ({ owner, name }: ConnectionRef): boolean => owner === "org" && name !== onlyAccount

/** The accounts whose tools the profile is shown: only working ones when its agent can connect the others itself. */
export const shownAccounts = (profile: Profile, accounts: ReadonlyArray<HeldAccount>): ReadonlyArray<HeldAccount> =>
  mayConnect(profile) ? accounts.filter(isConnected) : accounts

const signInsNeeded = (
  accounts: ReadonlyArray<HeldAccount>,
  integrations: ReadonlyArray<Integration>
): ReadonlyArray<string> => {
  const names = new Map(integrations.map(({ slug, name }) => [slug, name]))
  const lines = accounts
    .filter((entry) => !isConnected(entry))
    .map(({ held, account }) => {
      const why = account?.error ?? "Your user has not signed in to it yet"
      return `- ${names.get(held.integration) ?? held.integration} (service \`${held.integration}\`, account \`${held.name}\`): ${why}.`
    })
  return lines.length === 0
    ? []
    : [
        "# Waiting for a sign-in\n\nThese offer no tools until your user signs in. When a task needs one, tell your " +
          `user why and connect it with \`connect_service\`.\n\n${lines.join("\n")}`
      ]
}

/**
 * What an MCP client is told about this server: how its tools are named, for
 * each connected service the instructions its own server gave, once however
 * many accounts it has, which accounts wait for their user, and the `i` command.
 */
export const instructionsFor = (
  profile: Profile,
  accounts: ReadonlyArray<HeldAccount>,
  integrations: ReadonlyArray<Integration>,
  offersCli: boolean
): string => {
  const connections = shownAccounts(profile, accounts).map(({ held }) => held)
  const services = Map.groupBy(connections, (connection) => connection.integration)
  const described = integrations.flatMap((integration) => {
    const held = services.get(integration.slug)
    const said = saidBy(integration)
    if (held === undefined || said.length === 0) return []
    const names = held.map((account) => `\`${aliasForConnection(account)}__*\``).join(", ")
    return [`# ${integration.name}\n\nTools: ${names}\n\n${said}`]
  })
  return [
    [naming, ...(connections.some(isShared) ? [sharing] : [])].join(" "),
    ...(mayConnect(profile) ? [connecting, ...signInsNeeded(accounts, integrations)] : []),
    ...(offersCli ? [commandLine] : []),
    ...described
  ].join("\n\n")
}
