import { Effect, Schema } from "effect"
import {
  connectionFor,
  connectionRefKey,
  connectionRefOf,
  onlyAccount,
  sameConnectionRef,
  summarize,
  userOwner,
  whenPresent,
  whenPresentMap,
  whenTrue
} from "@integragents/contracts"
import type {
  Connection,
  ConnectionName,
  Integration,
  IntegrationOverview,
  IntegrationSlug,
  PositiveInt,
  Profile,
  SubjectId
} from "@integragents/contracts"
import { Integrations, listIntegrationOverviews, searchIntegrations } from "@integragents/integrations"
import { GatewayStoreService, listEffectiveTools, OAuthFlowSessions } from "@integragents/gateway-core"
import type { EffectiveTool, OAuthSession } from "@integragents/gateway-core"
import { capture } from "./observability.ts"
import {
  accountOf,
  asCallerFailure,
  discoverIntegration,
  readUntil,
  requireIntegration,
  startOAuthConnection
} from "./operations.ts"
import type { Account } from "./operations.ts"
import type { Reach } from "./resources.ts"
import { GatewayConfig } from "./services.ts"

/**
 * How an agent gets itself a service it has no tool for: it searches, asks to
 * connect, and a person finishes in the browser. The agent never carries a
 * credential, and never gives itself a connection somebody else made.
 */

/** Listing more tools than this gives their names alone. */
const describedTools = 50

/** One tool by the name it is called with, the same one an app lists it under. */
export const qualifiedName = (tool: Pick<EffectiveTool, "alias" | "tool">): string => `${tool.alias}__${tool.tool}`

const ToolBrief = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  needsApproval: Schema.Boolean
})

const toolBriefs = (tools: ReadonlyArray<EffectiveTool>): ReadonlyArray<typeof ToolBrief.Type> =>
  tools.map((tool) => ({
    name: qualifiedName(tool),
    ...whenPresentMap("description", tools.length > describedTools ? undefined : tool.description, summarize),
    needsApproval: tool.decision === "require_approval"
  }))

/** An account of a service; `shared` when everyone on the gateway uses it rather than only this user. */
const accountFields = { account: Schema.String, shared: Schema.optional(Schema.Boolean) }

const accountView = ({ owner, name }: Account) => ({
  account: name,
  ...whenTrue(owner === "org", () => ({ shared: true }))
})

export const ServiceSearch = Schema.Struct({
  /** Services this gateway already knows; one without accounts is not connected yet. */
  known: Schema.Array(
    Schema.Struct({
      service: Schema.String,
      name: Schema.String,
      description: Schema.String,
      accounts: Schema.Array(
        Schema.Struct({ ...accountFields, status: Schema.Literals(["connected", "not_allowed", "needs_sign_in"]) })
      )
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

const wordsOf = (query: string): ReadonlyArray<string> =>
  query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1)

const describes = (integration: IntegrationOverview, words: ReadonlyArray<string>): boolean => {
  const text = `${integration.slug} ${integration.name} ${integration.displayUrl ?? ""}`.toLowerCase()
  return words.some((word) => text.includes(word))
}

const isOwn = ({ owner }: Connection, subject: SubjectId | undefined): boolean =>
  subject !== undefined && owner === userOwner(subject)

/** The connections the profile has a tool on, as the person it acts for reaches them. */
const reachedConnections = Effect.fnUntraced(function* ({ profile, subject }: Reach) {
  const store = yield* GatewayStoreService
  const held = yield* capture(store.listHeldConnections(profile.id))
  const reached = new Set(
    held.flatMap((entry) => {
      const connection = connectionFor(entry, subject)
      return connection === undefined ? [] : [connectionRefKey(connection)]
    })
  )
  return ({ owner, integration, name }: Pick<Connection, "owner" | "integration" | "name">): boolean =>
    reached.has(connectionRefKey(connectionRefOf(owner, integration, name)))
})

export const searchServices = Effect.fn("Gateway.searchServices")(function* (
  reach: Reach,
  input: { readonly query: string; readonly limit: PositiveInt }
) {
  const config = yield* GatewayConfig
  const words = wordsOf(input.query)
  const [overviews, reached, registry] = yield* Effect.all(
    [
      capture(listIntegrationOverviews()),
      reachedConnections(reach),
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
        .filter((connection) => connection.owner === "org" || isOwn(connection, reach.subject) || reached(connection))
        .map((connection) => ({
          ...accountView(connection),
          status:
            connection.status === "reauthorization_required"
              ? ("needs_sign_in" as const)
              : reached(connection)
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
  ...accountFields,
  /** What the connection lets you call, once it is connected. */
  tools: Schema.optional(Schema.Array(ToolBrief)),
  /** Where the user finishes connecting. */
  url: Schema.optional(Schema.String),
  next: Schema.String
})
export type ServiceConnection = typeof ServiceConnection.Type

const isUrl = (service: string): boolean => /^https?:\/\//i.test(service)

/** The integration behind a service id or a URL, registered on the way when the URL is new. */
const resolveService = Effect.fn("Gateway.resolveService")(function* ({ profile, subject }: Reach, service: string) {
  if (!isUrl(service)) return yield* requireIntegration(service)
  const integrations = yield* Integrations
  const known = (yield* capture(integrations.listIntegrations())).find(({ displayUrl }) => displayUrl === service)
  if (known !== undefined) return known
  const provisioner = { tenantId: profile.tenantId, profileId: profile.id, subject }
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
  reach: Reach,
  integration: IntegrationSlug,
  account: Account
): Effect.fn.Return<Standing, never, GatewayStoreService | Integrations> {
  const integrations = yield* Integrations
  const held = (yield* capture(integrations.listConnections({ integration, owner: account.owner }))).find(
    (connection) => connection.name === account.name
  )
  if (held === undefined || held.status === "reauthorization_required") return "disconnected"
  if ((yield* reachedConnections(reach))(held)) return "allowed"
  const offered = yield* capture(
    integrations.toolSummaries({ integration, owner: account.owner, connection: account.name })
  )
  return offered.length === 0 ? "empty" : "not_allowed"
})

/**
 * The account a request means. One it names, or any the service has when it
 * names none, the user's own and those the profile reaches first; else a new
 * one, the user's own unless it asks to share it.
 */
const requestedAccount = Effect.fn("Gateway.requestedAccount")(function* (
  reach: Reach,
  integration: Integration,
  asked: { readonly account: ConnectionName | undefined; readonly shared: boolean | undefined }
) {
  const { slug, authMethods } = integration
  if (authMethods.every((method) => method.kind === "none")) {
    return { owner: "org", name: onlyAccount } satisfies Account
  }
  const integrations = yield* Integrations
  const reached = yield* reachedConnections(reach)
  const own = (connection: Connection) => isOwn(connection, reach.subject)
  const [existing] = (yield* capture(integrations.listConnections({ integration: slug })))
    .filter((connection) => own(connection) || connection.owner === "org")
    .filter(({ name }) => asked.account === undefined || name === asked.account)
    .filter(({ owner }) => asked.shared === undefined || (owner === "org") === asked.shared)
    .toSorted((left, right) => Number(reached(right)) - Number(reached(left)) || Number(own(right)) - Number(own(left)))
  return existing ?? (yield* accountOf(slug, reach.subject, { connection: asked.account, shared: asked.shared }))
})

/** Where a person continues an authorization that waits for them. */
export const sessionLink = (state: OAuthSession["state"]): string | undefined =>
  state.status === "pending" ? state.authorizationUrl : state.status === "needs-client" ? state.setupUrl : undefined

/** Where a person connects a service for a profile, or lets the profile use a connection the gateway holds. */
const dashboardLinkOf = (
  origin: string | undefined,
  profile: Profile,
  integration: IntegrationSlug,
  account: Account
): string | undefined => {
  if (origin === undefined) return undefined
  const url = new URL(`/integrations/${integration}`, origin)
  url.searchParams.set("allow", profile.id)
  url.searchParams.set("account", account.name)
  if (account.owner === "org") url.searchParams.set("shared", "true")
  return url.href
}

/** As long as an app's own limit on a tool call usually allows. */
const longestWaitSeconds = 50

/**
 * Connects a service for a profile, as far as it goes without a person: what
 * needs one comes back as a link. With `wait`, holds until the person is done.
 */
export const connectService = Effect.fn("Gateway.connectService")(function* (
  reach: Reach,
  input: {
    readonly service: string
    readonly account: ConnectionName | undefined
    readonly shared: boolean | undefined
    readonly wait: boolean
  }
) {
  const { profile, subject } = reach
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const oauth = yield* OAuthFlowSessions
  const config = yield* GatewayConfig
  const integration = yield* resolveService(reach, input.service)
  const { slug, name } = integration
  const account = yield* requestedAccount(reach, integration, input)
  const shared = account.owner === "org"

  const read = Effect.all({
    standing: standingOf(reach, slug, account),
    session: capture(
      oauth.latest({
        requestedBy: profile.id,
        integration: slug,
        connection: account.name,
        subject: shared ? undefined : subject
      })
    )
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
    const target = connectionRefOf(account.owner, slug, account.name)
    const listed = yield* capture(
      listEffectiveTools(store, profile.id, { integrations, integration: slug, connection: account.name, subject })
    )
    const tools = listed.filter((tool) => {
      const connection = connectionFor(tool.connection, subject)
      return connection !== undefined && sameConnectionRef(connection, target)
    })
    return {
      status: "connected",
      service: slug,
      ...accountView(account),
      tools: toolBriefs(tools),
      next:
        tools.length === 0
          ? `${name} is connected and offers no tools.`
          : "These tools are in your tool list now. Calls to those with needsApproval wait for your user."
    } satisfies ServiceConnection
  })
  const waiting = (reason: string, url: string | undefined): ServiceConnection => ({
    status: "waiting_for_user",
    service: slug,
    ...accountView(account),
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
      ...accountView(account),
      next: `${session.state.message}. To start over, call connect_service again without wait.`
    } satisfies ServiceConnection
  }
  const open = input.wait && session !== undefined ? sessionLink(session.state) : undefined
  if (open !== undefined) return waiting(signIn, open)
  const started = yield* startOAuthConnection(
    { tenantId: profile.tenantId, profileId: profile.id, subject },
    { integration: slug, connection: account.name, shared }
  )
  return started.state.status === "connected" ? yield* connected : waiting(signIn, sessionLink(started.state))
})
