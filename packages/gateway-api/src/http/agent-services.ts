import { Effect, Option, Schema } from "effect"
import {
  ConnectionName,
  connectionOwner,
  IntegrationSlug,
  isDelegationTemplate,
  NotFound,
  PositiveInt,
  summarize,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { Connection, IntegrationOverview, Profile } from "@integragents/contracts"
import { Integrations, listIntegrationOverviews, searchIntegrations } from "@integragents/integrations"
import { GatewayStoreService, listEffectiveTools, OAuthFlowSessions } from "@integragents/gateway-core"
import type { EffectiveTool, OAuthSession } from "@integragents/gateway-core"
import { capture } from "./observability.ts"
import { asCallerFailure, discoverIntegration, readUntil, requireSlug, startOAuthConnection } from "./operations.ts"
import { GatewayConfig } from "./services.ts"

/**
 * How an agent gets itself a service it has no tool for: it searches, asks to
 * connect, and a person finishes in the browser. The agent never carries a
 * credential, and never gives itself a connection somebody else made.
 */

const defaultAccount = ConnectionName.make("default")

/** Listing more tools than this gives their names alone. */
const describedTools = 50

/** One tool by the name it is called with, the same one an app lists it under. */
export const qualifiedName = (tool: Pick<EffectiveTool, "alias" | "tool">): string => `${tool.alias}__${tool.tool}`

export const ToolBrief = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  needsApproval: Schema.Boolean
})

export const toolBriefs = (tools: ReadonlyArray<EffectiveTool>): ReadonlyArray<typeof ToolBrief.Type> =>
  tools.map((tool) => ({
    name: qualifiedName(tool),
    ...whenPresentMap("description", tools.length > describedTools ? undefined : tool.description, summarize),
    needsApproval: tool.decision === "require_approval"
  }))

const AccountStatus = Schema.Literals(["connected", "not_allowed", "needs_sign_in"])

export const ServiceSearch = Schema.Struct({
  /** Services this gateway already knows; one without accounts is not connected yet. */
  known: Schema.Array(
    Schema.Struct({
      service: Schema.String,
      name: Schema.String,
      description: Schema.String,
      accounts: Schema.Array(Schema.Struct({ account: Schema.String, status: AccountStatus }))
    })
  ),
  /** Services from the public registry; connect one by its `url`. */
  found: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      url: Schema.String,
      kind: Schema.Literals(["mcp", "openapi"])
    })
  ),
  registryProblem: Schema.optional(Schema.String)
})

export const wordsOf = (query: string): ReadonlyArray<string> =>
  query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1)

const describes = (integration: IntegrationOverview, words: ReadonlyArray<string>): boolean => {
  const text = `${integration.slug} ${integration.name} ${integration.displayUrl ?? ""}`.toLowerCase()
  return words.some((word) => text.includes(word))
}

const reachedBy = (tools: ReadonlyArray<EffectiveTool>, connection: Connection): boolean =>
  tools.some(
    (tool) =>
      !isDelegationTemplate(tool.connection) &&
      connectionOwner(tool.connection) === connection.owner &&
      tool.connection.integration === connection.integration &&
      tool.connection.name === connection.name
  )

export const searchServices = Effect.fn("Gateway.searchServices")(function* (
  profile: Profile,
  input: { readonly query: string; readonly limit: PositiveInt }
) {
  const store = yield* GatewayStoreService
  const config = yield* GatewayConfig
  const words = wordsOf(input.query)
  const [overviews, tools, registry] = yield* Effect.all(
    [
      capture(listIntegrationOverviews()),
      capture(listEffectiveTools(store, profile.id)),
      searchIntegrations({ q: input.query, limit: input.limit }, whenPresent("registryUrl", config.registryUrl)).pipe(
        Effect.map(({ results }) => ({ results, problem: undefined })),
        Effect.catch((failure) => Effect.succeed({ results: [], problem: failure.message }))
      )
    ],
    { concurrency: "unbounded" }
  )
  const listed = new Map(
    registry.results.flatMap((result) =>
      result.surfaces.flatMap(({ url }) => (url === undefined ? [] : [[url, result.description] as const]))
    )
  )
  const known = overviews.filter(
    (overview) => words.length === 0 || describes(overview, words) || listed.has(overview.displayUrl ?? "")
  )
  const knownUrls = new Set(overviews.map((overview) => overview.displayUrl))
  return {
    known: known.map((overview) => ({
      service: overview.slug,
      name: overview.name,
      description: summarize(overview.description || (listed.get(overview.displayUrl ?? "") ?? "")),
      accounts: overview.connections
        .filter((connection) => connection.owner === "org" || reachedBy(tools, connection))
        .map((connection) => ({
          account: connection.name,
          status:
            connection.status === "reauthorization_required"
              ? ("needs_sign_in" as const)
              : reachedBy(tools, connection)
                ? ("connected" as const)
                : ("not_allowed" as const)
        }))
    })),
    found: registry.results.flatMap((result) =>
      result.surfaces.flatMap(({ type, url }) =>
        url === undefined || knownUrls.has(url) || (type !== "mcp" && type !== "openapi")
          ? []
          : [{ name: result.name, description: summarize(result.description), url, kind: type }]
      )
    ),
    ...whenPresent("registryProblem", registry.problem)
  } satisfies typeof ServiceSearch.Type
})

export const ServiceConnection = Schema.Struct({
  status: Schema.Literals(["connected", "waiting_for_user", "declined", "failed"]),
  service: Schema.String,
  account: Schema.String,
  /** What the connection lets you call, once it is connected. */
  tools: Schema.optional(Schema.Array(ToolBrief)),
  /** Where the user finishes connecting. */
  url: Schema.optional(Schema.String),
  next: Schema.String
})
export type ServiceConnection = typeof ServiceConnection.Type

const isUrl = (service: string): boolean => /^https?:\/\//i.test(service)

/** The integration behind a service id or a URL, registered on the way when the URL is new. */
const resolveService = Effect.fn("Gateway.resolveService")(function* (profile: Profile, service: string) {
  const integrations = yield* Integrations
  if (!isUrl(service)) {
    const found = yield* capture(integrations.findIntegration(yield* requireSlug(service)))
    if (Option.isNone(found)) return yield* new NotFound({ resource: "integration", id: service })
    return found.value
  }
  const known = (yield* capture(integrations.listIntegrations())).find(({ displayUrl }) => displayUrl === service)
  if (known !== undefined) return known
  const provisioner = { tenantId: profile.tenantId, profileId: profile.id }
  return (yield* asCallerFailure(discoverIntegration(provisioner, service, {}))).integration
})

type Standing =
  /** The profile holds tools on the connection. */
  | "allowed"
  /** The connection works and has nothing to call, or its tools are still being read. */
  | "empty"
  /** The connection works, and this profile has none of its tools. */
  | "not_allowed"
  | "disconnected"

const standingOf = Effect.fn("Gateway.standingOf")(function* (
  profile: Profile,
  integration: IntegrationSlug,
  account: ConnectionName
) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const held = (yield* capture(integrations.listConnections({ integration, owner: "org" }))).find(
    (connection) => connection.name === account
  )
  if (held?.status === "reauthorization_required") return "disconnected" satisfies Standing
  const enabled = (yield* capture(store.listProfileTools(profile.id))).some(
    ({ connection }) => connection.integration === integration && connection.name === account
  )
  if (enabled) return "allowed" satisfies Standing
  if (held === undefined) return "disconnected" satisfies Standing
  const offered = yield* capture(integrations.toolSummaries({ integration, connection: account }))
  return offered.length === 0 ? ("empty" satisfies Standing) : ("not_allowed" satisfies Standing)
})

/** Where a person continues an authorization that waits for them. */
export const sessionLink = (state: OAuthSession["state"]): string | undefined =>
  state.status === "pending" ? state.authorizationUrl : state.status === "needs-client" ? state.setupUrl : undefined

/** Where a person connects a service for a profile, or lets the profile use a connection the gateway holds. */
const dashboardLinkOf = (
  origin: string | undefined,
  profile: Profile,
  integration: IntegrationSlug,
  account: ConnectionName
): string | undefined => {
  if (origin === undefined) return undefined
  const url = new URL(`/integrations/${integration}`, origin)
  url.searchParams.set("allow", profile.id)
  url.searchParams.set("account", account)
  return url.href
}

/** As long as an app's own limit on a tool call usually allows. */
const longestWaitSeconds = 50

/**
 * Connects a service for a profile, as far as it goes without a person: what
 * needs one comes back as a link. With `wait`, holds until the person is done.
 */
export const connectService = Effect.fn("Gateway.connectService")(function* (
  profile: Profile,
  input: { readonly service: string; readonly account: ConnectionName | undefined; readonly wait: boolean }
) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const oauth = yield* OAuthFlowSessions
  const config = yield* GatewayConfig
  const integration = yield* resolveService(profile, input.service)
  const { slug, name } = integration
  const anonymous = integration.authMethods.every((method) => method.kind === "none")
  const account = anonymous ? defaultAccount : (input.account ?? defaultAccount)

  const read = Effect.all({
    standing: standingOf(profile, slug, account),
    session: capture(oauth.latest({ requestedBy: profile.id, integration: slug, connection: account }))
  })
  const { standing, session } = yield* readUntil({
    tenantId: profile.tenantId,
    seconds: input.wait ? longestWaitSeconds : 0,
    read,
    concerns: ({ resource }) => resource === "integrations" || resource === "profiles",
    settled: (current) =>
      current.standing === "allowed" ||
      (current.standing === "disconnected" && current.session?.state.status === "failed")
  })

  const connected = Effect.gen(function* () {
    const tools = yield* capture(
      listEffectiveTools(store, profile.id, { schemas: true, integrations, integration: slug, connection: account })
    )
    return {
      status: "connected",
      service: slug,
      account,
      tools: toolBriefs(tools),
      next:
        tools.length === 0
          ? `${name} is connected and offers no tools.`
          : "You can call these tools now. If your tool list does not show them yet, read their arguments with " +
            "describe_tools and call them with call_tool. Calls to those with needsApproval wait for your user."
    } satisfies ServiceConnection
  })
  const waiting = (reason: string, url: string | undefined): ServiceConnection => ({
    status: "waiting_for_user",
    service: slug,
    account,
    ...whenPresent("url", url),
    next: [
      reason,
      ...(input.wait ? ["They have not finished yet."] : []),
      url === undefined
        ? "They do that in the gateway's dashboard. Tell them, and end your turn."
        : "End your turn by giving them the link, which only they may open.",
      "When they say they are done, call connect_service again with the same arguments and wait: true."
    ].join(" ")
  })
  const dashboardLink = dashboardLinkOf(config.dashboardUrl?.(), profile, slug, account)

  if (standing === "allowed" || standing === "empty") return yield* connected
  if (standing === "not_allowed") {
    return waiting(`${name} is connected, but your user has not allowed this profile to use it.`, dashboardLink)
  }
  if (!integration.authMethods.some((method) => method.kind === "oauth")) {
    return waiting(`Your user has to connect ${name} themselves, with a credential you must never see.`, dashboardLink)
  }
  const signIn = `Your user has to sign in to ${name}.`
  if (input.wait && session?.state.status === "failed") {
    return {
      status: "failed",
      service: slug,
      account,
      next: `${session.state.message}. To start over, call connect_service again without wait.`
    } satisfies ServiceConnection
  }
  const open = input.wait && session !== undefined ? sessionLink(session.state) : undefined
  if (open !== undefined) return waiting(signIn, open)
  const started = yield* asCallerFailure(
    startOAuthConnection(
      { tenantId: profile.tenantId, profileId: profile.id },
      { integration: slug, connection: account }
    ),
    slug
  )
  return started.state.status === "connected" ? yield* connected : waiting(signIn, sessionLink(started.state))
})

/** The words a search asks for, most of them first; every tool when it asks for none. */
export const matchingTools = (tools: ReadonlyArray<EffectiveTool>, query: string): ReadonlyArray<EffectiveTool> => {
  const words = wordsOf(query)
  if (words.length === 0) return tools
  return tools
    .map((tool) => {
      const text = `${qualifiedName(tool)} ${tool.title ?? ""} ${tool.description ?? ""}`.toLowerCase()
      return { tool, hits: words.filter((word) => text.includes(word)).length }
    })
    .filter(({ hits }) => hits > 0)
    .toSorted((left, right) => right.hits - left.hits)
    .map(({ tool }) => tool)
}
