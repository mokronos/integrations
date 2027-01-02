import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  inputRequired,
  inputResponse,
  localhostAllowedOrigins,
  McpServer,
  originValidationResponse,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError
} from "@modelcontextprotocol/server"
import type {
  AuthInfo,
  CallToolResult,
  InputRequiredResult,
  McpHttpHandler,
  McpRequestContext,
  ServerContext,
  StandardSchemaWithJSON,
  ToolAnnotations
} from "@modelcontextprotocol/server"
import {
  aliasForConnection,
  ApprovalId,
  asJson,
  connectionRefKey,
  describeError,
  GatewayError,
  gatewayVersion,
  isJsonObject,
  mcpAppMimeType,
  mcpAppsExtension,
  objectEntries,
  onlyAccount,
  presentError,
  ToolName,
  Unauthorized,
  webCryptoLayer,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { ConnectionRef, Json, Profile, ProfileId, SubjectId, TenantId } from "@integragents/contracts"
import { ElicitationSupport, Integrations, ProgressListener, unrelayableInputMessage } from "@integragents/integrations"
import type { CallProgress, IntegrationServices } from "@integragents/integrations"
import {
  authenticateKey,
  GatewayEvents,
  GatewayStoreService,
  isRoundState,
  keyOrigin,
  listEffectiveTools,
  oauthOrigin,
  reachableBy,
  refreshProfileTools,
  toolListPatience
} from "@integragents/gateway-core"
import type {
  ApiKey,
  EffectiveTool,
  EventWebhookPrincipal,
  GatewayStore,
  Interaction,
  OAuthActor
} from "@integragents/gateway-core"
import { Cause, Context, Effect, Fiber, Layer, ManagedRuntime, Option, Result, Schema, Stream } from "effect"
import { Headers, HttpTraceContext } from "effect/http"
import type { HttpClient } from "effect/http"
import {
  agentToolsFor,
  approvalForm,
  approvalInputKey,
  awaitsApproval,
  decodeApprovalAnswer,
  invokeTool
} from "./mcp-tools.ts"
import { qualifiedName } from "./agent-services.ts"
import { outcomeResult, valueResult } from "./mcp-results.ts"
import { isModern, relayedAnswers, relayedRound, requestStateOf, upstreamInputPrefix } from "./mcp-rounds.ts"
import { mayLogInCli } from "./cli-login.ts"
import { instructionsFor, shownAccounts } from "./mcp-instructions.ts"
import { serveResources } from "./mcp-resources.ts"
import { servePrompts } from "./mcp-prompts.ts"
import { callerEvents, serveEventWebhooks } from "./mcp-events.ts"
import type { CallerEvents } from "./mcp-events.ts"
import { checkedByGateway, declaredBySource } from "./mcp-schemas.ts"
import { profileSkills } from "./mcp-skills.ts"
import { serveTasks, taskOf, tasksExtension } from "./mcp-tasks.ts"
import type { ResourceRun } from "./mcp-resources.ts"
import { heldAccounts } from "./resources.ts"
import type { Reach } from "./resources.ts"
import type { AgentTool, ApprovalPrompt, McpCaller, ToolOutput } from "./mcp-tools.ts"
import { capture, ErrorCapture, undeclaredFailure } from "./observability.ts"
import type { McpOAuthHandle } from "./authorization-server.ts"
import { oauthAccessTokenPrefix, presentedSecret } from "./authority.ts"
import { refusedKey } from "./identity.ts"
import type { ErrorSink } from "./observability.ts"
import { findProfileApproval } from "./operations.ts"
import type { GatewayOperationServices } from "./operations.ts"
import { BackgroundScope, GatewayConfig } from "./services.ts"
import { OAuthFlowSessions } from "@integragents/gateway-core"
import type { GatewaySettings } from "./services.ts"

/**
 * MCP is a second surface over the same gateway, not a second gateway: its
 * tools call the operations the HTTP routes call, with the profile the
 * credential belongs to, so decisions, approval, and audit are shared by construction.
 */

const defaultInputSchema = {
  type: "object",
  additionalProperties: true
} as const

const encodeError = Schema.encodeSync(GatewayError)

const errorResponse = (error: GatewayError, challenge: string) =>
  Response.json(encodeError(error), {
    status: presentError(error).status,
    headers: { "www-authenticate": challenge }
  })

/** One Stripe tool's output schema can pass a megabyte, which every client would load with its tool list. */
const longestOutputSchema = 64 * 1024

/** A schema that says nothing is not advertised, nor is one too long to be read. */
const outputSchemaOf = (schema: Json | undefined): StandardSchemaWithJSON<Json> | undefined =>
  schema !== undefined &&
  isJsonObject(schema) &&
  Object.keys(schema).length > 0 &&
  JSON.stringify(schema).length <= longestOutputSchema
    ? declaredBySource(objectEntries(schema))
    : undefined

/** The approval decision belongs in the description: the model reads that. */
const describeEffectiveTool = (tool: EffectiveTool): string | undefined => {
  if (tool.decision !== "require_approval") return tool.description
  return tool.description === undefined ? awaitsApproval : `${tool.description}\n\n${awaitsApproval}`
}

/** The error as agents read it, with the same fields in structured form for clients that parse them. */
const errorResultOf = (error: GatewayError) => ({
  content: [{ type: "text" as const, text: describeError(error) }],
  structuredContent: { error: encodeError(error) },
  isError: true
})

/**
 * Only 2026-07-28 requests carry their client's capabilities, so only they can
 * be answered with an elicitation; older clients fall back to the approval link.
 */
const EnvelopeElicitation = Schema.Struct({
  [CLIENT_CAPABILITIES_META_KEY]: Schema.Struct({
    elicitation: Schema.Struct({ form: Schema.optional(Schema.Json), url: Schema.optional(Schema.Json) })
  })
})
const decodeEnvelopeElicitation = Schema.decodeUnknownOption(EnvelopeElicitation)

const EnvelopeCapabilities = Schema.Struct({
  [CLIENT_CAPABILITIES_META_KEY]: Schema.Record(Schema.String, Schema.Json)
})
const decodeEnvelopeCapabilities = Schema.decodeUnknownOption(EnvelopeCapabilities)

/**
 * What an upstream needs of a 2026-07-28 client that did not declare it, as the protocol's own refusal. A capability
 * the client did declare and the gateway does not relay is no lack of the client's; elicitation it lacks by mode.
 */
const missingCapability = (error: GatewayError, context: ServerContext): Option.Option<ProtocolError> =>
  error._tag !== "ClientCapabilityRequired"
    ? Option.none()
    : decodeEnvelopeCapabilities(context.mcpReq.envelope).pipe(
        Option.filter((envelope) =>
          Object.keys(error.capabilities).every(
            (needed) => needed === "elicitation" || !(needed in envelope[CLIENT_CAPABILITIES_META_KEY])
          )
        ),
        Option.map(
          () =>
            new ProtocolError(ProtocolErrorCode.MissingRequiredClientCapability, describeError(error), {
              requiredCapabilities: error.capabilities
            })
        )
      )

const EnvelopeExtensions = Schema.Struct({
  [CLIENT_CAPABILITIES_META_KEY]: Schema.Struct({ extensions: Schema.Record(Schema.String, Schema.Json) })
})
const decodeEnvelopeExtensions = Schema.decodeUnknownOption(EnvelopeExtensions)

/** Whether the client declared an extension on this request; only 2026-07-28 requests carry the declaration. */
const declaresExtension = (context: ServerContext, extension: string): boolean =>
  Option.exists(
    decodeEnvelopeExtensions(context.mcpReq.envelope),
    (envelope) => extension in envelope[CLIENT_CAPABILITIES_META_KEY].extensions
  )

/** What the MCP client says it is, such as `claude-code 2.1.0`, recorded with each call it makes. */
const EnvelopeClientInfo = Schema.Struct({
  [CLIENT_INFO_META_KEY]: Schema.Struct({ name: Schema.String, version: Schema.optional(Schema.String) })
})
const decodeEnvelopeClientInfo = Schema.decodeUnknownOption(EnvelopeClientInfo)

const agentOf = (context: ServerContext): string | undefined =>
  Option.getOrUndefined(
    Option.map(decodeEnvelopeClientInfo(context.mcpReq.envelope), (envelope) => {
      const info = envelope[CLIENT_INFO_META_KEY]
      return info.version === undefined ? info.name : `${info.name} ${info.version}`
    })
  )

/** An empty `elicitation` capability is the 2025-06-18 spelling of form support. */
const elicitationOf = (context: ServerContext): McpCaller["elicitation"] => {
  const declared = Option.getOrUndefined(decodeEnvelopeElicitation(context.mcpReq.envelope))?.[
    CLIENT_CAPABILITIES_META_KEY
  ].elicitation
  return declared === undefined
    ? { form: false, url: false }
    : { form: declared.form !== undefined || declared.url === undefined, url: declared.url !== undefined }
}

const approvalPromptOf = (context: ServerContext): ApprovalPrompt => {
  const answer = inputResponse(context.mcpReq.inputResponses, approvalInputKey)
  if (answer.kind !== "elicit") return { kind: "unanswered" }
  if (answer.action !== "accept") return { kind: "answered", action: answer.action, remember: false }
  return Option.match(decodeApprovalAnswer(answer.content ?? {}), {
    onNone: (): ApprovalPrompt => ({ kind: "malformed" }),
    onSome: ({ remember }): ApprovalPrompt => ({ kind: "answered", action: "accept", remember: remember === true })
  })
}

/** What the human did with each question a retried request answers. */
const answersOf = (context: ServerContext): McpCaller["answered"] =>
  new Map(
    Object.keys(context.mcpReq.inputResponses ?? {}).flatMap((key) => {
      const answer = inputResponse(context.mcpReq.inputResponses, key)
      return answer.kind === "elicit" ? [[key, answer.action] as const] : []
    })
  )

/**
 * Every 2026-07-28 client gets the upstream's rounds. When it calls again with
 * `requestState`, its answers to the upstream keys go back without their prefix.
 */
const interactionOf = (context: ServerContext): Interaction => {
  const relay = isModern(context)
  const requestState = requestStateOf(context)
  if (requestState === undefined) return { relay }
  const upstream = relayedAnswers(context.mcpReq.inputResponses, upstreamInputPrefix)
  return { relay, answer: { inputResponses: upstream, requestState } }
}

type CallReply = CallToolResult | InputRequiredResult

/** The SDK refuses a reply without structured content from a tool that declares an output schema. */
const missingStructuredContent = { structuredContent: {} }

interface ToolCall {
  readonly tool: string
  readonly caller: McpCaller
  readonly context: ServerContext
  readonly declaresOutput: boolean
}

/** A task in the shape `tools/call` answers with: the extension's `resultType`, and the content every result carries. */
const taskReply = Effect.fnUntraced(function* (caller: McpCaller, approvalId: ApprovalId) {
  const approval = yield* findProfileApproval(caller.profile, approvalId)
  const task = yield* taskOf(caller, approval)
  return { content: [], ...task, resultType: "task" } satisfies CallReply
})

const replyOf = (
  output: ToolOutput,
  { caller, declaresOutput }: ToolCall
): Effect.Effect<CallReply, GatewayError, GatewayOperationServices> => {
  switch (output.kind) {
    case "task":
      return taskReply(caller, output.approvalId)
    case "result":
      return Effect.succeed(valueResult(output.value))
    case "outcome":
      return Effect.map(outcomeResult(output.alias, output.outcome), (result) =>
        declaresOutput && result.structuredContent === undefined && result.isError !== true
          ? { ...result, ...missingStructuredContent }
          : result
      )
    case "ask-approval":
      return Effect.succeed(
        inputRequired({
          inputRequests: {
            [approvalInputKey]: inputRequired.elicit({ message: output.message, requestedSchema: approvalForm })
          }
        })
      )
    case "ask-url":
      return Effect.succeed(
        inputRequired({
          inputRequests: { [output.key]: inputRequired.elicitUrl({ message: output.message, url: output.url }) }
        })
      )
    case "input-required":
      return Effect.succeed(
        Option.getOrElse(relayedRound(output.inputRequests, output.requestState), () => ({
          content: [{ type: "text" as const, text: unrelayableInputMessage(output.inputRequests) }],
          isError: true
        }))
      )
  }
}

type McpRuntime = ManagedRuntime.ManagedRuntime<GatewayOperationServices | GatewayEvents, never>

/** Continues the caller's trace when its request carried one. */
const spanOptionsFor = (request: Request | undefined) =>
  whenPresent(
    "parent",
    request === undefined
      ? undefined
      : Option.getOrUndefined(HttpTraceContext.fromHeaders(Headers.fromInput(request.headers)))
  )

/** Passes a call's progress on to a client that asked to hear of it. */
const progressListenerOf = ({ mcpReq }: ServerContext): ((progress: CallProgress) => void) | undefined => {
  const progressToken = mcpReq._meta?.progressToken
  if (progressToken === undefined) return undefined
  return ({ progress, total, message }) => {
    mcpReq
      .notify({
        method: "notifications/progress",
        params: { progressToken, progress, ...whenPresent("total", total), ...whenPresent("message", message) }
      })
      .catch(() => undefined)
  }
}

/** A client that closes the call's stream cancels it: the run is interrupted, and with it the upstream call. */
const resultOf = (
  runtime: McpRuntime,
  call: ToolCall,
  effect: Effect.Effect<ToolOutput, GatewayError, GatewayOperationServices>
): Promise<CallReply> =>
  runtime.runPromise(
    effect.pipe(
      Effect.provideService(ProgressListener, progressListenerOf(call.context)),
      Effect.provideService(ElicitationSupport, call.caller.elicitation),
      Effect.tap((output) => Effect.annotateCurrentSpan("mcp.tool.outcome", output.kind)),
      Effect.flatMap((output) => replyOf(output, call)),
      Effect.tapError((failure) =>
        Effect.logInfo("MCP tool call refused", failure).pipe(Effect.annotateLogs({ "error.tag": failure._tag }))
      ),
      Effect.catchCause((cause) =>
        Option.match(Cause.findErrorOption(cause), {
          onSome: (failure) =>
            Option.match(missingCapability(failure, call.context), {
              onSome: Effect.die,
              onNone: () => Effect.succeed(errorResultOf(failure))
            }),
          onNone: () => Effect.map(undeclaredFailure(cause), errorResultOf)
        })
      ),
      Effect.withSpan("Mcp.callTool", {
        kind: "server",
        attributes: { "mcp.tool": call.tool, "profile.id": call.caller.profile.id },
        ...spanOptionsFor(call.context.http?.req)
      })
    ),
    { signal: call.context.mcpReq.signal }
  )

/** A request other than a tool call, failed the way MCP reports it: the gateway's own words, as a JSON-RPC error. */
const protocolRun =
  (runtime: McpRuntime): ResourceRun =>
  (effect, context) =>
    runtime
      .runPromise(
        effect.pipe(
          Effect.catchDefect((defect) => Effect.flatMap(undeclaredFailure(Cause.die(defect)), Effect.fail)),
          Effect.provideService(ElicitationSupport, elicitationOf(context)),
          Effect.result,
          Effect.withSpan("Mcp.request", spanOptionsFor(context.http?.req))
        ),
        { signal: context.mcpReq.signal }
      )
      .then((result) => {
        if (Result.isSuccess(result)) return result.success
        const error = result.failure
        const missing = missingCapability(error, context)
        if (Option.isSome(missing)) throw missing.value
        if (error._tag === "InvalidInput" || (error._tag === "NotFound" && error.resource === "prompt")) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, describeError(error))
        }
        if (error._tag === "NotFound") throw new ResourceNotFoundError(error.id, describeError(error))
        throw new ProtocolError(ProtocolErrorCode.InternalError, describeError(error))
      })

export interface McpGatewayOptions {
  readonly store: GatewayStore
  readonly services: Context.Context<
    GatewayStoreService | IntegrationServices | OAuthFlowSessions | GatewayEvents | BackgroundScope
  >
  readonly settings: GatewaySettings
  readonly httpClient: Layer.Layer<HttpClient.HttpClient>
  readonly telemetry: Layer.Layer<never>
  readonly errorCapture?: ErrorSink
  readonly oauth: Pick<McpOAuthHandle, "authenticate" | "challenge">
}

/** The credential behind an MCP request: one of the profile's keys, or an OAuth app acting for a person. */
type McpPrincipal = {
  readonly profile: Profile
  readonly credential:
    | { readonly kind: "key"; readonly key: ApiKey }
    | { readonly kind: "oauth"; readonly actor: OAuthActor }
}

const subjectOf = (principal: McpPrincipal): SubjectId | undefined =>
  principal.credential.kind === "key"
    ? (principal.credential.key.subjectId ?? undefined)
    : principal.credential.actor.subjectId

/** The app `i` can be set up for: one that acts for a person, as anything but an administrator. */
const cliActorOf = ({ profile, credential }: McpPrincipal): OAuthActor | undefined =>
  credential.kind === "oauth" && mayLogInCli(profile) ? credential.actor : undefined

const eventPrincipal = ({ credential }: McpPrincipal): EventWebhookPrincipal =>
  credential.kind === "key" ? { kind: "key", id: credential.key.id } : { kind: "oauth", id: credential.actor.grantId }

const callerFor = (principal: McpPrincipal, context: ServerContext): McpCaller => {
  const agent = agentOf(context)
  return {
    profile: principal.profile,
    subject: subjectOf(principal),
    origin:
      principal.credential.kind === "key"
        ? keyOrigin(principal.credential.key, agent)
        : oauthOrigin(principal.credential.actor, agent),
    approvalPrompt: approvalPromptOf(context),
    interaction: interactionOf(context),
    elicitation: elicitationOf(context),
    answered: answersOf(context),
    tasks: declaresExtension(context, tasksExtension)
  }
}

const registerAgentTool = (server: McpServer, runtime: McpRuntime, principal: McpPrincipal, tool: AgentTool): void => {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      annotations: tool.annotations,
      inputSchema: checkedByGateway(tool.inputSchema),
      ...whenPresentMap("outputSchema", tool.outputSchema, declaredBySource)
    },
    async (arguments_, context) => {
      const caller = callerFor(principal, context)
      return resultOf(
        runtime,
        { tool: tool.name, caller, context, declaresOutput: tool.outputSchema !== undefined },
        tool.run(caller, asJson(arguments_))
      )
    }
  )
}

/** What the tool's source said about it, passed on to the agent in MCP's own terms. */
const hintsOf = (tool: EffectiveTool): ToolAnnotations => ({
  ...whenPresent("readOnlyHint", tool.readOnly),
  ...whenPresent("destructiveHint", tool.destructive),
  ...whenPresent("idempotentHint", tool.idempotent),
  ...whenPresent("openWorldHint", tool.openWorld)
})

/** What one request needs its server to know. */
interface Asked {
  readonly tools: "all" | "none" | { readonly called: string }
  readonly instructions: boolean
  /** The request comes from a host that renders MCP Apps. */
  readonly apps: boolean
  /** Whether the server offers MCP Events, and whether the request reads them, for which the SDK has to know them all. */
  readonly events: "none" | "offered" | "read"
}

const Message = Schema.Struct({
  method: Schema.String,
  params: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      _meta: Schema.optional(
        Schema.Struct({
          [CLIENT_CAPABILITIES_META_KEY]: Schema.optional(
            Schema.Struct({
              extensions: Schema.optional(
                Schema.Struct({
                  [mcpAppsExtension]: Schema.optional(Schema.Struct({ mimeTypes: Schema.Array(Schema.String) }))
                })
              )
            })
          )
        })
      )
    })
  )
})
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message))

/**
 * Read from the body before the SDK builds the request's server, which only
 * knows what it is given. A batch, or a body that is no message, gets everything.
 */
const askedBy = async (request: Request): Promise<Asked> => {
  const body = await request
    .clone()
    .text()
    .catch(() => "")
  return Option.match(decodeMessage(body), {
    onNone: (): Asked => ({ tools: "all", instructions: true, apps: false, events: "none" }),
    onSome: ({ method, params }): Asked => {
      const introduces = method === "initialize" || method === "server/discover"
      return {
        tools:
          method === "tools/list"
            ? "all"
            : method === "tools/call" && params?.name !== undefined
              ? { called: params.name }
              : "none",
        instructions: introduces,
        apps:
          params?._meta?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[mcpAppsExtension]?.mimeTypes.includes(
            mcpAppMimeType
          ) ?? false,
        events:
          method === "events/poll" || method === "events/stream"
            ? "read"
            : introduces || method.startsWith("events/")
              ? "offered"
              : "none"
      }
    }
  })
}

/** The profile's tool of that name. Aliases and tool names can both hold the `__` that joins them, so several may fit. */
const calledTool = Effect.fnUntraced(function* ({ profile, subject }: Reach, name: string) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const connections = yield* capture(store.listHeldConnections(profile.id))
  const found = yield* Effect.forEach(connections, (connection) => {
    const alias = aliasForConnection(connection)
    const prefix = `${alias}__`
    if (!name.startsWith(prefix) || name === prefix) return Effect.succeed([])
    return capture(
      listEffectiveTools(store, profile.id, {
        schemas: true,
        integrations,
        subject,
        alias,
        tool: ToolName.make(name.slice(prefix.length)),
        gone: true
      })
    )
  })
  return found.flat()
})

const askedTools = Effect.fnUntraced(function* (reach: Reach, tools: Asked["tools"]) {
  if (tools === "none") return []
  if (tools !== "all") return yield* calledTool(reach, tools.called)
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  yield* capture(
    refreshProfileTools(store, integrations, reach.profile.id, { subject: reach.subject, patience: toolListPatience })
  )
  const [listed, accounts] = yield* Effect.all(
    [
      capture(listEffectiveTools(store, reach.profile.id, { schemas: true, integrations, subject: reach.subject })),
      heldAccounts(reach)
    ],
    { concurrency: "unbounded" }
  )
  const shown = new Set(shownAccounts(reach.profile, accounts).map(({ held }) => connectionRefKey(held)))
  return listed.filter(({ connection }) => shown.has(connectionRefKey(connection)))
})

const isProfileRound = Effect.fnUntraced(function* (profileId: ProfileId, state: string) {
  return yield* isRoundState(yield* GatewayStoreService, state, profileId)
})

const profileInstructions = Effect.fnUntraced(function* (reach: Reach, offersCli: boolean) {
  const integrations = yield* Integrations
  return instructionsFor(
    reach.profile,
    yield* heldAccounts(reach),
    yield* capture(integrations.listIntegrations()),
    offersCli
  )
})

const accountLabel = ({ owner, integration, name }: ConnectionRef): string => {
  if (owner === "org" && name === onlyAccount) return integration
  return owner === "org" ? `${integration} / ${name}, shared` : `${integration} / ${name}`
}

/**
 * A tool's metadata as this client should see it: a host that renders Apps
 * gets its view under the gateway's URI; any other host gets no view at all.
 */
const metaFor = (tool: EffectiveTool, apps: boolean): Record<string, Json> | undefined => {
  if (tool.ui === undefined || tool.meta === undefined) return tool.meta
  const rest = Object.fromEntries(Object.entries(tool.meta).filter(([key]) => key !== "ui" && key !== "ui/resourceUri"))
  if (!apps) return Object.keys(rest).length === 0 ? undefined : rest
  const declared = tool.meta["ui"]
  const view =
    declared !== undefined && isJsonObject(declared)
      ? { ...declared, resourceUri: tool.ui.resourceUri }
      : { resourceUri: tool.ui.resourceUri }
  return tool.meta["ui/resourceUri"] === undefined
    ? { ...rest, ui: view }
    : { ...rest, ui: view, "ui/resourceUri": tool.ui.resourceUri }
}

/** A tool only its own view may call stays out of the list a host without Apps hands its model. */
const listedFor = (tool: EffectiveTool, apps: boolean): boolean =>
  apps || tool.ui?.visibility === undefined || tool.ui.visibility.includes("model")

/** Where ChatGPT looks for MCP Events, as their first draft had it; the extension is declared beside it. */
const draftEventsCapability = { events: {} }

const serverFor = async (
  runtime: McpRuntime,
  request: Request | undefined,
  principal: McpPrincipal,
  asked: Asked,
  eventsOf: (principal: McpPrincipal) => CallerEvents
): Promise<McpServer> => {
  const profile = principal.profile
  const reach: Reach = { profile, subject: subjectOf(principal) }
  const cliFor = cliActorOf(principal)
  const [tools, instructions] = await runtime.runPromise(
    Effect.all([
      askedTools(reach, asked.tools),
      asked.instructions ? profileInstructions(reach, cliFor !== undefined) : Effect.undefined
    ]).pipe(Effect.withSpan("Mcp.listTools", { attributes: { "profile.id": profile.id }, ...spanOptionsFor(request) }))
  )
  const run = protocolRun(runtime)
  const events = asked.events === "none" ? undefined : eventsOf(principal)
  if (asked.events === "read") await events?.refresh()
  const capabilities = { tools: { listChanged: true }, extensions: { [tasksExtension]: {} } }
  const server = new McpServer(
    { name: "integrations-gateway", version: gatewayVersion },
    {
      ...whenPresent("instructions", instructions),
      capabilities: events === undefined ? capabilities : { ...capabilities, ...draftEventsCapability },
      extensions: [profileSkills(run, reach), ...(events === undefined ? [] : [events.extension])],
      requestState: {
        verify: async (state) => {
          if (!(await runtime.runPromise(isProfileRound(profile.id, state))))
            throw new Error("not a round of this profile")
        }
      }
    }
  )
  if (events !== undefined) {
    serveEventWebhooks(server, (effect, context) => runtime.runPromise(effect, { signal: context.mcpReq.signal }), {
      reach,
      principal: eventPrincipal(principal)
    })
  }
  serveResources(server, run, reach)
  servePrompts(server, run, reach)
  serveTasks(server, run, (context) => callerFor(principal, context))

  for (const tool of agentToolsFor(profile, cliFor)) registerAgentTool(server, runtime, principal, tool)

  for (const tool of tools.filter(reachableBy(reach.subject)).filter((candidate) => listedFor(candidate, asked.apps))) {
    const name = ToolName.make(tool.tool)
    const inputSchema =
      tool.inputSchema !== undefined && isJsonObject(tool.inputSchema)
        ? objectEntries(tool.inputSchema)
        : defaultInputSchema
    const outputSchema = outputSchemaOf(tool.outputSchema)
    server.registerTool(
      qualifiedName(tool),
      {
        title: `${tool.title ?? tool.tool} (${accountLabel(tool.connection)})`,
        ...whenPresent("description", describeEffectiveTool(tool)),
        annotations: hintsOf(tool),
        inputSchema: checkedByGateway(inputSchema),
        ...whenPresent("outputSchema", outputSchema),
        ...whenPresent(
          "icons",
          tool.icons?.map(({ sizes, ...icon }) => ({
            ...icon,
            ...whenPresent("sizes", sizes === undefined ? undefined : [...sizes])
          }))
        ),
        ...whenPresent("_meta", metaFor(tool, asked.apps))
      },
      async (arguments_, context) => {
        const caller = callerFor(principal, context)
        return resultOf(
          runtime,
          { tool: qualifiedName(tool), caller, context, declaresOutput: outputSchema !== undefined },
          invokeTool(caller, {
            alias: tool.alias,
            tool: name,
            arguments: asJson(arguments_)
          })
        )
      }
    )
  }
  return server
}

export interface McpGatewayHandle {
  handle(request: Request): Promise<Response>
  dispose(): Promise<void>
}

/** A tenant's profiles decide which tools, resources and prompts its clients see; the catalog's tools are everyone's. */
const announceChanges = (tenantId: TenantId, handler: McpHttpHandler) =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* GatewayEvents
      const changes = yield* events.subscribe(tenantId)
      yield* Stream.runForEach(changes, (change) =>
        Effect.sync(() => {
          if (change.resource !== "profiles" && change.resource !== "integrations") return
          handler.notify.toolsChanged()
          handler.notify.resourcesChanged()
          handler.notify.promptsChanged()
        })
      )
    })
  )

/** The sites whose pages may call the MCP endpoint: the gateway's own, and any on the person's own machine. */
const allowedOrigins = ({ mcpUrl, dashboardUrl }: GatewaySettings): Array<string> => [
  ...localhostAllowedOrigins(),
  ...[mcpUrl?.(), dashboardUrl?.()].flatMap((url) => URL.parse(url ?? "")?.hostname ?? [])
]

const preflight = (request: Request): Response =>
  new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-methods": "POST, GET, DELETE",
      "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? ""
    }
  })

/** Lets the page that asked read the answer, and in it where to sign in. */
const readableBy = (origin: string, response: Response): Response => {
  const headers = new globalThis.Headers(response.headers)
  headers.set("access-control-allow-origin", origin)
  headers.set("access-control-expose-headers", "WWW-Authenticate")
  headers.append("vary", "Origin")
  return new Response(response.body, { status: response.status, headers })
}

/** How many credentials keep their place in what they poll; one beyond them starts over with its cursor. */
const mostEventCallers = 1_000

export const createMcpGatewayHandler = (options: McpGatewayOptions): McpGatewayHandle => {
  const runtime: McpRuntime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeedContext(options.services),
      Layer.succeed(GatewayConfig, options.settings),
      options.errorCapture === undefined ? Layer.empty : Layer.succeed(ErrorCapture, options.errorCapture),
      options.httpClient,
      webCryptoLayer,
      options.telemetry
    )
  )
  const authenticate = (secret: string, request: Request | undefined) =>
    runtime.runPromise(
      capture(authenticateKey(options.store, secret)).pipe(Effect.withSpan("Mcp.authenticate", spanOptionsFor(request)))
    )
  const resolve = async (secret: string, request: Request | undefined) => {
    if (secret.startsWith(oauthAccessTokenPrefix)) {
      const oauth = await options.oauth.authenticate(secret)
      return oauth === undefined
        ? undefined
        : ({ profile: oauth.profile, credential: { kind: "oauth", actor: oauth.actor } } satisfies McpPrincipal)
    }
    const apiKey = await authenticate(secret, request)
    return apiKey.status === "authenticated"
      ? ({ profile: apiKey.profile, credential: { kind: "key", key: apiKey.key } } satisfies McpPrincipal)
      : apiKey
  }
  /** Whether what a request was let in with still stands. An access token runs out under an open stream; its grant does not. */
  const stillStands = ({ profile, credential }: McpPrincipal) =>
    capture(
      credential.kind === "key"
        ? Effect.map(options.store.findApiKeyByHash(credential.key.hash), (found) =>
            found === undefined ? false : found.key.revokedAt === null && found.profile.revokedAt === null
          )
        : Effect.map(options.store.listOAuthGrants(profile.tenantId), (grants) =>
            grants.some(({ id, revokedAt }) => id === credential.actor.grantId && revokedAt === null)
          )
    )
  /** By credential, the longest unused first. */
  const eventCallers = new Map<string, CallerEvents>()
  const eventsOf = (principal: McpPrincipal): CallerEvents => {
    const { id } = eventPrincipal(principal)
    const events =
      eventCallers.get(id) ??
      callerEvents(
        (effect, signal) => runtime.runPromise(effect, whenPresent("signal", signal)),
        { profile: principal.profile, subject: subjectOf(principal) },
        stillStands(principal)
      )
    eventCallers.delete(id)
    eventCallers.set(id, events)
    for (const oldest of eventCallers.keys()) {
      if (eventCallers.size <= mostEventCallers) break
      eventCallers.delete(oldest)
    }
    return events
  }
  const factory = async ({ authInfo, requestInfo }: McpRequestContext) => {
    const authenticated = authInfo === undefined ? undefined : authenticatedAs.get(authInfo)
    if (authenticated === undefined) throw new Error("Authenticated MCP request has no identity")
    return serverFor(runtime, requestInfo, authenticated.principal, authenticated.asked, eventsOf)
  }
  /** Keyed by the identity, which the SDK hands on as it is; the request it may clone. */
  const authenticatedAs = new WeakMap<AuthInfo, { readonly principal: McpPrincipal; readonly asked: Asked }>()
  /**
   * One handler per tenant, so the clients listening for changes hear only
   * about their own tenant's profiles, and about the catalog all tenants share.
   */
  const handlers = new Map<TenantId, McpHttpHandler>()
  const listeners: Array<Fiber.Fiber<void>> = []
  const handlerFor = (tenantId: TenantId): McpHttpHandler => {
    const existing = handlers.get(tenantId)
    if (existing !== undefined) return existing
    const created = createMcpHandler(factory)
    handlers.set(tenantId, created)
    listeners.push(runtime.runFork(announceChanges(tenantId, created)))
    return created
  }

  const answer = async (request: Request): Promise<Response> => {
    const presented = presentedSecret(Object.fromEntries(request.headers))
    if (Option.isNone(presented)) {
      return errorResponse(new Unauthorized({ code: "missing-credential" }), options.oauth.challenge())
    }
    const secret = presented.value
    const principal = await resolve(secret, request)
    if (principal === undefined) {
      return errorResponse(new Unauthorized({ code: "invalid-token" }), options.oauth.challenge("invalid_token"))
    }
    if ("status" in principal) {
      return errorResponse(refusedKey(principal.status), "Bearer")
    }
    const authInfo: AuthInfo = { token: secret, clientId: principal.profile.id, scopes: [] }
    authenticatedAs.set(authInfo, { principal, asked: await askedBy(request) })
    return handlerFor(principal.profile.tenantId).fetch(request, { authInfo })
  }

  return {
    handle: async (request) => {
      const foreign = originValidationResponse(request, allowedOrigins(options.settings))
      if (foreign !== undefined) return foreign
      const origin = request.headers.get("origin")
      if (origin === null) return answer(request)
      return readableBy(origin, request.method === "OPTIONS" ? preflight(request) : await answer(request))
    },
    dispose: async () => {
      await Effect.runPromise(Fiber.interruptAll(listeners))
      await Promise.all([...handlers.values()].map((handler) => handler.close()))
      await runtime.dispose()
    }
  }
}
