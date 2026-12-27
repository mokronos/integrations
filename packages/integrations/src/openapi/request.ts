import { Option, Schema } from "effect"
import type { HttpMethod } from "effect/http"
import { blobHandleKey, BlobRef, isJsonObject, isJsonString, type BlobId, type Json } from "@integragents/contracts"
import type { CallParameter, FieldEncoding, HttpCall, HttpMethod as CallMethod } from "../tool.ts"

export type RequestBody =
  | { readonly kind: "text"; readonly value: string }
  /** Bytes the gateway already holds: streamed into the request, never encoded. */
  | { readonly kind: "blob"; readonly id: BlobId }
  /** A multipart form, whose boundary the client sets. */
  | { readonly kind: "form"; readonly parts: ReadonlyArray<FormPart> }

export type FormPart =
  | { readonly kind: "text"; readonly name: string; readonly value: string }
  | { readonly kind: "blob"; readonly name: string; readonly id: BlobId }

export interface BuiltRequest {
  readonly url: string
  readonly method: HttpMethod.HttpMethod
  readonly headers: Readonly<Record<string, string>>
  readonly body: Option.Option<RequestBody>
}

const requestMethods = {
  get: "GET",
  put: "PUT",
  post: "POST",
  delete: "DELETE",
  patch: "PATCH",
  head: "HEAD",
  options: "OPTIONS",
  trace: "TRACE"
} as const satisfies Record<CallMethod, HttpMethod.HttpMethod>

const scalar = (value: Json): string => {
  if (value === null) return ""
  if (isJsonString(value)) return value
  if (Array.isArray(value) || isJsonObject(value)) return JSON.stringify(value)
  return String(value)
}

const entriesOf = (value: Json): ReadonlyArray<readonly [string, Json]> =>
  isJsonObject(value) ? Object.entries(value) : []

const delimiter = (style: string): string => {
  switch (style) {
    case "spaceDelimited":
      return " "
    case "pipeDelimited":
      return "|"
    default:
      return ","
  }
}

const bracketedPairs = (name: string, value: Json): ReadonlyArray<readonly [string, string]> =>
  Array.isArray(value) || isJsonObject(value)
    ? Object.entries(value).flatMap(([key, entry]) => bracketedPairs(`${name}[${key}]`, entry))
    : [[name, scalar(value)]]

const formPairs = (
  name: string,
  { style, explode }: FieldEncoding,
  value: Json
): ReadonlyArray<readonly [string, string]> => {
  if (style === "deepObject") return bracketedPairs(name, value)

  if (Array.isArray(value)) {
    return explode
      ? value.map((entry) => [name, scalar(entry)] as const)
      : [[name, value.map(scalar).join(delimiter(style))] as const]
  }

  if (isJsonObject(value)) {
    const entries = entriesOf(value)
    if (explode) {
      return entries.map(([key, entry]) => [key, scalar(entry)] as const)
    }
    return [[name, entries.flatMap(([key, entry]) => [key, scalar(entry)]).join(",")] as const]
  }

  return [[name, scalar(value)] as const]
}

const pathSegment = (parameter: CallParameter, value: Json): string => {
  const encode = (entry: Json): string => encodeURIComponent(scalar(entry))

  if (Array.isArray(value)) {
    const joined = value.map(encode)
    switch (parameter.style) {
      case "label":
        return parameter.explode ? `.${joined.join(".")}` : `.${joined.join(",")}`
      case "matrix":
        return parameter.explode
          ? joined.map((entry) => `;${parameter.name}=${entry}`).join("")
          : `;${parameter.name}=${joined.join(",")}`
      default:
        return joined.join(",")
    }
  }

  if (isJsonObject(value)) {
    const entries = entriesOf(value)
    const flat = entries.flatMap(([key, entry]) => [key, scalar(entry)]).map(encodeURIComponent)
    const exploded = entries.map(([key, entry]) => `${encodeURIComponent(key)}=${encode(entry)}`)
    switch (parameter.style) {
      case "label":
        return parameter.explode ? `.${exploded.join(".")}` : `.${flat.join(",")}`
      case "matrix":
        return parameter.explode ? `;${exploded.join(";")}` : `;${parameter.name}=${flat.join(",")}`
      default:
        return parameter.explode ? exploded.join(",") : flat.join(",")
    }
  }

  const single = encode(value)
  switch (parameter.style) {
    case "label":
      return `.${single}`
    case "matrix":
      return `;${parameter.name}=${single}`
    default:
      return single
  }
}

const jsonContentType = /^application\/(?:[\w.+-]+\+)?json\b/i

const decodeBlobRef = Schema.decodeUnknownOption(BlobRef)

const repeated: FieldEncoding = { style: "form", explode: true }

const bodyFieldPairs = (call: HttpCall, name: string, value: Json): ReadonlyArray<readonly [string, string]> => {
  const encoding = call.encoding?.[name] ?? (Array.isArray(value) ? repeated : undefined)
  return encoding === undefined ? [[name, scalar(value)]] : formPairs(name, encoding, value)
}

const formParts = (body: Json): ReadonlyArray<FormPart> =>
  entriesOf(body).flatMap(([name, value]) =>
    (Array.isArray(value) ? value : [value]).map((entry: Json) =>
      Option.match(decodeBlobRef(entry), {
        onNone: (): FormPart => ({ kind: "text", name, value: scalar(entry) }),
        onSome: (file): FormPart => ({ kind: "blob", name, id: file[blobHandleKey] })
      })
    )
  )

const encodeBody = (call: HttpCall, body: Json): Option.Option<RequestBody> => {
  const referenced = decodeBlobRef(body)
  if (Option.isSome(referenced)) {
    return Option.some({ kind: "blob", id: referenced.value[blobHandleKey] })
  }
  const contentType = call.contentType ?? "application/json"
  if (/^multipart\/form-data\b/i.test(contentType)) {
    return Option.some({ kind: "form", parts: formParts(body) })
  }
  if (/^application\/x-www-form-urlencoded\b/i.test(contentType)) {
    const encoded = new URLSearchParams()
    for (const [field, value] of entriesOf(body)) {
      for (const [key, rendered] of bodyFieldPairs(call, field, value)) encoded.append(key, rendered)
    }
    return Option.some({ kind: "text", value: encoded.toString() })
  }
  if (jsonContentType.test(contentType)) {
    return Option.some({ kind: "text", value: JSON.stringify(body) })
  }
  return Option.some({
    kind: "text",
    value: isJsonString(body) ? body : JSON.stringify(body)
  })
}

const expandPath = (call: HttpCall, template: string, parameters: Readonly<Record<string, Json>>): string =>
  template.replace(/\{([^{}]+)\}/g, (whole, name: string) => {
    const parameter = call.parameters.find((candidate) => candidate.location === "path" && candidate.name === name)
    const value = parameter === undefined ? undefined : parameters[parameter.argument]
    if (parameter === undefined || value === undefined) return whole
    return pathSegment(parameter, value)
  })

const dotSegment = /^(?:\.|%2e){1,2}$/i

/** The arguments that would make a segment of the path `.` or `..`, which a URL resolves to another path. */
export const dotSegmentArguments = (
  call: HttpCall,
  parameters: Readonly<Record<string, Json>>
): ReadonlyArray<string> =>
  call.path
    .split("/")
    .filter((segment) => dotSegment.test(expandPath(call, segment, parameters)))
    .flatMap((segment) =>
      call.parameters
        .filter(({ location, name }) => location === "path" && segment.includes(`{${name}}`))
        .map(({ argument }) => argument)
    )

export interface BuildRequestOptions {
  readonly call: HttpCall
  readonly server: string
  readonly parameters: Readonly<Record<string, Json>>
  readonly requestBody: Option.Option<Json>
}

export const buildRequest = (options: BuildRequestOptions): BuiltRequest => {
  const call = options.call
  const declared = new Map(call.parameters.map((parameter) => [parameter.argument, parameter]))
  const base = options.server.replace(/\/+$/, "")

  const path = expandPath(call, call.path, options.parameters)

  const query = new URLSearchParams()
  const headers: Record<string, string> = {}

  for (const [argument, value] of Object.entries(options.parameters)) {
    const parameter = declared.get(argument)
    if (parameter === undefined || value === undefined) continue
    switch (parameter.location) {
      case "path":
        break
      case "query":
        for (const [key, rendered] of formPairs(parameter.name, parameter, value)) {
          query.append(key, rendered)
        }
        break
      case "header":
        headers[parameter.name] = Array.isArray(value) ? value.map(scalar).join(",") : scalar(value)
        break
      case "cookie":
        headers["cookie"] = [headers["cookie"], `${parameter.name}=${scalar(value)}`]
          .filter((entry) => entry !== undefined && entry.length > 0)
          .join("; ")
        break
      case "body":
        break
    }
  }

  const body = Option.flatMap(options.requestBody, (value) => encodeBody(call, value))
  // A blob carries its own recorded content type; the invoker sets it when it
  // opens the bytes, so the declared one must not overwrite it here.
  if (Option.isSome(body) && body.value.kind === "text") {
    headers["content-type"] = call.contentType ?? "application/json"
  }

  const search = query.toString()
  return {
    url: `${base}${path.startsWith("/") ? path : `/${path}`}${search.length === 0 ? "" : `?${search}`}`,
    method: requestMethods[call.method],
    headers,
    body
  }
}
