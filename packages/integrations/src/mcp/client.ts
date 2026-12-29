import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client"
import type {
  CallToolRequest,
  Client,
  GetPromptResult,
  InputRequiredResult as InputRequired,
  ReadResourceResult,
  RequestOptions,
  Tool
} from "@modelcontextprotocol/client"
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills"
import { Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { InputAsked, McpError } from "../errors.ts"
import type { EventsRefused } from "../errors.ts"
import { Egress, gatewayUserAgent } from "../egress/egress.ts"
import { OAuthProtocol } from "../oauth/protocol.ts"
import { whenPresent, whenTrue } from "@integragents/contracts"
import { asJson, isJsonObject, objectEntries, type Json, type JsonObject } from "@integragents/contracts"
import {
  BlobResourceContents,
  ClientCapabilityRequired,
  FilledPrompt,
  InputRequests,
  InvalidInput,
  McpEra,
  NotFound,
  PromptEntry,
  PromptLinkBlock,
  PromptMediaBlock,
  PromptResourceBlock,
  PromptTextBlock,
  ResourceEntry,
  ResourceTemplateEntry,
  SkillEntry,
  TextResourceContents,
  ToolIcon,
  ToolMeta
} from "@integragents/contracts"
import type { ResourceContents } from "@integragents/contracts"
import type { InputAnswer, InputRound, McpProbe } from "@integragents/contracts"
import type {
  EventPoll,
  EventPollResult,
  EventSubscribe,
  EventSubscription,
  EventTypeDescriptor,
  EventUnsubscribe
} from "@integragents/contracts"
import { listEventTypes, pollEvents, subscribeEvents, unsubscribeEvents, wireMeta } from "./events.ts"
import { probeServer } from "./discovery.ts"
import { asMcpError, gatewayCapabilities, sessionPool } from "./session.ts"
import type { McpCredential, McpServer, SessionFailure } from "./session.ts"

export type { McpCredential, McpServer } from "./session.ts"

const McpToolAnnotations = Schema.Struct({
  title: Schema.optional(Schema.String),
  readOnlyHint: Schema.optional(Schema.Boolean),
  destructiveHint: Schema.optional(Schema.Boolean),
  idempotentHint: Schema.optional(Schema.Boolean),
  openWorldHint: Schema.optional(Schema.Boolean)
})

export const McpToolDefinition = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  inputSchema: Schema.optional(Schema.Json),
  outputSchema: Schema.optional(Schema.Json),
  annotations: Schema.optional(McpToolAnnotations),
  icons: Schema.optional(Schema.Array(ToolIcon)),
  _meta: Schema.optional(ToolMeta)
})
export type McpToolDefinition = typeof McpToolDefinition.Type

const decodeTools = Schema.decodeUnknownEffect(Schema.Array(McpToolDefinition))

const decodeResources = Schema.decodeUnknownEffect(Schema.Array(ResourceEntry.pipe(Schema.encodeKeys(wireMeta))))
const decodeSkills = Schema.decodeUnknownEffect(Schema.Array(SkillEntry.pipe(Schema.encodeKeys(wireMeta))))
const decodeTemplates = Schema.decodeUnknownEffect(
  Schema.Array(ResourceTemplateEntry.pipe(Schema.encodeKeys(wireMeta)))
)
const WireContents = Schema.Union([
  TextResourceContents.pipe(Schema.encodeKeys(wireMeta)),
  BlobResourceContents.pipe(Schema.encodeKeys(wireMeta))
])
const decodeContents = Schema.decodeUnknownEffect(Schema.Array(WireContents))
const decodePrompts = Schema.decodeUnknownEffect(Schema.Array(PromptEntry.pipe(Schema.encodeKeys(wireMeta))))
const WireBlock = Schema.Union([
  PromptTextBlock.pipe(Schema.encodeKeys(wireMeta)),
  PromptMediaBlock.pipe(Schema.encodeKeys(wireMeta)),
  Schema.Struct({ ...PromptResourceBlock.fields, resource: WireContents }).pipe(Schema.encodeKeys(wireMeta)),
  PromptLinkBlock.pipe(Schema.encodeKeys(wireMeta))
])
const decodeFilledPrompt = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...FilledPrompt.fields,
    messages: Schema.Array(Schema.Struct({ role: Schema.Literals(["user", "assistant"]), content: WireBlock }))
  }).pipe(Schema.encodeKeys(wireMeta))
)

const unreadable = (endpoint: string, detail: string) => (cause: Schema.SchemaError) =>
  new McpError({ endpoint, reason: "protocol", detail, cause })
const decodeJson = Schema.decodeUnknownEffect(Schema.Json)

export interface McpToolListing {
  readonly tools: ReadonlyArray<McpToolDefinition>
  readonly era: McpEra
  /** What the server tells its clients about using it; empty when it says nothing. */
  readonly instructions: string
  /** How long the server said its list stays fresh; 2025-era servers say nothing. */
  readonly ttlMs: Option.Option<number>
  /**
   * The event types it lists (MCP Events), read in the same session; none
   * from a server without the extension, and `None` when it offers them but
   * `events/list` failed, so a stored listing is kept rather than emptied.
   */
  readonly eventTypes: Option.Option<ReadonlyArray<EventTypeDescriptor>>
}

const ListingFreshness = Schema.Struct({ ttlMs: Schema.optional(Schema.Number) })
const decodeFreshness = Schema.decodeUnknownOption(ListingFreshness)

const callArguments = (input: Json): JsonObject | undefined => (isJsonObject(input) ? input : undefined)

/** A tool as the catalog keeps it; its schema says which arguments also travel as headers. */
export interface CalledTool {
  readonly name: string
  readonly inputSchema: Json | undefined
}

/** What the SDK reads those headers from. The output schema stays out: judging the answer is the caller's part. */
const toolDefinitionOf = ({ name, inputSchema }: CalledTool): Tool => {
  const declared = inputSchema !== undefined && isJsonObject(inputSchema) ? objectEntries(inputSchema) : undefined
  return { name, inputSchema: { ...declared, type: "object" } }
}

/** JSON-RPC's `HeaderMismatch`: the headers sent are not those the tool's current schema calls for. */
const headerMismatch = -32020

/** Sends the call, and once more by the tool's current schema when the server says the stored one is out of date. */
const callWithHeaders = async (
  open: Client,
  tool: CalledTool,
  params: CallToolRequest["params"],
  options: RequestOptions & { readonly allowInputRequired: true }
) => {
  const send = (definition: Tool) => open.callTool(params, { ...options, toolDefinition: definition })
  try {
    return await send(toolDefinitionOf(tool))
  } catch (cause) {
    if (!(cause instanceof ProtocolError) || cause.code !== headerMismatch) throw cause
    const { tools } = await open.listTools(undefined, {
      ...whenPresent("signal", options.signal),
      cacheMode: "refresh"
    })
    const current = tools.find(({ name }) => name === tool.name)
    if (current === undefined) throw cause
    return await send(toolDefinitionOf({ name: current.name, inputSchema: asJson(current.inputSchema) }))
  }
}

/** A tool call's outcome: its result, or a round of input it needs first (MCP 2026-07-28 `input_required`). */
export type McpCallResult = {
  /** The server said its tool list is no longer what it was. */
  readonly toolsChanged: boolean
} & (
  | { readonly kind: "complete"; readonly result: Json }
  | { readonly kind: "input-required"; readonly round: InputRound }
)

const InputRequiredResult = Schema.Struct({
  resultType: Schema.Literal("input_required"),
  inputRequests: Schema.optional(InputRequests),
  requestState: Schema.optional(Schema.String)
})
const decodeInputRequiredResult = Schema.decodeUnknownOption(InputRequiredResult)

type PromptOrResource = GetPromptResult | ReadResourceResult | InputRequired

/** The round of input a result asks for; none when the result is what was asked of the server. */
const askedRound = (result: Json | PromptOrResource): Option.Option<InputRound> =>
  Option.map(decodeInputRequiredResult(result), ({ inputRequests, requestState }) => ({
    inputRequests: inputRequests ?? {},
    ...whenPresent("requestState", requestState)
  }))

const failWhenAsked = (endpoint: string) => (result: PromptOrResource) =>
  Option.match(askedRound(result), {
    onNone: () => Effect.void,
    onSome: (round) => Effect.fail(new InputAsked({ endpoint, round }))
  })

/** How the caller of a request can put a server's question to a person. */
export interface CallerElicitation {
  readonly form: boolean
  readonly url: boolean
}

/** What a server may ask the caller of a tool, prompt or resource; everything unless the caller's app says otherwise. */
export const ElicitationSupport = Context.Reference<CallerElicitation>(
  "@integragents/integrations/ElicitationSupport",
  { defaultValue: () => ({ form: true, url: true }) }
)

/** A 2026-07-28 request states what its client can do, which here is what the caller's app can. */
const statedCapabilities = (open: Client, { form, url }: CallerElicitation) => {
  if (open.getProtocolEra() !== "modern" || (form && url)) return {}
  const modes = { ...whenTrue(form, () => ({ form: {} })), ...whenTrue(url, () => ({ url: {} })) }
  const capabilities = { ...gatewayCapabilities, ...whenTrue(form || url, () => ({ elicitation: modes })) }
  return { _meta: { [CLIENT_CAPABILITIES_META_KEY]: capabilities } }
}

/** A round's answer among the params of the request it continues. */
const answerParams = (answer: InputAnswer | undefined) => ({
  ...whenPresent("inputResponses", answer?.inputResponses),
  ...whenPresent("requestState", answer?.requestState)
})

/** A refusal handed back the way a tool reports its own error, so the caller can fix its arguments. */
const refusalResult = (message: string): Json => ({
  content: [{ type: "text", text: message }],
  isError: true
})

const refusedWith = ({ rpc }: SessionFailure, codes: ReadonlyArray<number>): boolean =>
  Option.exists(rpc, ({ code }) => codes.includes(code))

const unlessCapabilityRequired =
  <A, E>(subject: string, otherwise: (failed: SessionFailure) => Effect.Effect<A, E>) =>
  (failed: SessionFailure): Effect.Effect<A, E | ClientCapabilityRequired> =>
    Option.match(failed.requiredCapabilities, {
      onNone: () => otherwise(failed),
      onSome: (capabilities) => Effect.fail(new ClientCapabilityRequired({ subject, capabilities }))
    })

/** Servers before 2026-07-28 say with the second code that they have no such resource. */
const unknownResourceCodes = [ProtocolErrorCode.InvalidParams, ProtocolErrorCode.ResourceNotFound]

const resourceFailure =
  (endpoint: string, uri: string) =>
  (failed: SessionFailure): Effect.Effect<never, McpError | NotFound | ClientCapabilityRequired> =>
    refusedWith(failed, unknownResourceCodes)
      ? Effect.fail(new NotFound({ resource: "resource", id: uri }))
      : unlessCapabilityRequired(uri, asMcpError(endpoint, Option.some(`resources/read ${uri}`)))(failed)

/** Invalid params are the prompt's name or its arguments, both the caller's to change. */
const promptFailure =
  (endpoint: string, name: string) =>
  (failed: SessionFailure): Effect.Effect<never, McpError | InvalidInput | ClientCapabilityRequired> =>
    refusedWith(failed, [ProtocolErrorCode.InvalidParams])
      ? Effect.fail(new InvalidInput({ field: `prompt ${name}`, problem: failed.detail }))
      : unlessCapabilityRequired(name, asMcpError(endpoint, Option.some(`prompts/get ${name}`)))(failed)

const decodeEra = (endpoint: string, client: Client) =>
  Schema.decodeUnknownEffect(McpEra)(client.getProtocolEra()).pipe(
    Effect.mapError(unreadable(endpoint, "the session negotiated no protocol era"))
  )

/** How far a running call has come, as its server reports it. */
export interface CallProgress {
  readonly progress: number
  readonly total?: number | undefined
  readonly message?: string | undefined
}

/** Who hears of a tool call's progress; nobody unless its caller asked to. */
export const ProgressListener = Context.Reference<((progress: CallProgress) => void) | undefined>(
  "@integragents/integrations/ProgressListener",
  { defaultValue: () => undefined }
)

/** How long a server may take, connecting included, to say what it serves: a profile's listing waits for the slowest. */
const listTimeout = Duration.seconds(10)

const withinListTimeout =
  (method: string) =>
  <A>(listing: Effect.Effect<A, McpError>, { endpoint }: McpServer): Effect.Effect<A, McpError> =>
    Effect.timeoutOrElse(listing, {
      duration: listTimeout,
      orElse: () =>
        Effect.fail(
          new McpError({ endpoint, reason: "timeout", detail: `${method}: the server did not answer in time` })
        )
    })

export class McpClient extends Context.Service<
  McpClient,
  {
    readonly probe: (endpoint: string) => Effect.Effect<McpProbe, McpError>
    readonly listTools: (
      server: McpServer,
      credential: Option.Option<McpCredential>
    ) => Effect.Effect<McpToolListing, McpError>
    /** Everything the server lists as a resource, across every page; nothing from a server that serves none. */
    readonly listResources: (
      server: McpServer,
      credential: Option.Option<McpCredential>
    ) => Effect.Effect<ReadonlyArray<ResourceEntry>, McpError>
    /** The templates of the resources the server serves without listing each one. */
    readonly listResourceTemplates: (
      server: McpServer,
      credential: Option.Option<McpCredential>
    ) => Effect.Effect<ReadonlyArray<ResourceTemplateEntry>, McpError>
    readonly listPrompts: (
      server: McpServer,
      credential: Option.Option<McpCredential>
    ) => Effect.Effect<ReadonlyArray<PromptEntry>, McpError>
    readonly getPrompt: (
      server: McpServer,
      credential: Option.Option<McpCredential>,
      name: string,
      input: Readonly<Record<string, string>>,
      answer?: InputAnswer
    ) => Effect.Effect<FilledPrompt, McpError | InvalidInput | InputAsked | ClientCapabilityRequired>
    readonly readResource: (
      server: McpServer,
      credential: Option.Option<McpCredential>,
      uri: string,
      answer?: InputAnswer
    ) => Effect.Effect<ReadonlyArray<ResourceContents>, McpError | NotFound | InputAsked | ClientCapabilityRequired>
    /** The skills the server publishes (MCP Skills extension); none from a server without the extension. */
    readonly listSkills: (
      server: McpServer,
      credential: Option.Option<McpCredential>
    ) => Effect.Effect<ReadonlyArray<SkillEntry>, McpError>
    /** One skill by the URI of its `SKILL.md`; none when the server does not serve it. */
    readonly getSkill: (
      server: McpServer,
      credential: Option.Option<McpCredential>,
      uri: string
    ) => Effect.Effect<Option.Option<SkillEntry>, McpError>
    readonly pollEvents: (
      server: McpServer,
      credential: Option.Option<McpCredential>,
      poll: EventPoll
    ) => Effect.Effect<EventPollResult, McpError | EventsRefused>
    readonly subscribeEvents: (
      server: McpServer,
      credential: Option.Option<McpCredential>,
      subscribe: EventSubscribe
    ) => Effect.Effect<EventSubscription, McpError | EventsRefused>
    readonly unsubscribeEvents: (
      server: McpServer,
      credential: Option.Option<McpCredential>,
      unsubscribe: EventUnsubscribe
    ) => Effect.Effect<void, McpError | EventsRefused>
    /** One round of a call; `answer` continues the round a previous call ended with. */
    readonly callTool: (
      server: McpServer,
      credential: Option.Option<McpCredential>,
      tool: CalledTool,
      input: Json,
      answer?: InputAnswer
    ) => Effect.Effect<McpCallResult, McpError | ClientCapabilityRequired>
  }
>()("@integragents/integrations/McpClient") {
  static readonly layer: Layer.Layer<McpClient, never, Egress | HttpClient.HttpClient> = Layer.effect(
    McpClient,
    Effect.gen(function* () {
      const egress = yield* Egress
      const protocol = yield* OAuthProtocol
      const sessions = yield* sessionPool(egress.fetch)
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.setHeader("user-agent", gatewayUserAgent))
      )

      const listTools = Effect.fn("McpClient.listTools")(
        (server: McpServer, credential: Option.Option<McpCredential>) =>
          sessions.withClient(server, credential, (session) =>
            Effect.gen(function* () {
              const era = yield* decodeEra(server.endpoint, session.client)
              const listed = yield* session
                .run((open, signal) => open.listTools(undefined, { signal, cacheMode: "refresh" }))
                .pipe(Effect.catchTag("SessionFailure", asMcpError(server.endpoint, Option.some("tools/list"))))
              const ttlMs = Option.flatMap(decodeFreshness(listed), (freshness) =>
                Option.fromNullishOr(freshness.ttlMs)
              )
              const tools = yield* decodeTools(listed.tools).pipe(
                Effect.mapError(unreadable(server.endpoint, "tools/list returned an unreadable tool"))
              )
              // The list just read is newer than any change the server announced before it.
              session.toolsChanged()
              const eventTypes = yield* listEventTypes(session, server.endpoint).pipe(
                Effect.map(Option.some),
                Effect.catch((failure) =>
                  Effect.logWarning("events/list failed; keeping the stored event types", failure).pipe(
                    Effect.annotateLogs({ "mcp.endpoint": server.endpoint }),
                    Effect.as(Option.none<ReadonlyArray<EventTypeDescriptor>>())
                  )
                )
              )
              return { tools, era, instructions: session.client.getInstructions() ?? "", ttlMs, eventTypes }
            })
          )
      )

      const probe = Effect.fn("McpClient.probe")(probeServer(client, protocol, sessions))

      const listResources = Effect.fn("McpClient.listResources")(
        (server: McpServer, credential: Option.Option<McpCredential>) =>
          sessions.withClient(server, credential, (session) =>
            session
              .run(async (open, signal) =>
                open.getServerCapabilities()?.resources === undefined
                  ? []
                  : (await open.listResources(undefined, { signal, cacheMode: "refresh" })).resources
              )
              .pipe(
                Effect.catchTag("SessionFailure", asMcpError(server.endpoint, Option.some("resources/list"))),
                Effect.flatMap((listed) =>
                  decodeResources(listed).pipe(
                    Effect.mapError(unreadable(server.endpoint, "resources/list returned an unreadable resource"))
                  )
                )
              )
          ),
        withinListTimeout("resources/list")
      )

      const listResourceTemplates = Effect.fn("McpClient.listResourceTemplates")(
        (server: McpServer, credential: Option.Option<McpCredential>) =>
          sessions.withClient(server, credential, (session) =>
            session
              .run(async (open, signal) =>
                open.getServerCapabilities()?.resources === undefined
                  ? []
                  : (await open.listResourceTemplates(undefined, { signal, cacheMode: "refresh" })).resourceTemplates
              )
              .pipe(
                Effect.catchTag("SessionFailure", asMcpError(server.endpoint, Option.some("resources/templates/list"))),
                Effect.flatMap((listed) =>
                  decodeTemplates(listed).pipe(
                    Effect.mapError(
                      unreadable(server.endpoint, "resources/templates/list returned an unreadable template")
                    )
                  )
                )
              )
          ),
        withinListTimeout("resources/templates/list")
      )

      const listPrompts = Effect.fn("McpClient.listPrompts")(
        (server: McpServer, credential: Option.Option<McpCredential>) =>
          sessions.withClient(server, credential, (session) =>
            session
              .run(async (open, signal) =>
                open.getServerCapabilities()?.prompts === undefined
                  ? []
                  : (await open.listPrompts(undefined, { signal, cacheMode: "refresh" })).prompts
              )
              .pipe(
                Effect.catchTag("SessionFailure", asMcpError(server.endpoint, Option.some("prompts/list"))),
                Effect.flatMap((listed) =>
                  decodePrompts(listed).pipe(
                    Effect.mapError(unreadable(server.endpoint, "prompts/list returned an unreadable prompt"))
                  )
                )
              )
          ),
        withinListTimeout("prompts/list")
      )

      const getPrompt = Effect.fn("McpClient.getPrompt")(
        (
          server: McpServer,
          credential: Option.Option<McpCredential>,
          name: string,
          input: Readonly<Record<string, string>>,
          answer?: InputAnswer
        ) =>
          Effect.flatMap(ElicitationSupport, (elicitation) =>
            sessions.withClient(server, credential, (session) =>
              session
                .run((open, signal) =>
                  open.getPrompt(
                    {
                      name,
                      arguments: { ...input },
                      ...answerParams(answer),
                      ...statedCapabilities(open, elicitation)
                    },
                    { signal, allowInputRequired: true }
                  )
                )
                .pipe(
                  Effect.catchTag("SessionFailure", promptFailure(server.endpoint, name)),
                  Effect.tap(failWhenAsked(server.endpoint)),
                  Effect.flatMap((filled) =>
                    decodeFilledPrompt(filled).pipe(
                      Effect.mapError(unreadable(server.endpoint, `prompts/get ${name} returned an unreadable prompt`))
                    )
                  )
                )
            )
          )
      )

      const readResource = Effect.fn("McpClient.readResource")(
        (server: McpServer, credential: Option.Option<McpCredential>, uri: string, answer?: InputAnswer) =>
          Effect.flatMap(ElicitationSupport, (elicitation) =>
            sessions.withClient(server, credential, (session) =>
              session
                .run((open, signal) =>
                  open.readResource(
                    { uri, ...answerParams(answer), ...statedCapabilities(open, elicitation) },
                    { signal, cacheMode: "bypass", allowInputRequired: true }
                  )
                )
                .pipe(
                  Effect.catchTag("SessionFailure", resourceFailure(server.endpoint, uri)),
                  Effect.tap(failWhenAsked(server.endpoint)),
                  Effect.flatMap(({ contents }) =>
                    decodeContents(contents).pipe(
                      Effect.mapError(unreadable(server.endpoint, `resources/read ${uri} returned unreadable contents`))
                    )
                  )
                )
            )
          )
      )

      const callTool = Effect.fn("McpClient.callTool")(
        (
          server: McpServer,
          credential: Option.Option<McpCredential>,
          tool: CalledTool,
          input: Json,
          answer?: InputAnswer
        ) =>
          Effect.flatMap(Effect.all([ProgressListener, ElicitationSupport]), ([onprogress, elicitation]) =>
            sessions.withClient(server, credential, (session) =>
              session
                .run((open, signal) =>
                  callWithHeaders(
                    open,
                    tool,
                    {
                      name: tool.name,
                      ...whenPresent("arguments", callArguments(input)),
                      ...answerParams(answer),
                      ...statedCapabilities(open, elicitation)
                    },
                    {
                      allowInputRequired: true,
                      signal,
                      ...whenPresent("onprogress", onprogress),
                      resetTimeoutOnProgress: onprogress !== undefined
                    }
                  )
                )
                .pipe(
                  Effect.catchTag(
                    "SessionFailure",
                    unlessCapabilityRequired(tool.name, (failed) =>
                      Option.match(failed.refusal, {
                        onSome: (message) => Effect.succeed(refusalResult(message)),
                        onNone: () => asMcpError(server.endpoint, Option.some(`tools/call ${tool.name}`))(failed)
                      })
                    )
                  ),
                  Effect.flatMap((result) =>
                    decodeJson(result).pipe(
                      Effect.mapError(unreadable(server.endpoint, `tools/call ${tool.name} returned a non-JSON result`))
                    )
                  ),
                  Effect.map((result) =>
                    Option.match(askedRound(result), {
                      onNone: (): McpCallResult => ({
                        kind: "complete",
                        result,
                        toolsChanged: session.toolsChanged()
                      }),
                      onSome: (round): McpCallResult => ({
                        kind: "input-required",
                        round,
                        toolsChanged: session.toolsChanged()
                      })
                    })
                  )
                )
            )
          )
      )

      const listSkills = Effect.fn("McpClient.listSkills")(
        (server: McpServer, credential: Option.Option<McpCredential>) =>
          sessions.withClient(server, credential, (session) =>
            session
              .run(async (open, signal) => {
                const skills = new SkillsClient(open, { skipInvalid: true })
                return skills.supported ? (await skills.list(undefined, { signal })).skills : []
              })
              .pipe(
                Effect.catchTag("SessionFailure", asMcpError(server.endpoint, Option.some("skills/list"))),
                Effect.flatMap((listed) =>
                  decodeSkills(listed).pipe(
                    Effect.mapError(unreadable(server.endpoint, "skills/list returned an unreadable skill"))
                  )
                )
              )
          ),
        withinListTimeout("skills/list")
      )

      const getSkill = Effect.fn("McpClient.getSkill")(
        (server: McpServer, credential: Option.Option<McpCredential>, uri: string) =>
          sessions.withClient(server, credential, (session) =>
            session
              .run(async (open, signal) => {
                const skills = new SkillsClient(open)
                return skills.supported ? [(await skills.get(uri, { signal })).skill] : []
              })
              .pipe(
                Effect.catchTag("SessionFailure", (failed) =>
                  Option.isSome(failed.refusal)
                    ? Effect.succeed([])
                    : asMcpError(server.endpoint, Option.some(`skills/get ${uri}`))(failed)
                ),
                Effect.flatMap((found) =>
                  decodeSkills(found).pipe(
                    Effect.mapError(unreadable(server.endpoint, `skills/get ${uri} returned an unreadable skill`))
                  )
                ),
                Effect.map((skills) => Option.fromNullishOr(skills[0]))
              )
          )
      )

      const pollEventsFn = Effect.fn("McpClient.pollEvents")(
        (server: McpServer, credential: Option.Option<McpCredential>, poll: EventPoll) =>
          sessions.withClient(server, credential, (session) => pollEvents(session, server.endpoint, poll))
      )

      const subscribeEventsFn = Effect.fn("McpClient.subscribeEvents")(
        (server: McpServer, credential: Option.Option<McpCredential>, subscribe: EventSubscribe) =>
          sessions.withClient(server, credential, (session) => subscribeEvents(session, server.endpoint, subscribe))
      )

      const unsubscribeEventsFn = Effect.fn("McpClient.unsubscribeEvents")(
        (server: McpServer, credential: Option.Option<McpCredential>, unsubscribe: EventUnsubscribe) =>
          sessions.withClient(server, credential, (session) => unsubscribeEvents(session, server.endpoint, unsubscribe))
      )

      return {
        probe,
        listTools,
        listResources,
        listResourceTemplates,
        readResource,
        listPrompts,
        getPrompt,
        listSkills,
        getSkill,
        pollEvents: pollEventsFn,
        subscribeEvents: subscribeEventsFn,
        unsubscribeEvents: unsubscribeEventsFn,
        callTool
      }
    })
  ).pipe(Layer.provide(OAuthProtocol.layer))
}
