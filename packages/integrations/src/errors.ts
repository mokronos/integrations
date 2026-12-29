import { Effect, Schema } from "effect"
import {
  InputRound,
  OAuthFailed,
  OAuthFailureReason,
  serverHost,
  ToolReply,
  UpstreamFailure
} from "@integragents/contracts"
import { unrelayableInputMessage } from "./mcp/unrelayable-input.ts"

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
  /** The tool that had already run when this failed. */
  toolRan: Schema.optional(Schema.String)
}) {}

/** Marks a storage failure that comes once `tool` has run, so that nobody is told to make the call again. */
export const savingResultOf =
  (tool: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | StorageError, R> =>
    Effect.mapError(effect, (failure) =>
      failure instanceof StorageError
        ? new StorageError({ message: failure.message, cause: failure.cause, toolRan: tool })
        : failure
    )

export const InvocationFailure = Schema.Literals([
  "unknown_argument",
  "missing_argument",
  "invalid_argument",
  "network",
  "timeout",
  "upstream_status",
  "tool_error"
])
export type InvocationFailure = typeof InvocationFailure.Type

/** A tool call that failed in its source. `detail` is bounded and never holds a credential. */
export class InvocationError extends Schema.TaggedError<InvocationError>()("InvocationError", {
  code: InvocationFailure,
  detail: Schema.String,
  status: Schema.optional(Schema.Number),
  /** The arguments an `unknown_argument`, `missing_argument` or `invalid_argument` failure is about. */
  arguments: Schema.optional(Schema.Array(Schema.String)),
  /** The upstream's JSON error body, when it is small enough to pass on whole. */
  upstreamError: Schema.optional(Schema.Json),
  /** The whole answer of an MCP tool that reported its own failure. */
  reply: Schema.optional(ToolReply)
}) {
  override get message(): string {
    return `${this.code}: ${this.detail}`
  }
}

export class SpecError extends Schema.TaggedError<SpecError>()("SpecError", {
  source: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return `Could not load specification ${withoutTypedCredentials(this.source)}: ${this.detail}`
  }
}

export class McpError extends Schema.TaggedError<McpError>()("McpError", {
  endpoint: Schema.String,
  /**
   * `refused` carries the server's own answer to the request; every other
   * reason is decided from status codes, headers and error types, never from
   * response text.
   */
  reason: UpstreamFailure,
  detail: Schema.String,
  status: Schema.optional(Schema.Number),
  /** The scopes an `insufficient_scope` challenge said the call needs. */
  requiredScopes: Schema.optional(Schema.Array(Schema.String)),
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return `MCP server ${serverHost(this.endpoint)}: ${this.detail}`
  }
}

/** A prompt or resource its server gives only once a person has answered what it asks (MCP `input_required`). */
export class InputAsked extends Schema.TaggedError<InputAsked>()("InputAsked", {
  endpoint: Schema.String,
  round: InputRound
}) {
  override get message(): string {
    const { inputRequests } = this.round
    return `MCP server ${serverHost(this.endpoint)}: ${unrelayableInputMessage(inputRequests)}`
  }
}

/**
 * Why an MCP server turned down an `events/*` request, from the JSON-RPC
 * codes SEP-3415 gives them (provisional until the extension is final).
 * `not_found` and `unsupported` mean list the event types again and
 * resubscribe; `forbidden` means stop.
 */
export const EventsRefusal = Schema.Literals([
  "invalid_params",
  "not_found",
  "forbidden",
  "resource_exhausted",
  "unsupported",
  "callback_endpoint"
])
export type EventsRefusal = typeof EventsRefusal.Type

export const eventsRefusalCodes: ReadonlyMap<number, EventsRefusal> = new Map([
  [-32602, "invalid_params"],
  [-32023, "not_found"],
  [-32024, "forbidden"],
  [-32025, "resource_exhausted"],
  [-32026, "unsupported"],
  [-32027, "callback_endpoint"]
])

/** An `events/*` request the server refused. `detail` is its bounded message; `data` its typed error data. */
export class EventsRefused extends Schema.TaggedError<EventsRefused>()("EventsRefused", {
  endpoint: Schema.String,
  method: Schema.String,
  refusal: EventsRefusal,
  code: Schema.Number,
  detail: Schema.String,
  data: Schema.optional(Schema.Json)
}) {
  override get message(): string {
    return `${this.method} on ${serverHost(this.endpoint)} was refused (${this.refusal}): ${this.detail}`
  }
}

/** What went wrong, never the provider's response body, a token, or the request. */
export class OAuthError extends Schema.TaggedError<OAuthError>()("OAuthError", {
  stage: Schema.Literals(["discover", "register", "start", "complete", "refresh"]),
  reason: OAuthFailureReason,
  detail: Schema.String
}) {
  override get message(): string {
    return `OAuth ${this.stage} failed: ${this.detail}`
  }
}

/** What a caller is told of an OAuth failure; `integration` names what it was for, which the failure does not know. */
export const fromOAuthError = (failure: OAuthError, integration: string): OAuthFailed =>
  new OAuthFailed({
    integration,
    stage: failure.stage === "complete" ? "exchange" : failure.stage,
    reason: failure.reason,
    detail: failure.detail
  })

const detailLimit = 400

export const describeCause = (cause: unknown): string => {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.length <= detailLimit
    ? message
    : `${message.slice(0, detailLimit)}… (${message.length} characters, truncated)`
}

/** Names of query parameters whose value no failure shows. */
const credentialName = /secret|token|password|authorization|credential|cookie|api[-_]?key/i

const secretParametersOf = (url: URL): ReadonlyArray<string> =>
  [...url.searchParams.keys()].filter((name) => credentialName.test(name))

/**
 * A URL as a person typed it, its scheme possibly left out, without its user
 * information and with credential-named query parameters replaced.
 */
export const withoutTypedCredentials = (typed: string): string => {
  const parsed = URL.parse(typed)
  const complete = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) || (parsed !== null && parsed.host !== "")
  const url = complete ? parsed : URL.parse(`https://${typed}`)
  if (url === null) return typed.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/is, "$1")
  const secretParameters = secretParametersOf(url)
  if (url.username === "" && url.password === "" && secretParameters.length === 0) return typed
  url.username = ""
  url.password = ""
  for (const name of secretParameters) url.searchParams.set(name, "redacted")
  return complete ? url.href : url.href.slice("https://".length)
}
