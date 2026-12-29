import { Cause, DateTime, Duration, Effect, Option } from "effect"
import {
  asJson,
  connectionFor,
  connectionResourceUri,
  declaredUi,
  describeError,
  Forbidden,
  NotFound,
  ToolName,
  whenPresent
} from "@integragents/contracts"
import type {
  AppContext,
  AppSession,
  AppSessionId,
  AppSessionNotes,
  InvocationOutcome,
  Json,
  Profile,
  ResourceContents,
  SubjectId,
  ToolUi
} from "@integragents/contracts"
import { Integrations } from "@integragents/integrations"
import {
  boundToolAddress,
  GatewayStoreService,
  invokeAsProfile,
  listEffectiveTools,
  newAppSessionId,
  toGatewayError
} from "@integragents/gateway-core"
import type { CallOrigin } from "@integragents/gateway-core"
import type { ProfileCaller } from "./identity.ts"
import { outcomeResult } from "./mcp-results.ts"
import { capture, undeclaredFailure } from "./observability.ts"
import { invokeDependencies } from "./operations.ts"
import { profileConnections, readProfileResource } from "./resources.ts"
import { GatewayConfig } from "./services.ts"

/** A view's calls run as the profile that made the original call and are attributed to the person who opened it. */

const appSessionLifetime = Duration.hours(24)

/** The tool's MCP App as this profile reaches it; nothing for a tool without one. */
const toolUiFor = Effect.fnUntraced(function* (
  profile: Profile,
  subject: SubjectId | undefined,
  alias: string,
  tool: ToolName
) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const enabled = yield* capture(listEffectiveTools(store, profile.id, { tool }))
  const entry = enabled.find((candidate) => candidate.alias === alias && candidate.tool === tool)
  const connection = entry === undefined ? undefined : connectionFor(entry.connection, subject)
  if (connection === undefined) return undefined
  const described = yield* integrations.describeTool(boundToolAddress(connection, tool)).pipe(Effect.option)
  const declared = declaredUi(Option.getOrUndefined(described)?.meta)
  return declared === undefined
    ? undefined
    : { ...declared, resourceUri: connectionResourceUri(alias, declared.resourceUri) }
})

const pageUrl = (id: AppSessionId) =>
  Effect.map(GatewayConfig, (config) => {
    const origin = config.dashboardUrl?.()
    return origin === undefined ? undefined : `${origin.replace(/\/+$/, "")}/apps/${encodeURIComponent(id)}`
  })

/**
 * A succeeded call to a tool with an MCP App comes back with a link a person
 * opens to see it. The call already ran, so it answers without one when the
 * session cannot be kept.
 */
export const withAppSession = (
  { profile, origin, subject }: ProfileCaller,
  call: { readonly alias: string; readonly tool: ToolName; readonly arguments: Json },
  outcome: InvocationOutcome
) =>
  Effect.gen(function* () {
    if (outcome.status !== "succeeded") return outcome
    const ui: ToolUi | undefined = yield* toolUiFor(profile, subject, call.alias, call.tool)
    if (ui === undefined) return outcome
    const store = yield* GatewayStoreService
    const id = yield* newAppSessionId
    const result = yield* outcomeResult(call.alias, outcome)
    const expiresAt = DateTime.toDateUtc(DateTime.addDuration(yield* DateTime.now, appSessionLifetime))
    yield* capture(
      store.createAppSession({
        id,
        tenantId: profile.tenantId,
        profileId: profile.id,
        caller: origin.caller,
        subject,
        alias: call.alias,
        tool: call.tool,
        arguments: call.arguments,
        result: asJson(result),
        resourceUri: ui.resourceUri,
        expiresAt
      })
    )
    const url = yield* pageUrl(id)
    return { ...outcome, app: { session: id, resourceUri: ui.resourceUri, ...whenPresent("url", url) } }
  }).pipe(Effect.catchDefect((defect) => Effect.as(undeclaredFailure(Cause.die(defect)), outcome)))

/** A session of the tenant asking, with the profile it runs as. */
const sessionIn = Effect.fnUntraced(function* (tenantId: Profile["tenantId"], id: AppSessionId) {
  const store = yield* GatewayStoreService
  const found = yield* capture(store.getAppSession(tenantId, id))
  if (found === undefined) return yield* new NotFound({ resource: "app-session", id })
  const profile = yield* capture(store.findProfileById(tenantId, found.session.profileId))
  if (profile === undefined || profile.revokedAt !== null) {
    return yield* new NotFound({ resource: "app-session", id })
  }
  return { ...found, profile }
})

export const readAppSession = (tenantId: Profile["tenantId"], id: AppSessionId) =>
  Effect.map(sessionIn(tenantId, id), (found): AppSession => found.session)

const errorResult = (text: string) => ({ content: [{ type: "text", text }], isError: true })

/** What a call the view made answers with, in the shape MCP gives the view: never an exception. */
const viewResult = (alias: string, outcome: InvocationOutcome) => {
  switch (outcome.status) {
    case "invalid":
      return Effect.succeed(asJson(errorResult(describeError(outcome.error))))
    case "input-required":
      return Effect.succeed(
        asJson(errorResult("The tool asked for input the dashboard cannot relay; call it from the agent instead."))
      )
    case "failed":
      return outcome.error === undefined || outcome.reply !== undefined
        ? Effect.map(outcomeResult(alias, outcome), asJson)
        : Effect.succeed(asJson(errorResult(describeError(outcome.error))))
    default:
      return Effect.map(outcomeResult(alias, outcome), asJson)
  }
}

/**
 * A tool call the view made, run as the session's profile. A view reaches only
 * the connection its own tool is on, and only tools its server lets views call.
 */
export const callFromApp = Effect.fnUntraced(function* (
  tenantId: Profile["tenantId"],
  id: AppSessionId,
  person: string,
  call: { readonly name: ToolName; readonly arguments: Json }
) {
  const { session, caller, subject, profile } = yield* sessionIn(tenantId, id)
  const tool = call.name
  const ui = yield* toolUiFor(profile, subject, session.alias, tool)
  if (ui?.visibility !== undefined && !ui.visibility.includes("app")) {
    return yield* new Forbidden({ code: "not-permitted" })
  }
  const origin: CallOrigin = {
    caller: { ...caller, agent: `${caller.agent ?? "agent"} via its MCP App, opened by ${person}` },
    authorizedBy: null
  }
  const outcome = yield* capture(
    invokeAsProfile(yield* invokeDependencies, {
      profile,
      origin,
      alias: session.alias,
      tool,
      arguments: call.arguments,
      ...whenPresent("subject", subject)
    })
  )
  return yield* viewResult(session.alias, outcome)
})

/** A resource the view read: a blob the gateway keeps, or what its own connection's server serves. */
export const readFromApp = Effect.fnUntraced(function* (tenantId: Profile["tenantId"], id: AppSessionId, uri: string) {
  const { session, subject, profile } = yield* sessionIn(tenantId, id)
  const own = (yield* profileConnections({ profile, subject })).filter(
    (connection) => connection.alias === session.alias
  )
  const contents: ReadonlyArray<ResourceContents> = yield* readProfileResource(own, uri).pipe(
    Effect.catchTag("InputAsked", (asked) => Effect.fail(toGatewayError(asked)))
  )
  return contents
})

export const updateAppContext = Effect.fnUntraced(function* (
  tenantId: Profile["tenantId"],
  id: AppSessionId,
  context: AppContext
) {
  yield* sessionIn(tenantId, id)
  const store = yield* GatewayStoreService
  yield* capture(store.setAppContext(tenantId, id, context))
})

export const sendAppMessage = Effect.fnUntraced(function* (
  tenantId: Profile["tenantId"],
  id: AppSessionId,
  content: ReadonlyArray<Json>
) {
  yield* sessionIn(tenantId, id)
  const store = yield* GatewayStoreService
  const sentAt = DateTime.toDateUtc(yield* DateTime.now)
  yield* capture(store.addAppMessage(tenantId, id, { role: "user", content: [...content], sentAt }))
})

/** What the view told the agent, for the profile that made the call. */
export const appSessionNotes = Effect.fnUntraced(function* (profile: Profile, id: AppSessionId) {
  const store = yield* GatewayStoreService
  const found = yield* capture(store.getAppSession(profile.tenantId, id))
  if (found === undefined || found.session.profileId !== profile.id) {
    return yield* new NotFound({ resource: "app-session", id })
  }
  const notes: AppSessionNotes = {
    session: id,
    context: found.session.context,
    messages: found.session.messages
  }
  return notes
})
