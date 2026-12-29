import { Effect, Option, Schema, Stream } from "effect"
import { Base64 } from "effect/encoding"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { HttpClientError, HttpClientResponse } from "effect/http"
import {
  binaryNote,
  blobHandleKey,
  BlobRef,
  defaultMaxInlineBytes,
  isJsonObject,
  isJsonString,
  isTextualContentType,
  objectEntries,
  oversizeNote,
  parseJsonString,
  property,
  whenPresent
} from "@integragents/contracts"
import type { AuthPlacement, Json } from "@integragents/contracts"
import type { ResolvedCredential } from "../catalog/auth-methods.ts"
import { InvocationError, savingResultOf } from "../errors.ts"
import type { StorageError } from "../errors.ts"
import { BlobStore } from "../storage/blobs.ts"
import { hostOf, refusedDestination, transportCode } from "../unreachable.ts"
import type { CallParameter, HttpCall } from "./call.ts"
import { jsonContentType } from "./compile.ts"
import { multipartType, urlEncodedType } from "./files.ts"

interface OpenApiCall {
  readonly integration: string
  readonly call: HttpCall
  readonly tool: string
  readonly server: string
  readonly input: Json
  readonly credential: Option.Option<ResolvedCredential>
}

/** How long a server may take to answer in full. */
const answerLimit = "2 minutes"

const errorDetailLength = 600
const upstreamErrorLength = 8_000
const previewLength = 600

const textOf = (value: Json): string => (isJsonString(value) ? value : value === null ? "" : JSON.stringify(value))

const bracketed = (name: string, value: Json): ReadonlyArray<readonly [string, string]> =>
  Array.isArray(value) || isJsonObject(value)
    ? Object.entries(value).flatMap(([key, entry]) => bracketed(`${name}[${key}]`, entry))
    : [[name, textOf(value)]]

const pairsOf = (
  { name, style, explode }: Pick<CallParameter, "name" | "style" | "explode">,
  value: Json
): ReadonlyArray<readonly [string, string]> => {
  if (style === "deepObject") return bracketed(name, value)
  if (Array.isArray(value)) {
    return explode ? value.map((entry: Json) => [name, textOf(entry)]) : [[name, value.map(textOf).join(",")]]
  }
  if (isJsonObject(value)) {
    return Object.entries(value).map(([key, entry]) => [key, textOf(entry)])
  }
  return [[name, textOf(value)]]
}

const listed = (value: Json, encode = textOf): string =>
  Array.isArray(value) ? value.map((entry: Json) => encode(entry)).join(",") : encode(value)

const pathText = (value: Json): string => encodeURIComponent(textOf(value))

const decodeFile = Schema.decodeUnknownOption(BlobRef)

const fileOf = Effect.fnUntraced(
  function* (_tool: string, { [blobHandleKey]: id }: BlobRef) {
    const blobs = yield* BlobStore
    const { metadata } = yield* blobs.open(id)
    return new File([new Uint8Array(yield* blobs.readAll(id))], metadata.filename ?? id, { type: metadata.contentType })
  },
  (reading, tool, { [blobHandleKey]: id }) =>
    Effect.catchTag(reading, "NotFound", () =>
      Effect.fail(
        new InvocationError({
          code: "invalid_argument",
          detail: `${tool} was given the file ${id}, which the gateway does not hold or no longer holds: send it again`,
          arguments: ["body"]
        })
      )
    )
)

const withBody = Effect.fnUntraced(function* (
  request: HttpClientRequest.HttpClientRequest,
  tool: string,
  { contentType = "application/json", encoding }: HttpCall,
  body: Json
) {
  if (jsonContentType.test(contentType)) {
    return HttpClientRequest.bodyText(request, JSON.stringify(body), contentType)
  }
  if (urlEncodedType.test(contentType)) {
    return HttpClientRequest.bodyUrlParams(
      request,
      Object.entries(objectEntries(body)).flatMap(([name, value]) =>
        pairsOf({ name, style: encoding?.[name]?.style ?? "form", explode: encoding?.[name]?.explode ?? true }, value)
      )
    )
  }
  if (multipartType.test(contentType)) {
    const form = new FormData()
    for (const [name, value] of Object.entries(objectEntries(body))) {
      for (const entry of Array.isArray(value) ? value : [value]) {
        const file = decodeFile(entry)
        form.append(name, Option.isSome(file) ? yield* fileOf(tool, file.value) : textOf(entry))
      }
    }
    return HttpClientRequest.bodyFormData(request, form)
  }
  const declared = contentType.includes("*") ? undefined : contentType
  const referenced = decodeFile(body)
  if (Option.isNone(referenced)) {
    return HttpClientRequest.bodyText(request, textOf(body), declared ?? "text/plain")
  }
  const file = yield* fileOf(tool, referenced.value)
  const known = file.type === "application/octet-stream" ? declared : file.type
  return HttpClientRequest.bodyUint8Array(
    request,
    new Uint8Array(yield* Effect.promise(() => file.arrayBuffer())),
    known ?? file.type
  )
})

const dotSegment = /^(?:\.|%2e){1,2}$/i

/** The request an operation's arguments describe, before it carries a credential. */
const requestOf = Effect.fnUntraced(function* ({ call, tool, server, input }: OpenApiCall) {
  const given = new Map(isJsonObject(input) ? Object.entries(input) : [])
  const refused = (code: InvocationError["code"], problem: string, names: ReadonlyArray<string>) =>
    new InvocationError({ code, detail: `${tool} ${problem}: ${names.join(", ")}`, arguments: names })
  const unknown = [...given.keys()].filter((name) => call.locations[name] === undefined)
  if (unknown.length > 0) return yield* refused("unknown_argument", "does not accept", unknown)
  const missing = call.parameters.flatMap(({ argument, required }) =>
    required && !given.has(argument) ? [argument] : []
  )
  if (missing.length > 0) return yield* refused("missing_argument", "requires", missing)

  const query = new URLSearchParams()
  const headers = new Map([["accept", "application/json, */*"]])
  let path = call.path
  for (const parameter of call.parameters) {
    const value = given.get(parameter.argument)
    if (value === undefined) continue
    switch (parameter.location) {
      case "path":
        path = path.replaceAll(`{${parameter.name}}`, () => listed(value, pathText))
        break
      case "query":
        for (const [key, text] of pairsOf(parameter, value)) query.append(key, text)
        break
      case "header":
        headers.set(parameter.name, listed(value))
        break
      case "cookie":
        headers.set("cookie", [headers.get("cookie"), `${parameter.name}=${listed(value)}`].filter(Boolean).join("; "))
        break
    }
  }
  if (path.split(/[/?]/).some((segment) => dotSegment.test(segment))) {
    const inPath = call.parameters.flatMap(({ argument, location }) => (location === "path" ? [argument] : []))
    return yield* refused("invalid_argument", 'cannot use "." or ".." in its path', inPath)
  }

  const url = `${server.replace(/\/+$/, "")}/${path.replace(/^\//, "")}`
  const body = [...given].find(([name]) => call.locations[name] === "body")?.[1]
  const request = HttpClientRequest[call.method](url, { headers: Object.fromEntries(headers) }).pipe(
    HttpClientRequest.appendUrlParams(query)
  )
  return body === undefined ? request : yield* withBody(request, tool, call, body)
})

/** `user:password` as HTTP basic authentication sends it; a value without a colon is encoded already. */
const carried = ({ prefix }: AuthPlacement, value: string): string =>
  `${prefix}${prefix === "Basic " && value.includes(":") ? Base64.encode(value) : value}`

const withCredential = (
  request: HttpClientRequest.HttpClientRequest,
  { value, placements }: ResolvedCredential
): HttpClientRequest.HttpClientRequest =>
  placements.length === 0
    ? HttpClientRequest.bearerToken(request, value)
    : placements.reduce(
        (current, placement) =>
          placement.carrier === "header"
            ? HttpClientRequest.setHeader(current, placement.name, carried(placement, value))
            : HttpClientRequest.setUrlParam(current, placement.name, carried(placement, value)),
        request
      )

/** The sentence that explains an error, wherever the API put it. */
const explanationOf = (body: Json): string | undefined =>
  [
    ...["message", "error_description", "detail", "title", "error"].map((key) => property(body, key)),
    property(property(body, "error"), "message")
  ].find(isJsonString)

const bounded = (text: string): string =>
  text.length > errorDetailLength ? `${text.slice(0, errorDetailLength)}…` : text

/** The upstream's own explanation leads; a JSON body small enough to read whole goes along. */
const upstreamFailure = (request: string, status: number, contentType: string, text: string) => {
  const parsed = Option.getOrUndefined(jsonContentType.test(contentType) ? parseJsonString(text) : Option.none())
  const readable = parsed !== undefined || contentType.startsWith("text/plain")
  const said =
    text.trim() === ""
      ? "no response body"
      : readable
        ? bounded(explanationOf(parsed ?? null) ?? text.trim())
        : `answered ${contentType.split(";")[0] || "a body of no declared type"}, not an API error`
  return new InvocationError({
    code: "upstream_status",
    status,
    detail: `${request}: HTTP ${status}: ${said}`,
    ...whenPresent("upstreamError", text.length <= upstreamErrorLength ? parsed : undefined)
  })
}

/**
 * The gateway sends the request, not the user's browser, so the message names the integration and host to check.
 * The failure itself never leaves, since it carries the whole request.
 */
const unreachable = ({ integration }: OpenApiCall, host: string) =>
  Effect.fnUntraced(function* (cause: HttpClientError.HttpClientError) {
    const annotations = {
      integration,
      "server.address": host,
      ...whenPresent("error.code", Option.getOrUndefined(transportCode(cause)))
    }
    yield* Effect.annotateCurrentSpan(annotations)
    yield* Effect.logWarning("OpenAPI upstream unreachable").pipe(Effect.annotateLogs(annotations))
    return yield* new InvocationError({
      code: "network",
      detail: Option.match(refusedDestination(cause), {
        onNone: () => `${integration} could not reach ${host}. Check its base URL and that the service is online.`,
        onSome: (refused) => `${integration}: ${refused.message}`
      })
    })
  })

const answerOf = Effect.fnUntraced(function* (
  tool: string,
  request: HttpClientRequest.HttpClientRequest,
  response: HttpClientResponse.HttpClientResponse
) {
  const contentType = response.headers["content-type"] ?? ""
  if (response.status < 200 || response.status >= 300) {
    return yield* upstreamFailure(
      `${request.method} ${request.url}`,
      response.status,
      contentType,
      yield* response.text
    )
  }
  const stored = Effect.fnUntraced(function* <E>(
    content: Stream.Stream<Uint8Array, E>,
    note: (bytes: number) => string
  ) {
    const blobs = yield* BlobStore
    const blob = yield* blobs.write({ contentType, filename: undefined }, content)
    return {
      [blobHandleKey]: blob.id,
      bytes: blob.bytes,
      contentType,
      sha256: blob.sha256,
      note: note(blob.bytes)
    }
  })
  if (contentType !== "" && !isTextualContentType(contentType)) {
    return yield* stored(response.stream, () => binaryNote(contentType)).pipe(savingResultOf(tool))
  }
  const text = yield* response.text
  if (text === "") return null
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength > defaultMaxInlineBytes) {
    const handle = yield* stored(Stream.succeed(bytes), (size) =>
      oversizeNote(contentType, size, defaultMaxInlineBytes)
    ).pipe(savingResultOf(tool))
    return { ...handle, preview: text.slice(0, previewLength) }
  }
  return jsonContentType.test(contentType) ? Option.getOrElse(parseJsonString(text), (): Json => text) : text
})

export const callOperation = Effect.fn("OpenApi.callOperation")(function* (
  options: OpenApiCall
): Effect.fn.Return<Json, InvocationError | StorageError, HttpClient.HttpClient | BlobStore> {
  const { tool, credential } = options
  const request = yield* requestOf(options)
  const host = hostOf(request.url)
  return yield* HttpClient.execute(
    Option.match(credential, { onNone: () => request, onSome: (held) => withCredential(request, held) })
  ).pipe(
    Effect.flatMap((response) => answerOf(tool, request, response)),
    Effect.catchTag("HttpClientError", unreachable(options, host)),
    Effect.timeoutOrElse({
      duration: answerLimit,
      orElse: () =>
        Effect.fail(new InvocationError({ code: "timeout", detail: `${tool} did not answer in time from ${host}` }))
    })
  )
})
