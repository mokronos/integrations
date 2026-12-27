import { Clock, Effect, Schema } from "effect"
import type { ToolAnnotations } from "@modelcontextprotocol/server"
import {
  ApprovalId,
  asJson,
  blobHandleKey,
  briefApproval,
  briefTool,
  ConnectionName,
  IntegrationSlug,
  InvalidInput,
  isJsonObject,
  localFileKey,
  longestApprovalWaitSeconds,
  NotFound,
  NotImplemented,
  objectEntries,
  PositiveInt,
  ToolName,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type {
  GatewayError,
  InputRequests,
  InvocationOutcome,
  Json,
  JsonEncodable,
  Profile,
  SubjectId,
  ToolDecision
} from "@integragents/contracts"
import { Integrations } from "@integragents/integrations"
import {
  decideWaitingApproval,
  GatewayStoreService,
  invokeAsProfile,
  listEffectiveTools,
  reachableBy
} from "@integragents/gateway-core"
import type { CallOrigin, EffectiveTool, Interaction } from "@integragents/gateway-core"
import {
  connectService,
  matchingTools,
  qualifiedName,
  searchServices,
  ServiceConnection,
  ServiceSearch,
  sessionLink,
  ToolBrief,
  toolBriefs
} from "./agent-services.ts"
import { mayConnect } from "./mcp-instructions.ts"
import { capture } from "./observability.ts"
import { awaitProfileApproval, findProfileApproval, invokeDependencies } from "./operations.ts"
import type { GatewayOperationServices } from "./operations.ts"
import { GatewayConfig } from "./services.ts"

/** A tool call's outcome as the gateway tells it: never `invalid` or `input-required`, which leave by other paths. */
export type CallOutcome = Exclude<InvocationOutcome, { readonly status: "invalid" | "input-required" }>

export type ToolOutput =
  | { readonly kind: "result"; readonly value: JsonEncodable; readonly failed: boolean }
  | { readonly kind: "outcome"; readonly alias: string; readonly outcome: CallOutcome }
  /** The call waits for a human, told as a task the client polls. */
  | { readonly kind: "task"; readonly approvalId: ApprovalId }
  | { readonly kind: "ask-approval"; readonly message: string }
  /** A link only a human may open, put to them by the client instead of handed to the model. */
  | {
      readonly kind: "ask-url"
      readonly key: string
      readonly message: string
      readonly url: string
    }
  | { readonly kind: "input-required"; readonly inputRequests: InputRequests; readonly requestState: string }

const ok = (value: JsonEncodable): ToolOutput => ({ kind: "result", value, failed: false })

/**
 * Whether the human can answer an approval inside the MCP client, and what
 * they answered. `remember` saves an approval for these exact arguments; an
 * answer carrying anything the form did not ask for is `malformed`.
 */
export type ApprovalPrompt =
  | { readonly kind: "unsupported" }
  | { readonly kind: "unanswered" }
  | { readonly kind: "malformed" }
  | { readonly kind: "answered"; readonly action: "accept" | "decline" | "cancel"; readonly remember: boolean }

/** The approval form: one optional choice, and nothing else a client may send back. */
export const approvalForm = {
  type: "object",
  properties: {
    remember: {
      type: "boolean",
      title: "Always approve these exact arguments",
      description: "Save an approval so later calls to this tool with the same arguments run without asking.",
      default: false
    }
  }
} as const

const ApprovalAnswer = Schema.Struct({ remember: Schema.optional(Schema.Boolean) })
export const decodeApprovalAnswer = Schema.decodeUnknownOption(ApprovalAnswer, { onExcessProperty: "error" })

/** Namespaced, so other input requests can ride along in the same round. */
export const approvalInputKey = "integrations/approval"
export const authorizeInputKey = "integrations/authorize"

/** The profile an MCP call speaks for, and the credential and app it came through. */
export interface McpCaller {
  readonly profile: Profile
  readonly origin: CallOrigin
  /** The person the credential acts for; delegated tools reach only their connections. */
  readonly subject: SubjectId | undefined
  readonly approvalPrompt: ApprovalPrompt
  readonly interaction: Interaction
  /** Which kinds of elicitation the client said it can put to its human. */
  readonly elicitation: { readonly form: boolean; readonly url: boolean }
  /** What the human answered to each input key a retried request carries. */
  readonly answered: ReadonlyMap<string, "accept" | "decline" | "cancel">
  /** The client declared the Tasks extension, so a call held for a human can answer as a task. */
  readonly tasks: boolean
}

/**
 * An authorization link goes to the client's human as a URL elicitation when
 * the client can show one, once per call: an answered prompt that still finds
 * the flow unfinished gets the outcome, not the same prompt again.
 */
const askToAuthorize = (caller: McpCaller, outcome: InvocationOutcome): ToolOutput | undefined => {
  if (outcome.status !== "authorization-required" || !caller.elicitation.url) return undefined
  if (caller.answered.has(authorizeInputKey)) return undefined
  const url = sessionLink(outcome.session.state)
  if (url === undefined) return undefined
  return {
    kind: "ask-url",
    key: authorizeInputKey,
    message:
      outcome.scopes === undefined
        ? `Authorize ${outcome.integration} so the agent can use it on your behalf.`
        : `${outcome.integration} needs more access for this call: ${outcome.scopes.join(", ")}. Authorize it to continue.`,
    url
  }
}

export type ToolRun = Effect.Effect<ToolOutput, GatewayError, GatewayOperationServices>

export interface AgentTool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly annotations: ToolAnnotations
  readonly inputSchema: Record<string, Json>
  /** Absent when the result is whatever the called tool returned. */
  readonly outputSchema?: Record<string, Json>
  readonly run: (caller: McpCaller, input: Json) => ToolRun
}

const jsonSchemaOf = (schema: Schema.Top): Record<string, Json> =>
  objectEntries(asJson(Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" }).schema))

const agentTool = <S extends Schema.Top & { readonly DecodingServices: never }>(definition: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly annotations: ToolAnnotations
  readonly input: S
  readonly output?: Schema.Top
  readonly run: (caller: McpCaller, input: S["Type"]) => ToolRun
}): AgentTool => {
  const decode = Schema.decodeUnknownEffect(definition.input)
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    annotations: definition.annotations,
    inputSchema: jsonSchemaOf(definition.input),
    ...whenPresentMap("outputSchema", definition.output, jsonSchemaOf),
    run: (caller, input) =>
      decode(input).pipe(
        Effect.mapError((failure) => InvalidInput.fromSchemaError("arguments", failure)),
        Effect.flatMap((decoded) => definition.run(caller, decoded))
      )
  }
}

const inline = (value: string, limit: number): string => {
  const collapsed = value.replace(/\s+/g, " ").trim()
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit)}…`
}

const mentionsKey = (value: Json, key: string): boolean =>
  Array.isArray(value)
    ? value.some((item) => mentionsKey(item, key))
    : isJsonObject(value)
      ? key in value || Object.values(value).some((nested) => mentionsKey(nested, key))
      : false

const filesUnsupported = new NotImplemented({
  feature: `Local file arguments (${localFileKey}) over MCP`,
  alternative: `Upload the bytes to POST /v1/blobs with this key and pass the ${blobHandleKey} handle it returns, or call the tool through the i CLI`
})

export const approvalMessage = (input: {
  readonly alias: string
  readonly tool: ToolName
  readonly arguments: Json
}): string => `Approve ${input.alias}.${input.tool}?\n\n${inline(JSON.stringify(input.arguments), 2_000)}`

const malformedAnswer = new InvalidInput({
  field: "approval answer",
  problem:
    "it carried fields the approval form does not ask for, so nothing was decided; the call still waits for a human"
})

const awaitsApproval =
  "Calls to this tool are held until a human approves them, unless a saved approval covers their arguments."

/** What an agent is told about a tool's approval gate; nothing for a tool that runs directly. */
export const approvalDescription = (decision: ToolDecision): string | undefined =>
  decision === "require_approval" ? awaitsApproval : undefined

/**
 * Records the human's in-client answer the way the dashboard records one, so
 * remembering saves the same approval. The approved call's outcome comes back
 * when it ran into an input round; a call decided elsewhere in the meantime
 * keeps that decision.
 */
export const decideInClient = (
  caller: McpCaller,
  answer: {
    readonly approvalId: ApprovalId
    readonly accepted: boolean
    readonly remember: boolean
    /** How the decision reached the gateway, recorded with who made it. */
    readonly how?: string
  }
): Effect.Effect<InvocationOutcome | undefined, never, GatewayOperationServices> =>
  Effect.gen(function* () {
    const dependencies = yield* invokeDependencies
    const config = yield* GatewayConfig
    return yield* capture(
      decideWaitingApproval(
        { store: dependencies.store, integrations: dependencies.integrations, retentionDays: config.retentionDays },
        {
          tenantId: caller.profile.tenantId,
          id: answer.approvalId,
          verdict: answer.accepted ? "approve" : "deny",
          decidedBy: `${caller.origin.caller.credentialName ?? caller.profile.name} (${answer.how ?? "in-client approval"})`,
          remember: answer.remember,
          relay: caller.interaction.relay
        }
      )
    ).pipe(
      Effect.catchTags({
        NotFound: () => Effect.succeed(undefined),
        ApprovalConflict: () => Effect.succeed(undefined),
        InvalidInput: () => Effect.succeed(undefined)
      })
    )
  })

/** Holds a repeat of a call that already waits for a human until they decide; false for a call held just now. */
const awaitEarlierCall = (caller: McpCaller, id: ApprovalId, calledAt: number) =>
  Effect.gen(function* () {
    const approval = yield* findProfileApproval(caller.profile, id)
    if (approval === undefined || approval.createdAt.getTime() >= calledAt) return false
    yield* awaitProfileApproval(caller.profile, id, longestApprovalWaitSeconds)
    return true
  })

const outputOf = (
  caller: McpCaller,
  alias: string,
  outcome: InvocationOutcome
): Effect.Effect<ToolOutput, GatewayError> =>
  Effect.gen(function* () {
    if (outcome.status === "input-required") {
      return { kind: "input-required", inputRequests: outcome.inputRequests, requestState: outcome.requestState }
    }
    if (outcome.status === "invalid") return yield* outcome.error
    if (outcome.status === "failed" && outcome.error !== undefined) return yield* outcome.error
    return askToAuthorize(caller, outcome) ?? { kind: "outcome", alias, outcome }
  })

/**
 * The one path every invocation takes, whether the agent called the tool by its
 * own name or reached it through `call_tool`.
 */
export const invokeTool = (
  caller: McpCaller,
  input: {
    readonly alias: string
    readonly tool: ToolName
    readonly arguments: Json
  }
): ToolRun =>
  Effect.gen(function* () {
    if (mentionsKey(input.arguments, localFileKey)) return yield* filesUnsupported
    const dependencies = yield* invokeDependencies
    const invoke = capture(
      invokeAsProfile(dependencies, {
        profile: caller.profile,
        origin: caller.origin,
        alias: input.alias,
        tool: input.tool,
        arguments: input.arguments,
        interaction: caller.interaction,
        ...whenPresent("subject", caller.subject)
      })
    )
    const calledAt = yield* Clock.currentTimeMillis
    const first = yield* invoke
    if (first.status === "pending" && caller.tasks) return { kind: "task", approvalId: first.approvalId }
    if (
      first.status === "pending" &&
      !caller.answered.has(approvalInputKey) &&
      (yield* awaitEarlierCall(caller, first.approvalId, calledAt))
    )
      return yield* outputOf(caller, input.alias, yield* invoke)
    const prompt = caller.approvalPrompt
    const inClient =
      first.status === "pending" && caller.profile.approvalMethod === "elicitation" && prompt.kind !== "unsupported"
    if (
      first.status === "pending" &&
      !inClient &&
      first.approvalUrl !== undefined &&
      caller.elicitation.url &&
      !caller.answered.has(approvalInputKey)
    ) {
      return {
        kind: "ask-url",
        key: approvalInputKey,
        message: `${approvalMessage(input)}\n\nOpen the link to approve or deny this call.`,
        url: first.approvalUrl
      }
    }
    if (inClient && prompt.kind === "unanswered") return { kind: "ask-approval", message: approvalMessage(input) }
    if (inClient && prompt.kind === "malformed") return yield* malformedAnswer
    const answered =
      inClient && prompt.kind === "answered" && prompt.action !== "cancel"
        ? { approvalId: first.approvalId, accepted: prompt.action === "accept", remember: prompt.remember }
        : undefined
    const decided = answered === undefined ? undefined : yield* decideInClient(caller, answered)
    const outcome = decided?.status === "input-required" ? decided : answered === undefined ? first : yield* invoke
    return yield* outputOf(caller, input.alias, outcome)
  })

const Limit = (longest: number) => Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: longest })))

const searchServicesTool = agentTool({
  name: "search_services",
  title: "Find a service to connect",
  description:
    "Find an outside service, such as Linear, GitHub or Stripe, when none of your tools does what the task needs. " +
    "Search by the service's name or domain. `known` are services this gateway holds already, with the accounts " +
    "connected to them; `found` are others you can connect. Connect one with connect_service.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: Schema.Struct({ query: Schema.NonEmptyString, limit: Limit(50) }),
  output: ServiceSearch,
  run: (caller, input) =>
    Effect.map(searchServices(caller.profile, { query: input.query, limit: PositiveInt.make(input.limit ?? 5) }), ok)
})

const lacking =
  "None of your tools does this yet. Search for the service by its name with search_services, then connect it " +
  "with connect_service."

const connectServiceTool = agentTool({
  name: "connect_service",
  title: "Connect a service",
  description:
    "Connect a service for your user, so its tools become yours to call. `service` is the id or the URL " +
    "search_services gave you. The user signs in through their browser; you never handle a password, key or token. " +
    "When the answer is waiting_for_user, end your turn with its link, and call this again with wait: true once " +
    "they say they are done. " +
    "`account` names the connection, for a second account of the same service. " +
    "Connecting what is connected already just returns its tools.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  input: Schema.Struct({
    service: Schema.String,
    account: Schema.optional(ConnectionName),
    wait: Schema.optional(Schema.Boolean)
  }),
  output: ServiceConnection,
  run: (caller, input) =>
    Effect.gen(function* () {
      const answer = caller.answered.get(authorizeInputKey)
      if (answer === "decline") {
        return ok({
          status: "declined",
          service: input.service,
          account: input.account ?? "default",
          next: "Your user chose not to connect it. Do not ask again unless they bring it up."
        } satisfies ServiceConnection)
      }
      const connection: ServiceConnection = yield* connectService(caller.profile, {
        service: input.service,
        account: input.account,
        wait: input.wait === true || answer === "accept"
      })
      if (connection.url !== undefined && caller.elicitation.url && answer === undefined && input.wait !== true) {
        return {
          kind: "ask-url",
          key: authorizeInputKey,
          message: `Connect ${connection.service} for the agent? You finish this in your browser.`,
          url: connection.url
        }
      }
      return ok(connection)
    })
})

const effectiveTools = (
  caller: McpCaller,
  filter: {
    readonly integration?: IntegrationSlug
    readonly connection?: ConnectionName
    readonly tool?: ToolName
  } = {},
  schemas = false
) =>
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const integrations = yield* Integrations
    const tools = yield* capture(
      listEffectiveTools(store, caller.profile.id, {
        schemas,
        integrations,
        ...filter
      })
    )
    return tools.filter(reachableBy(caller.subject))
  })

const searchToolsTool = agentTool({
  name: "search_tools",
  title: "Find a tool",
  description:
    "Find the tools you may call, by what they do or by their service. The best matches come first; without a query " +
    "it lists all. Read a tool's arguments with describe_tools before calling it with call_tool.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: Schema.Struct({
    query: Schema.optional(Schema.String),
    service: Schema.optional(IntegrationSlug),
    limit: Limit(500),
    offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
  }),
  output: Schema.Struct({
    tools: Schema.Array(ToolBrief),
    total: Schema.Int,
    next: Schema.optional(Schema.String)
  }),
  run: (caller, input) =>
    Effect.map(effectiveTools(caller, whenPresent("integration", input.service)), (tools) => {
      const matching = matchingTools(tools, input.query ?? "")
      const offset = input.offset ?? 0
      return ok({
        tools: toolBriefs(matching.slice(offset, offset + (input.limit ?? 20))),
        total: matching.length,
        ...whenPresent("next", matching.length === 0 && mayConnect(caller.profile) ? lacking : undefined)
      })
    })
})

/** The tool of that name, or which there are instead. */
const named = <T extends Pick<EffectiveTool, "alias" | "tool">>(
  tools: ReadonlyArray<T>,
  name: string
): Effect.Effect<T, NotFound> => {
  const found = tools.find((tool) => qualifiedName(tool) === name)
  if (found !== undefined) return Effect.succeed(found)
  const siblings = tools.filter(({ alias }) => name.startsWith(`${alias}__`)).map(qualifiedName)
  return Effect.fail(
    new NotFound({ resource: "tool", id: name, ...whenPresent("known", siblings.length === 0 ? undefined : siblings) })
  )
}

const describeToolsTool = agentTool({
  name: "describe_tools",
  title: "Show how to call tools",
  description:
    "Show how to call one or more tools: their arguments, the fields their result has (`?` can be missing), and " +
    "whether their calls wait for a human. Describe every tool you are about to use in one call.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: Schema.Struct({ names: Schema.NonEmptyArray(Schema.String).check(Schema.isMaxLength(20)) }),
  output: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        ...ToolBrief.fields,
        inputSchema: Schema.optional(Schema.Json),
        returns: Schema.optional(Schema.String)
      })
    )
  }),
  run: (caller, input) =>
    Effect.gen(function* () {
      const tools = yield* effectiveTools(caller)
      const found = yield* Effect.forEach(input.names, (name) =>
        Effect.flatMap(named(tools, name), ({ connection, tool }) =>
          Effect.flatMap(
            effectiveTools(caller, { integration: connection.integration, connection: connection.name, tool }, true),
            (described) => named(described, name)
          )
        )
      )
      return ok({
        tools: found.map((tool) => ({ name: qualifiedName(tool), needsApproval: false, ...briefTool(tool) }))
      })
    })
})

const callToolTool = agentTool({
  name: "call_tool",
  title: "Call a tool by name",
  description:
    "Call a tool by its name. Use this for a tool your own tool list does not show, such as one of a service you " +
    "just connected. Read its arguments with describe_tools first.",
  annotations: { openWorldHint: true },
  input: Schema.Struct({
    name: Schema.String,
    arguments: Schema.optional(Schema.Record(Schema.String, Schema.Json))
  }),
  run: (caller, input) =>
    Effect.gen(function* () {
      const store = yield* GatewayStoreService
      const tools = (yield* capture(listEffectiveTools(store, caller.profile.id))).filter(reachableBy(caller.subject))
      const { alias, tool } = yield* named(tools, input.name)
      return yield* invokeTool(caller, { alias, tool, arguments: input.arguments ?? {} })
    })
})

const checkApprovalTool = agentTool({
  name: "check_approval",
  title: "Follow a call that waits for approval",
  description:
    "Read a call that is waiting for a human, and its result once somebody approved it. waitSeconds holds the " +
    "answer until somebody decides, so there is no need to poll. A `question` means the approved call asks your user " +
    "something first: call the tool again with the same arguments, and your client puts it to them.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  input: Schema.Struct({
    approvalId: ApprovalId,
    waitSeconds: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: longestApprovalWaitSeconds }))
    )
  }),
  run: (caller, input) =>
    Effect.flatMap(awaitProfileApproval(caller.profile, input.approvalId, input.waitSeconds ?? 0), (approval) =>
      approval === undefined
        ? Effect.fail(new NotFound({ resource: "approval", id: input.approvalId }))
        : Effect.succeed(ok(briefApproval(approval)))
    )
})

/**
 * The gateway's own tools for a profile, beside its integrations' tools.
 * Connecting a service works however the profile's tools are found; calling by
 * name also covers an app that never refreshes the tool list it started with.
 */
export const agentToolsFor = (profile: Profile): ReadonlyArray<AgentTool> => {
  const connecting = mayConnect(profile)
  const searching = profile.mcpSurface === "discovery"
  return [
    ...(connecting ? [searchServicesTool, connectServiceTool] : []),
    ...(searching ? [searchToolsTool] : []),
    ...(connecting || searching ? [describeToolsTool, callToolTool] : []),
    ...(searching ? [checkApprovalTool] : [])
  ]
}
