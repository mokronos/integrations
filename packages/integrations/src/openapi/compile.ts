import { JsonSchema, Option, Result, Schema } from "effect"
import {
  asJson,
  HttpMethod,
  isJsonObject,
  isJsonString,
  objectEntries,
  property,
  whenPresent,
  whenTrue
} from "@integragents/contracts"
import type { AuthMethod, Json, JsonObject, ParameterLocation } from "@integragents/contracts"
import { openApiAuthMethods } from "../catalog/auth-methods.ts"
import { completeWith } from "../definitions.ts"
import { WireLocation } from "../tool.ts"
import type { CallParameter, HttpCall } from "../tool.ts"

interface CompiledOperation {
  readonly name: string
  readonly title: string | undefined
  readonly description: string
  readonly inputSchema: Json
  readonly call: HttpCall
}

export interface CompiledSpec {
  readonly title: string | undefined
  readonly description: string
  readonly server: string
  readonly authMethods: ReadonlyArray<AuthMethod>
  readonly operations: ReadonlyArray<CompiledOperation>
}

export const jsonContentType = /^application\/(?:[\w.+-]+\+)?json\b/i

const Parameter = Schema.Struct({
  name: Schema.String,
  in: WireLocation,
  required: Schema.optional(Schema.Boolean),
  description: Schema.optional(Schema.String),
  style: Schema.optional(Schema.String),
  explode: Schema.optional(Schema.Boolean),
  schema: Schema.optional(Schema.Json)
})
type Parameter = typeof Parameter.Type

const Server = Schema.Struct({
  url: Schema.String,
  variables: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ default: Schema.String })))
})

const decodeParameter = Schema.decodeUnknownOption(Parameter)
const decodeServers = Schema.decodeUnknownOption(Schema.NonEmptyArray(Server))

const textAt = (value: Json, key: string): string | undefined => {
  const text = property(value, key)
  return isJsonString(text) ? text : undefined
}

const itemsAt = (value: Json, key: string): ReadonlyArray<Json> => {
  const items = property(value, key)
  return Array.isArray(items) ? items : []
}

const pointerSegment = (segment: string): string =>
  decodeURIComponent(segment).replaceAll("~1", "/").replaceAll("~0", "~")

/** What a reference inside the document stands for; anything else stands for itself. */
const resolved = (document: Json, value: Json, depth = 0): Json => {
  const reference = textAt(value, "$ref")
  if (reference === undefined || !reference.startsWith("#/") || depth === 8) return value
  const target = reference.slice(2).split("/").map(pointerSegment).reduce(property, document)
  return resolved(document, target, depth + 1)
}

const firstServer = (value: Json, source: string): string | undefined => {
  const [server] = Option.getOrElse(decodeServers(property(value, "servers")), () => [])
  if (server === undefined) return undefined
  const url = server.url.replace(/\{([^{}]+)\}/g, (whole, name: string) => server.variables?.[name]?.default ?? whole)
  return new URL(url, source).toString()
}

/** The OpenAPI specification reserves these headers: what sends the request sets them. */
const reservedHeaders = new Set(["accept", "content-type", "authorization"])

/** Declared on every method of every Google API, for transport details that are the gateway's own. */
const googleSystemParameters = new Set([
  "$.xgafv",
  "access_token",
  "callback",
  "key",
  "oauth_token",
  "prettyPrint",
  "quotaUser",
  "uploadType",
  "upload_protocol"
])

const isOffered = (server: string) => {
  const google = new URL(server).hostname.endsWith(".googleapis.com")
  return ({ in: location, name }: Parameter): boolean =>
    location === "header"
      ? !reservedHeaders.has(name.toLowerCase())
      : !(google && location === "query" && googleSystemParameters.has(name))
}

/** Model providers drop a tool with any other character in the name of an argument. */
const modelSafe = (name: string): string => name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64)

const unusedName = (taken: { readonly has: (name: string) => boolean }, wanted: string, otherwise: string): string => {
  let name = taken.has(wanted) ? otherwise : wanted
  for (let suffix = 2; taken.has(name); suffix++) name = `${otherwise}_${suffix}`
  return name
}

const derivedName = (method: string, path: string): string =>
  [
    method,
    ...path
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) => segment.replace(/^\{(.+)\}$/, "by_$1").replace(/[^A-Za-z0-9]+/g, "_"))
  ].join("_")

/** OpenAPI 3.0 schemas written with keywords of a later JSON Schema, which many are, read as 3.1 ones. */
const convertSchema = (schema: JsonObject, isOpenApi30: boolean) =>
  isOpenApi30
    ? Result.getOrElse(
        Result.try(() => JsonSchema.fromSchemaOpenApi3_0(schema)),
        () => JsonSchema.fromSchemaOpenApi3_1(schema)
      )
    : JsonSchema.fromSchemaOpenApi3_1(schema)

export const compileDocument = (document: Json, source: string): CompiledSpec => {
  const components = property(document, "components")
  const isOpenApi30 = textAt(document, "openapi")?.startsWith("3.0") === true
  const schemaOf = (value: Json): Json => (isJsonObject(value) ? asJson(convertSchema(value, isOpenApi30).schema) : {})
  const complete = completeWith(
    Object.fromEntries(
      Object.entries(objectEntries(property(components, "schemas"))).map(([name, schema]) => [name, schemaOf(schema)])
    )
  )
  const server = firstServer(document, source) ?? new URL("/", source).toString()

  const parametersOf = (pathItem: Json, operation: Json): ReadonlyArray<Parameter> => {
    const declared = [...itemsAt(pathItem, "parameters"), ...itemsAt(operation, "parameters")].flatMap((parameter) =>
      Option.toArray(decodeParameter(resolved(document, parameter)))
    )
    return [...new Map(declared.map((parameter) => [`${parameter.in}:${parameter.name}`, parameter])).values()]
  }

  const compileOperation = (path: string, pathItem: Json, method: HttpMethod): CompiledOperation | undefined => {
    const operation = property(pathItem, method)
    if (!isJsonObject(operation)) return undefined
    const body = method === "get" ? null : resolved(document, property(operation, "requestBody"))
    const contents = Object.entries(objectEntries(property(body, "content")))
    const json = contents.find(([contentType]) => jsonContentType.test(contentType))
    if (contents.length > 0 && json === undefined) return undefined

    const ownServer = firstServer(operation, source) ?? firstServer(pathItem, source)
    const properties = new Map<string, Json>()
    const locations: Record<string, ParameterLocation> = {}
    const required: Array<string> = []
    const parameters: Array<CallParameter> = []
    const accept = (wanted: string, location: ParameterLocation, isRequired: boolean, schema: Json): string => {
      const argument = unusedName(properties, modelSafe(wanted), modelSafe(`${wanted}_${location}`))
      properties.set(argument, schema)
      locations[argument] = location
      if (isRequired) required.push(argument)
      return argument
    }

    for (const declared of parametersOf(pathItem, operation).filter(isOffered(ownServer ?? server))) {
      const { name, in: location, description } = declared
      const isRequired = declared.required === true
      const schema = { ...objectEntries(schemaOf(declared.schema ?? {})), ...whenPresent("description", description) }
      const style = declared.style ?? (location === "query" || location === "cookie" ? "form" : "simple")
      parameters.push({
        argument: accept(name, location, isRequired, schema),
        name,
        location,
        style,
        explode: declared.explode ?? style === "form",
        required: isRequired
      })
    }
    if (json !== undefined) {
      accept("body", "body", property(body, "required") === true, schemaOf(property(json[1], "schema")))
    }

    const summary = textAt(operation, "summary")
    return {
      name: textAt(operation, "operationId") ?? derivedName(method, path),
      title: summary,
      description: textAt(operation, "description") ?? summary ?? "",
      inputSchema: complete({
        type: "object",
        properties: Object.fromEntries(properties),
        ...whenTrue(required.length > 0, () => ({ required })),
        additionalProperties: false
      }),
      call: {
        kind: "http",
        method,
        path,
        parameters,
        locations,
        ...whenPresent("contentType", json?.[0]),
        ...whenPresent("server", ownServer)
      }
    }
  }

  const operations = new Map<string, CompiledOperation>()
  for (const [path, declared] of Object.entries(objectEntries(property(document, "paths")))) {
    const pathItem = resolved(document, declared)
    for (const method of HttpMethod.literals) {
      const operation = compileOperation(path, pathItem, method)
      if (operation === undefined) continue
      const name = unusedName(operations, operation.name, derivedName(method, path))
      operations.set(name, { ...operation, name })
    }
  }

  const info = property(document, "info")
  const securitySchemes = objectEntries(property(components, "securitySchemes"))
  return {
    title: textAt(info, "title"),
    description: textAt(info, "description") ?? "",
    server,
    authMethods: openApiAuthMethods(
      Object.entries(securitySchemes).map(([name, scheme]) => [name, resolved(document, scheme)])
    ),
    operations: [...operations.values()]
  }
}
