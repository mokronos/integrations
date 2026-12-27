import { Duration, Effect, Fiber, Schedule, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { GatewayApi } from "@integragents/gateway-api/definition"
import {
  Alias,
  asGatewayError,
  ConnectionName,
  InvalidInput,
  type GatewayCallFailure,
  NonNegativeInt,
  PositiveInt,
  schemaIssues,
  ToolName,
  whenPresent,
  type ApiKeyId,
  type AppContext,
  type AppSessionId,
  type ApprovalGroupWindowMinutes,
  type ApprovalMethod,
  type GatewayEvent,
  type ApprovalDestinationId,
  type ApprovalId,
  type ApprovalRuleId,
  type ApprovalVerdict,
  type ArgumentPattern,
  type AuditOutcome,
  type Connection,
  type IntegrationSearchKind,
  type ToolSummary,
  type McpSurface,
  type OAuthConsentDecision,
  type OAuthGrantId,
  type ProfileCapability,
  type ProfileId,
  type ProfileToolInput
} from "@integragents/contracts"

const endpoints = Effect.runSync(
  HttpApiClient.make(GatewayApi, { baseUrl: window.location.origin }).pipe(Effect.provide(FetchHttpClient.layer))
)

/** Runs a call, failing it with the `GatewayError` it came to, whatever the transport did. */
const run = <A, E extends GatewayCallFailure>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { credentials: "same-origin" }),
      Effect.mapError(asGatewayError)
    )
  )

/** What a person typed, as the name the gateway takes; one it would refuse fails here, naming the field. */
const typed = <A>(schema: Schema.Codec<A, string>, field: string, value: string): Promise<A> =>
  Effect.runPromise(
    Schema.decodeEffect(schema)(value).pipe(
      Effect.mapError((error) => new InvalidInput({ field, problem: schemaIssues(error)[0]?.message ?? "not usable" }))
    )
  )

class EventStreamStalled extends Schema.TaggedError<EventStreamStalled>()("EventStreamStalled", {}) {}

/** The gateway sends a heartbeat every five seconds; three missed ones mean the stream is gone. */
const eventStreamStallAfter = Duration.seconds(15)

/** Follows `/v1/events` until the returned function is called, reconnecting whenever the stream drops. */
export const followEvents = (onEvent: (event: GatewayEvent) => void): (() => void) => {
  const fiber = Effect.runFork(
    endpoints.administrative.events().pipe(
      Effect.flatMap((events) =>
        Stream.runForEach(Stream.timeout(events, eventStreamStallAfter), (event) => Effect.sync(() => onEvent(event)))
      ),
      Effect.andThen(Effect.fail(new EventStreamStalled())),
      Effect.provideService(FetchHttpClient.RequestInit, { credentials: "same-origin" }),
      Effect.retry(Schedule.spaced(Duration.seconds(3)))
    )
  )
  return () => {
    Effect.runFork(Fiber.interrupt(fiber))
  }
}

export const listIntegrations = async () => {
  const response = await run(endpoints.provisioning.listIntegrations())
  return {
    integrations: response.integrations,
    oauthCallbackUrl: response.oauthCallbackUrl ?? undefined
  }
}

export const searchRegistry = async (input: {
  readonly query: string
  readonly kind?: IntegrationSearchKind
  readonly limit: number
}) =>
  await run(
    endpoints.provisioning.registrySearch({
      query: { q: input.query, ...whenPresent("kind", input.kind), limit: PositiveInt.make(input.limit) }
    })
  )

export const discoverIntegration = async (input: { readonly url: string }) =>
  await run(endpoints.provisioning.discover({ payload: input }))

export const renameIntegration = async (input: { readonly slug: string; readonly name: string }) =>
  await run(
    endpoints.provisioning.renameIntegration({
      params: { slug: input.slug },
      payload: { name: input.name }
    })
  )

export const listConnections = async () => (await run(endpoints.provisioning.listConnections())).connections

export const createConnection = async (input: {
  readonly integration: string
  readonly connection: string
  readonly template?: string
  readonly values?: Readonly<Record<string, string>>
}) => {
  const connection = await typed(ConnectionName, "connection name", input.connection)
  return await run(endpoints.provisioning.connect({ payload: { ...input, connection } }))
}

export const startOAuth = async (input: {
  readonly integration: string
  readonly connection: string
  readonly template?: string
  readonly clientId?: string
  readonly clientSecret?: string
}) => {
  const connection = await typed(ConnectionName, "connection name", input.connection)
  return await run(endpoints.provisioning.startOAuth({ payload: { ...input, connection } }))
}

export const getOAuthSession = async (id: string) => await run(endpoints.provisioning.oauthSession({ params: { id } }))

export const provideOAuthClient = async (
  id: string,
  payload: { readonly clientId: string; readonly clientSecret?: string }
) => await run(endpoints.provisioning.provideOAuthClient({ params: { id }, payload }))

export const listIntegrationSkills = async (slug: string) =>
  await run(endpoints.provisioning.integrationSkills({ params: { slug } }))

export const describeTool = async (tool: Pick<ToolSummary, "integration" | "owner" | "connection" | "name">) =>
  await run(
    endpoints.provisioning.describeTool({
      params: { slug: tool.integration, tool: tool.name },
      query: { owner: tool.owner, connection: tool.connection }
    })
  )

export const removeIntegration = async (slug: string) =>
  await run(endpoints.provisioning.removeIntegration({ params: { slug } }))

export const removeConnection = async ({ owner, integration, name }: Connection) =>
  await run(endpoints.provisioning.removeConnection({ params: { integration, name }, query: { owner } }))

export const listProfiles = async () => {
  const response = await run(endpoints.administrative.listProfiles())
  return {
    profiles: response.profiles,
    gatewayUrl: response.gatewayUrl ?? undefined,
    mcpUrl: response.mcpUrl ?? undefined
  }
}

export const fetchOverview = async () => await run(endpoints.administrative.overview())

export const createProfile = async (input: {
  readonly name: string
  readonly copyFrom?: ProfileId
  readonly tools?: ReadonlyArray<ProfileToolInput>
  readonly capabilities?: ReadonlyArray<ProfileCapability>
}) => await run(endpoints.administrative.createProfile({ payload: input }))

export const renameProfile = async (id: ProfileId, name: string) =>
  await run(endpoints.administrative.renameProfile({ params: { id }, payload: { name } }))

export type ProfileSettings = {
  readonly capabilities: ReadonlyArray<ProfileCapability>
  readonly approvalMethod: ApprovalMethod
  readonly mcpSurface: McpSurface
  readonly approvalGroupWindowMinutes: ApprovalGroupWindowMinutes
  readonly includeNewTools: boolean
}

export const updateProfileSettings = async (id: ProfileId, settings: ProfileSettings) =>
  await run(endpoints.administrative.updateProfileSettings({ params: { id }, payload: settings }))

export const listProfileTools = async (id: ProfileId) =>
  (await run(endpoints.administrative.profileTools({ params: { id }, query: { schemas: false } }))).tools

export const replaceProfileTools = async (id: ProfileId, tools: ReadonlyArray<ProfileToolInput>) =>
  (await run(endpoints.administrative.replaceProfileTools({ params: { id }, payload: { tools } }))).tools

export const listApprovalRules = async (id: ProfileId) =>
  (await run(endpoints.administrative.listApprovalRules({ params: { id } }))).rules

export const listApprovalDestinations = async () =>
  (await run(endpoints.administrative.listApprovalDestinations())).destinations

export const createApprovalDestination = async (input: { readonly name: string; readonly url: string }) =>
  await run(endpoints.administrative.createApprovalDestination({ payload: input }))

export const deleteApprovalDestination = async (id: ApprovalDestinationId) =>
  await run(endpoints.administrative.deleteApprovalDestination({ params: { id } }))

export const getProfileApprovalDestinations = async (id: ProfileId) =>
  (await run(endpoints.administrative.getProfileApprovalDestinations({ params: { id } }))).destinationIds

export const replaceProfileApprovalDestinations = async (
  id: ProfileId,
  destinationIds: ReadonlyArray<ApprovalDestinationId>
) =>
  (
    await run(
      endpoints.administrative.replaceProfileApprovalDestinations({
        params: { id },
        payload: { destinationIds }
      })
    )
  ).destinationIds

export const issueKey = async (id: ProfileId, name: string) =>
  await run(endpoints.administrative.issueKey({ params: { id }, payload: { name } }))

export const listKeys = async (id: ProfileId) => (await run(endpoints.administrative.listKeys({ params: { id } }))).keys

export const revokeKey = async (id: ApiKeyId) => await run(endpoints.administrative.revokeKey({ params: { id } }))

export const revokeProfile = async (id: ProfileId) =>
  await run(endpoints.administrative.revokeProfile({ params: { id } }))

export const listApprovals = async () => (await run(endpoints.administrative.listApprovals())).approvals

export type PageRange = {
  readonly limit: number
  readonly offset: number
}

const pageQuery = ({ limit, offset }: PageRange) => ({
  limit: PositiveInt.make(limit),
  offset: NonNegativeInt.make(offset)
})

export const listDecidedApprovals = async (range: PageRange) =>
  await run(endpoints.administrative.listDecidedApprovals({ query: pageQuery(range) }))

export const decideApprovals = async (
  verdict: ApprovalVerdict,
  ids: readonly [ApprovalId, ...Array<ApprovalId>],
  remember = false
) => await run(endpoints.administrative.decideApprovals({ payload: { verdict, ids, remember } }))

export const updateApprovalRule = async (id: ApprovalRuleId, pattern: ArgumentPattern) =>
  await run(endpoints.administrative.updateApprovalRule({ params: { id }, payload: pattern }))

export const deleteApprovalRule = async (id: ApprovalRuleId) =>
  await run(endpoints.administrative.deleteApprovalRule({ params: { id } }))

export type AuditQuery = PageRange & {
  readonly profileId?: ProfileId
  readonly alias?: string
  readonly tool?: string
  readonly outcome?: AuditOutcome
  readonly since?: string
}

export const listAudit = async (input: AuditQuery) =>
  await run(
    endpoints.administrative.audit({
      query: {
        ...pageQuery(input),
        ...whenPresent("profileId", input.profileId),
        ...whenPresent("alias", input.alias === undefined ? undefined : Alias.make(input.alias)),
        ...whenPresent("tool", input.tool === undefined ? undefined : ToolName.make(input.tool)),
        ...whenPresent("outcome", input.outcome),
        ...whenPresent("since", input.since === undefined ? undefined : new Date(input.since))
      }
    })
  )

export const refreshDrift = async (integration?: string) =>
  (await run(endpoints.administrative.refreshDrift({ query: whenPresent("integration", integration) }))).reports

export type Me = Awaited<ReturnType<typeof fetchMe>>

export const fetchMe = async () => await run(endpoints.auth.whoami())

export type AuthProviders = Awaited<ReturnType<typeof fetchAuthProviders>>

export const fetchAuthProviders = async () => await run(endpoints.auth.providers())

export const signUp = async (input: {
  readonly email: string
  readonly password: string
  readonly tenantName?: string
}) => await run(endpoints.auth.signup({ payload: input }))

export const logIn = async (input: { readonly email: string; readonly password: string }) =>
  await run(endpoints.auth.login({ payload: input }))

export const logOut = async () => await run(endpoints.auth.logout())

export const changeEmail = async (input: { readonly email: string; readonly password: string }) =>
  (await run(endpoints.auth.changeEmail({ payload: input }))).email

export const changePassword = async (input: { readonly currentPassword?: string; readonly newPassword: string }) =>
  (await run(endpoints.auth.changePassword({ payload: input }))).revokedSessions

export const deleteAccount = async (input: { readonly password?: string }) =>
  await run(endpoints.auth.deleteAccount({ payload: input }))

export type OAuthConsent = Awaited<ReturnType<typeof getOAuthConsent>>

export const getOAuthConsent = async (id: string) => await run(endpoints.oauth.consent({ query: { id } }))

export const decideOAuthConsent = async (id: string, decision: OAuthConsentDecision) =>
  (
    await run(
      decision.decision === "deny"
        ? endpoints.oauth.decideConsent({ query: { id }, payload: decision })
        : endpoints.oauth.decideConsent({ query: { id }, payload: decision })
    )
  ).redirect

export const getDeviceConsent = async (code: string) => await run(endpoints.oauth.deviceConsent({ query: { code } }))

export const decideDeviceConsent = async (code: string, decision: OAuthConsentDecision) =>
  (
    await run(
      decision.decision === "deny"
        ? endpoints.oauth.decideDeviceConsent({ query: { code }, payload: decision })
        : endpoints.oauth.decideDeviceConsent({ query: { code }, payload: decision })
    )
  ).approved

export const listOAuthGrants = async () => (await run(endpoints.oauth.listGrants())).grants

export const revokeOAuthGrant = async (id: OAuthGrantId) => await run(endpoints.oauth.revokeGrant({ params: { id } }))

export const getAppSession = async (id: AppSessionId) => await run(endpoints.apps.appSession({ params: { id } }))

export const readAppResource = async (id: AppSessionId, uri: string) =>
  (await run(endpoints.apps.readFromApp({ params: { id }, payload: { uri } }))).contents

export const callFromApp = async (
  id: AppSessionId,
  name: string,
  args: Readonly<Record<string, typeof Schema.Json.Type>>
) =>
  await run(
    endpoints.apps.callFromApp({
      params: { id },
      payload: { name: await typed(ToolName, "tool", name), arguments: args }
    })
  )

export const setAppContext = async (id: AppSessionId, context: AppContext) =>
  await run(endpoints.apps.appContext({ params: { id }, payload: context }))

export const sendAppMessage = async (id: AppSessionId, content: ReadonlyArray<typeof Schema.Json.Type>) =>
  await run(endpoints.apps.appMessage({ params: { id }, payload: { content } }))
