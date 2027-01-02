import { Clock, Effect, Schema } from "effect"
import type { ToolAnnotations } from "@modelcontextprotocol/server"
import {
  ApprovalId,
  asJson,
  ConnectionName,
  InvalidInput,
  longestApprovalWaitSeconds,
  objectEntries,
  PositiveInt,
  privateAccount,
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
  ToolName
} from "@integragents/contracts"
import { decideWaitingApproval, invokeAsProfile } from "@integragents/gateway-core"
import type { CallOrigin, Interaction, OAuthActor } from "@integragents/gateway-core"
import { CliLogin, startCliLogin } from "./cli-login.ts"
import { connectService, searchServices, ServiceConnection, ServiceSearch, sessionLink } from "./agent-services.ts"
import { mayConnect } from "./mcp-instructions.ts"
import { capture } from "./observability.ts"
import { awaitProfileApproval, findProfileApproval, invokeDependencies } from "./operations.ts"
import type { GatewayOperationServices } from "./operations.ts"
import { GatewayConfig } from "./services.ts"

/** A tool call's outcome as the gateway tells it: never `invalid` or `input-required`, which leave by other paths. */
export type CallOutcome = Exclude<InvocationOutcome, { readonly status: "invalid" | "input-required" }>

export type ToolOutput =
  | { readonly kind: "result"; readonly value: JsonEncodable }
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

const ok = (value: JsonEncodable): ToolOutput => ({ kind: "result", value })

/**
 * What the human answered to an approval put to them inside the MCP client.
 * `remember` saves an approval for these exact arguments; an
 * answer carrying anything the form did not ask for is `malformed`.
 */
export type ApprovalPrompt =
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

export const approvalMessage = (input: {
  readonly alias: string
  readonly tool: ToolName
  readonly arguments: Json
}): string => `Approve ${input.alias}.${input.tool}?\n\n${JSON.stringify(input.arguments, null, 2)}`

const malformedAnswer = new InvalidInput({
  field: "approval answer",
  problem:
    "it carried fields the approval form does not ask for, so nothing was decided; the call still waits for a human"
})

export const awaitsApproval =
  "Calls to this tool are held until a human approves them, unless a saved approval covers their arguments."

/**
 * Records the human's in-client answer the way the dashboard records one, so
 * remembering saves the same approval. The approved call's outcome comes back
 * when it ran into an input round; a call decided elsewhere in the meantime
 * keeps that decision.
 */
export const decideInClient = Effect.fnUntraced(function* (
  caller: McpCaller,
  answer: {
    readonly approvalId: ApprovalId
    readonly accepted: boolean
    readonly remember: boolean
    /** How the decision reached the gateway, recorded with who made it. */
    readonly how?: string
  }
): Effect.fn.Return<InvocationOutcome | undefined, never, GatewayOperationServices> {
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
const awaitEarlierCall = Effect.fnUntraced(function* (caller: McpCaller, id: ApprovalId, calledAt: number) {
  const approval = yield* findProfileApproval(caller.profile, id)
  if (approval.createdAt.getTime() >= calledAt) return false
  yield* awaitProfileApproval(caller.profile, id, longestApprovalWaitSeconds)
  return true
})

const outputOf = Effect.fnUntraced(function* (
  caller: McpCaller,
  alias: string,
  outcome: InvocationOutcome
): Effect.fn.Return<ToolOutput, GatewayError> {
  if (outcome.status === "input-required") {
    return { kind: "input-required", inputRequests: outcome.inputRequests, requestState: outcome.requestState }
  }
  if (outcome.status === "invalid") return yield* outcome.error
  if (outcome.status === "failed" && outcome.error !== undefined && outcome.reply === undefined)
    return yield* outcome.error
  return askToAuthorize(caller, outcome) ?? { kind: "outcome", alias, outcome }
})

export const invokeTool = (
  caller: McpCaller,
  input: {
    readonly alias: string
    readonly tool: ToolName
    readonly arguments: Json
  }
): ToolRun =>
  Effect.gen(function* () {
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
      first.status === "pending" && caller.profile.approvalMethod === "elicitation" && caller.elicitation.form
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

const searchServicesTool = agentTool({
  name: "search_services",
  title: "Find a service to connect",
  description:
    "Find an outside service, such as Linear, GitHub or Stripe, when none of your tools does what the task needs. " +
    "Search by the service's name or domain. `known` are services this gateway holds already, with the accounts " +
    "connected to them; `found` are others you can connect. Connect one with connect_service.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: Schema.Struct({
    query: Schema.NonEmptyString,
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })))
  }),
  output: ServiceSearch,
  run: (caller, input) =>
    Effect.map(searchServices(caller, { query: input.query, limit: PositiveInt.make(input.limit ?? 5) }), ok)
})

const connectServiceTool = agentTool({
  name: "connect_service",
  title: "Connect a service",
  description:
    "Connect a service for your user, so its tools become yours to call. `service` is the id or the URL " +
    "search_services gave you. The user signs in through their browser; you never handle a password, key or token. " +
    "When the answer is waiting_for_user, end your turn with its link, and call this again with wait: true once " +
    "they say they are done. " +
    "Without `account` you get the one your user has, or a new one of their own. Name an `account`, such as work, to " +
    "add a second one. Set `shared` only when your user wants everybody on the gateway to use the account. " +
    "Connecting what is connected already just returns its tools.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  input: Schema.Struct({
    service: Schema.String,
    account: Schema.optional(ConnectionName),
    shared: Schema.optional(Schema.Boolean),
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
          account: input.account ?? privateAccount,
          next: "Your user chose not to connect it. Do not ask again unless they bring it up."
        } satisfies ServiceConnection)
      }
      const connection: ServiceConnection = yield* connectService(caller, {
        service: input.service,
        account: input.account,
        shared: input.shared,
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

const setUpCliTool = (actor: OAuthActor): AgentTool =>
  agentTool({
    name: "set_up_cli",
    title: "Set up the i command",
    description:
      "Get the commands that install `i` on the machine you have a shell on and log it in to this gateway with the " +
      "access you have here. `i` calls the same tools from a shell: use it to send a local file to a tool, to save a " +
      "file a tool returns, or to chain and repeat calls. Run `i whoami` first: if it names this gateway you need " +
      "nothing, and if it names another one, ask your user before you switch it.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    input: Schema.Struct({}),
    output: CliLogin,
    run: ({ profile }) => Effect.map(startCliLogin(profile, actor), ok)
  })

/** The gateway's own tools for a profile, beside its integrations' tools; `cliFor` is the app `i` may be set up for. */
export const agentToolsFor = (profile: Profile, cliFor: OAuthActor | undefined): ReadonlyArray<AgentTool> => [
  ...(mayConnect(profile) ? [searchServicesTool, connectServiceTool] : []),
  ...(cliFor === undefined ? [] : [setUpCliTool(cliFor)])
]
