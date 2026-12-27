import { Effect, Predicate, Schema } from "effect"
import { OAuthFailed, OAuthFailureReason, serverHost, UpstreamFailure } from "@integragents/contracts"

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
  upstreamError: Schema.optional(Schema.Json)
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
    return `Could not load specification ${withoutUrlCredentials(this.source)}: ${this.detail}`
  }
}

/**
 * Why an MCP server could not be used. `refused` carries the server's own
 * answer to the request; every other reason is decided from status codes,
 * headers and error types, never from response text.
 */
export const McpFailureReason = UpstreamFailure
export type McpFailureReason = UpstreamFailure

export class McpError extends Schema.TaggedError<McpError>()("McpError", {
  endpoint: Schema.String,
  reason: McpFailureReason,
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

/** Names of fields a failure report never shows the value of, wherever they sit in it. */
const credentialName = /secret|token|password|authorization|credential|cookie|api[-_]?key/i
/** What every error has, reported on its first line or followed as the next cause. */
const reportedElsewhere = new Set(["_tag", "name", "message", "hint", "stack", "cause"])
const reportedCauses = 8
const redacted = "(redacted)"

const secretParametersOf = (url: URL): ReadonlyArray<string> =>
  [...url.searchParams.keys()].filter((name) => credentialName.test(name))

/** A URL with its password and credential-named query parameters replaced; any other text as it is. */
const withoutUrlCredentials = (text: string): string => {
  const url = URL.parse(text)
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) return text
  const secretParameters = secretParametersOf(url)
  if (url.password === "" && secretParameters.length === 0) return text
  if (url.password !== "") url.password = "redacted"
  for (const name of secretParameters) url.searchParams.set(name, "redacted")
  return url.href
}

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

/** A field's value as JSON encodes it, with credential-named members and URL credentials left out at any depth. */
const fieldText = <A>(value: A): string => {
  if (Predicate.isString(value)) return withoutUrlCredentials(value)
  try {
    return (
      JSON.stringify(value, (name, member) =>
        name !== "" && credentialName.test(name)
          ? redacted
          : Predicate.isString(member)
            ? withoutUrlCredentials(member)
            : member
      ) ?? String(value)
    )
  } catch {
    return String(value)
  }
}

const errorLines = (error: Error): ReadonlyArray<string> => {
  const tag = Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag) ? error._tag : error.name
  const hint = Predicate.hasProperty(error, "hint") && Predicate.isString(error.hint) ? [`  hint: ${error.hint}`] : []
  const fields = Object.entries(error)
    .filter(([name]) => !reportedElsewhere.has(name))
    .map(([name, value]) => `  ${name}: ${credentialName.test(name) ? redacted : fieldText(value)}`)
  return [error.message.length > 0 ? `${tag}: ${error.message}` : tag, ...hint, ...fields]
}

const causeLines = (cause: unknown, depth: number): ReadonlyArray<string> => {
  if (cause === undefined || depth >= reportedCauses) return []
  if (!(cause instanceof Error)) return [`caused by ${fieldText(cause)}`]
  const [head = "", ...fields] = errorLines(cause)
  return [`caused by ${head}`, ...fields, ...causeLines(cause.cause, depth + 1)]
}

/**
 * Every field of a failure and of each cause under it, one per line, for an
 * agent or an operator to read in full: the failure's own message and hint
 * first, then its fields, then each cause the same way. Values of fields named
 * like credentials (secret, token, password, authorization, credential, cookie,
 * API key) are left out at any depth, and so are a URL's password and
 * credential-named query parameters.
 */
export const failureDetails = (failure: Error): string =>
  [...errorLines(failure), ...causeLines(failure.cause, 1)].join("\n")
