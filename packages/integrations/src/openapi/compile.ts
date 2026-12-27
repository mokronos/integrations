import Oas from "oas"
import type { Operation } from "oas/operation"
import { matchesMimeType } from "oas/utils"
import OASNormalize from "oas-normalize"
import { Effect, Option, Schema } from "effect"
import { describeCause, SpecError } from "../errors.ts"
import { HttpMethod } from "@integragents/contracts"
import type { HttpMethod as HttpMethodType, ParameterLocation as ParameterLocationType } from "@integragents/contracts"
import { OpenApiPreview } from "@integragents/contracts"
import { completeWith, definitionPointer, referenceReader } from "../definitions.ts"
import type { CallParameter, FieldEncoding } from "../tool.ts"
import { adaptInputs, type AdaptationContext } from "./adaptations/index.ts"
import {
  assembleInputs,
  inputSchemaOf,
  WireLocation,
  type OperationInput,
  type WireParameter
} from "./operation-inputs.ts"
import {
  asJson,
  isJsonBoolean,
  isJsonObject,
  isJsonString,
  objectEntries,
  property,
  type Json
} from "@integragents/contracts"

export interface CompiledOperation {
  readonly name: string
  readonly method: HttpMethodType
  readonly path: string
  readonly summary: Option.Option<string>
  readonly description: Option.Option<string>
  readonly tags: ReadonlyArray<string>
  readonly deprecated: boolean
  readonly readOnly: boolean
  readonly inputSchema: Json
  readonly outputSchema: Option.Option<Json>
  readonly locations: Record<string, ParameterLocationType>
  readonly bodyProperty: Option.Option<string>
  readonly parameters: ReadonlyArray<CallParameter>
  readonly contentType: Option.Option<string>
  readonly encoding: Option.Option<Readonly<Record<string, FieldEncoding>>>
  /**
   * Set when the document gives this operation a base of its own, which
   * OpenAPI allows on the operation and the path item. Google's APIs need it:
   * Drive bases its media uploads somewhere other than the rest of itself.
   */
  readonly server: Option.Option<string>
}

export interface CompiledSecurityScheme {
  readonly name: string
  readonly type: "http" | "apiKey" | "oauth2" | "openIdConnect"
  readonly scheme: Option.Option<string>
  readonly bearerFormat: Option.Option<string>
  readonly in: Option.Option<"header" | "query" | "cookie">
  readonly headerName: Option.Option<string>
  readonly description: Option.Option<string>
  readonly openIdConnectUrl: Option.Option<string>
  readonly scopes: ReadonlyArray<string>
  readonly authorizationUrl: Option.Option<string>
  readonly tokenUrl: Option.Option<string>
}

export interface CompiledSpec {
  readonly title: Option.Option<string>
  readonly description: Option.Option<string>
  readonly version: Option.Option<string>
  readonly servers: ReadonlyArray<{
    readonly url: string
    readonly description: Option.Option<string>
    readonly variables: Readonly<Record<string, string>>
  }>
  readonly securitySchemes: ReadonlyArray<CompiledSecurityScheme>
  readonly operations: ReadonlyArray<CompiledOperation>
  readonly document: Json
}

/** Schema keywords that hold schemas by names of the author's choosing, which may be those of keywords. */
const namedSchemas = new Set(["properties", "patternProperties", "$defs", "definitions"])

const normalizeSchema = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(normalizeSchema)
  if (!isJsonObject(value)) return value

  const result: Record<string, Json> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (namedSchemas.has(key) && isJsonObject(entry)) {
      result[key] = Object.fromEntries(Object.entries(entry).map(([name, schema]) => [name, normalizeSchema(schema)]))
      continue
    }
    if (key === "$schema" || key === "example" || key === "examples") continue
    if (key === "nullable") continue
    if ((key === "exclusiveMinimum" || key === "exclusiveMaximum") && isJsonBoolean(entry)) {
      continue
    }
    result[key] = normalizeSchema(entry)
  }

  const type = result["type"] ?? null
  if (property(value, "nullable") === true && isJsonString(type)) {
    result["type"] = [type, "null"]
  }
  return result
}

const propertiesOf = (schema: Json): Record<string, Json> => objectEntries(property(schema, "properties"))

const definitionsOf = (schema: Json): Record<string, Json> =>
  objectEntries(property(property(schema, "components"), "schemas"))

const withoutDefinitions = (schema: Json): Json => {
  if (!isJsonObject(schema)) return schema
  const { components: _components, ...rest } = schema
  return rest
}

const componentPointer = "#/components/schemas/"

const rewriteDefinitionRefs = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(rewriteDefinitionRefs)
  if (!isJsonObject(value)) return value
  const result: Record<string, Json> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === "$ref" && isJsonString(entry) && entry.startsWith(componentPointer)) {
      result[key] = `${definitionPointer}${entry.slice(componentPointer.length)}`
      continue
    }
    result[key] = rewriteDefinitionRefs(entry)
  }
  return result
}

const projectSchema = (schema: Json): Json => rewriteDefinitionRefs(normalizeSchema(withoutDefinitions(schema)))

const projectDefinitions = (schema: Json): Record<string, Json> =>
  Object.fromEntries(
    Object.entries(definitionsOf(schema)).map(([name, definition]) => [
      name,
      rewriteDefinitionRefs(normalizeSchema(definition))
    ])
  )

const operationInputs = (operation: Operation) => {
  const groups = operation.getParametersAsJSONSchema() ?? []
  const wire = compileParameters(operation)
  const inputs: Array<OperationInput> = []
  const schemaDefinitions: Record<string, Json> = {}

  for (const group of groups) {
    const rawSchema = asJson(group.schema)
    Object.assign(schemaDefinitions, projectDefinitions(rawSchema))
    const schema = projectSchema(rawSchema)

    if (group.type === "body" || group.type === "formData") {
      inputs.push({
        kind: "body",
        argument: "body",
        schema,
        required: operation.hasRequiredRequestBody()
      })
      continue
    }

    for (const [name, value] of Object.entries(propertiesOf(schema))) {
      const parameter = wire.find((candidate) => candidate.name === name && candidate.location === group.type)
      if (parameter === undefined) continue
      inputs.push({ kind: "parameter", argument: name, parameter, schema: value })
    }
  }

  return { inputs, schemaDefinitions }
}

/** What an operation declares it answers with when it succeeds, JSON before any other content. */
const successContent = (operation: Operation): Option.Option<Json> => {
  const success = operation
    .getResponseStatusCodes()
    .filter((code) => /^2\d\d$/.test(code))
    .toSorted((left, right) => Number(left) - Number(right))[0]
  const response = success === undefined ? false : operation.getResponseByStatusCode(success)
  const content = response === false ? {} : (response.content ?? {})
  const contentTypes = Object.keys(content)
  const contentType = contentTypes.find((candidate) => matchesMimeType.json(candidate)) ?? contentTypes[0]
  return contentType === undefined ? Option.none() : Option.some(asJson(content[contentType]?.schema ?? {}))
}

/**
 * Converts what each operation answers with, converting a component many of
 * them return once and sharing it.
 */
const compileOutputs = (
  document: Record<string, Json>,
  outputs: ReadonlyMap<Operation, Json>
): ReadonlyMap<Operation, Json> => {
  const components = definitionsOf(document)
  const referencesOf = referenceReader(componentPointer)

  // `oas` keeps a reference as one only if it converted the target before inlining it into an `allOf`.
  const dependenciesFirst = (schemas: ReadonlyArray<Json>): ReadonlyArray<string> => {
    const visited = new Set<string>()
    const ordered: Array<string> = []
    const visit = (schema: Json): void => {
      for (const name of referencesOf(schema)) {
        const component = components[name]
        if (component === undefined || visited.has(name)) continue
        visited.add(name)
        visit(component)
        ordered.push(name)
      }
    }
    schemas.forEach(visit)
    return ordered
  }

  const convert = (batch: ReadonlyArray<readonly [Operation, Json]>): ReadonlyArray<readonly [Operation, Json]> => {
    const properties = Object.fromEntries([
      ...dependenciesFirst(batch.map(([, schema]) => schema)).map((name) => [
        `component ${name}`,
        { $ref: `${componentPointer}${name}` }
      ]),
      ...batch.map(([, schema], index) => [`output ${index}`, schema])
    ])
    const path = "/outputs"
    const operation = Oas.init({
      ...document,
      paths: {
        ...objectEntries(property(document, "paths")),
        [path]: {
          get: { responses: { "200": { content: { "application/json": { schema: { type: "object", properties } } } } } }
        }
      }
    }).operation(path, "get")
    return Option.match(Option.liftThrowable(() => operation.getResponseAsJSONSchema("200"))(), {
      // A schema `oas` cannot convert costs only the operations that return it.
      onNone: () => {
        if (batch.length === 1) return []
        const half = Math.ceil(batch.length / 2)
        return [...convert(batch.slice(0, half)), ...convert(batch.slice(half))]
      },
      onSome: (converted) => {
        const schema = asJson(converted?.[0]?.schema ?? {})
        const complete = completeWith(projectDefinitions(schema))
        const projected = propertiesOf(schema)
        return batch.map(([owner], index) => [owner, complete(projectSchema(projected[`output ${index}`] ?? {}))])
      }
    })
  }

  // Converting a discriminated union strips its members in place, so operations share a pass only if they reach the same ones.
  const discriminates = (schema: Json): boolean => JSON.stringify(schema).includes('"discriminator"')
  const discriminated = new Set(Object.keys(components).filter((name) => discriminates(components[name] ?? null)))
  const batches = Map.groupBy(outputs, ([operation, schema]) =>
    discriminates(schema)
      ? operation
      : dependenciesFirst([schema])
          .filter((name) => discriminated.has(name))
          .toSorted()
          .join()
  )
  return new Map([...batches.values()].flatMap(convert))
}

const safeMethods = new Set(["get", "head", "options", "trace"])

const derivedName = (method: string, path: string): string => {
  const segments = path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.replace(/^\{(.+)\}$/, "by_$1").replace(/[^A-Za-z0-9]+/g, "_"))
  return [method, ...segments].join("_")
}

const withUniqueNames = (operations: ReadonlyArray<CompiledOperation>): ReadonlyArray<CompiledOperation> => {
  const taken = new Set<string>()
  return operations.map((operation) => {
    const fallback = derivedName(operation.method, operation.path)
    let name = taken.has(operation.name) ? fallback : operation.name
    for (let suffix = 2; taken.has(name); suffix++) name = `${fallback}_${suffix}`
    taken.add(name)
    return { ...operation, name }
  })
}

const defaultStyle = (location: ParameterLocationType): string =>
  location === "query" || location === "cookie" ? "form" : "simple"

const defaultExplode = (style: string): boolean => style === "form"

const compileParameters = (operation: Operation): ReadonlyArray<WireParameter> =>
  operation.getParameters().flatMap((parameter) => {
    const location = Option.getOrUndefined(Schema.decodeUnknownOption(WireLocation)(parameter.in))
    if (location === undefined) return []
    const style = parameter.style ?? defaultStyle(location)
    return [
      {
        name: parameter.name,
        location,
        style,
        explode: parameter.explode ?? defaultExplode(style),
        required: parameter.required === true
      }
    ]
  })

const DeclaredEncoding = Schema.Struct({
  style: Schema.optional(Schema.String),
  explode: Schema.optional(Schema.Boolean)
})

/** The fields of the request body with an encoding that says more than their content type. */
const compileEncoding = (operation: Operation): Option.Option<Readonly<Record<string, FieldEncoding>>> => {
  const body = operation.getRequestBody(operation.getContentType())
  if (body === false) return Option.none()
  const fields = Object.entries(body.mediaTypeObject.encoding ?? {}).flatMap(([name, value]) => {
    const declared = Option.getOrUndefined(Schema.decodeUnknownOption(DeclaredEncoding)(value))
    if (declared === undefined || (declared.style === undefined && declared.explode === undefined)) return []
    const style = declared.style ?? "form"
    return [[name, { style, explode: declared.explode ?? defaultExplode(style) }] as const]
  })
  return fields.length === 0 ? Option.none() : Option.some(Object.fromEntries(fields))
}

const compileOperation = (
  method: HttpMethodType,
  path: string,
  operation: Operation,
  server: Option.Option<string>,
  outputSchema: Option.Option<Json>,
  context: AdaptationContext
): CompiledOperation => {
  const { inputs, schemaDefinitions } = operationInputs(operation)
  const assembled = assembleInputs(
    adaptInputs(inputs, {
      ...context,
      servers: [...Option.toArray(server), ...context.servers]
    })
  )
  const operationId = operation.hasOperationId() ? operation.getOperationId() : derivedName(method, path)
  return {
    name: operationId,
    method,
    path,
    summary: Option.fromNullishOr(operation.getSummary()),
    description: Option.fromNullishOr(operation.getDescription()),
    tags: operation.getTags().map((tag) => tag.name),
    deprecated: operation.isDeprecated(),
    readOnly: safeMethods.has(method),
    inputSchema: completeWith(schemaDefinitions)(inputSchemaOf(assembled)),
    outputSchema,
    locations: assembled.locations,
    bodyProperty: assembled.bodyProperty,
    parameters: assembled.parameters,
    contentType: operation.hasRequestBody() ? Option.fromNullishOr(operation.getContentType()) : Option.none(),
    encoding: compileEncoding(operation),
    server
  }
}

const DeclaredServers = Schema.Struct({
  servers: Schema.optional(
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        variables: Schema.optional(
          Schema.Record(Schema.String, Schema.Struct({ default: Schema.optional(Schema.String) }))
        )
      })
    )
  )
})

const expandServerUrl = (
  url: string,
  variables: Readonly<Record<string, { readonly default?: string | undefined }>>
): string => url.replace(/\{([^{}]+)\}/g, (whole, name: string) => variables[name]?.default ?? whole)

/** The `servers` an operation or path item declares for itself, if any. */
const declaredServer = (value: Json): Option.Option<string> =>
  Schema.decodeUnknownOption(DeclaredServers)(value).pipe(
    Option.flatMap((declared) => Option.fromNullishOr(declared.servers?.[0])),
    Option.map((server) => expandServerUrl(server.url, server.variables ?? {}))
  )

const DeclaredSecurityScheme = Schema.Struct({
  type: Schema.Literals(["http", "apiKey", "oauth2", "openIdConnect"]),
  scheme: Schema.optional(Schema.String),
  bearerFormat: Schema.optional(Schema.String),
  in: Schema.optional(Schema.Literals(["header", "query", "cookie"])),
  name: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  openIdConnectUrl: Schema.optional(Schema.String),
  flows: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        authorizationUrl: Schema.optional(Schema.String),
        tokenUrl: Schema.optional(Schema.String),
        scopes: Schema.optional(Schema.Record(Schema.String, Schema.String))
      })
    )
  )
})

const compileSecuritySchemes = (document: Json): ReadonlyArray<CompiledSecurityScheme> => {
  const fromComponents = property(property(document, "components"), "securitySchemes")
  const raw = isJsonObject(fromComponents) ? fromComponents : property(document, "securityDefinitions")
  if (!isJsonObject(raw)) return []

  return Object.entries(raw).flatMap(([name, value]) =>
    Option.match(Schema.decodeUnknownOption(DeclaredSecurityScheme)(value), {
      onNone: () => [],
      onSome: (scheme) => {
        const flows = Object.values(scheme.flows ?? {})
        const scopes = [...new Set(flows.flatMap((flow) => Object.keys(flow.scopes ?? {})))]
        return [
          {
            name,
            type: scheme.type,
            scheme: Option.fromNullishOr(scheme.scheme),
            bearerFormat: Option.fromNullishOr(scheme.bearerFormat),
            in: Option.fromNullishOr(scheme.in),
            headerName: Option.fromNullishOr(scheme.name),
            description: Option.fromNullishOr(scheme.description),
            openIdConnectUrl: Option.fromNullishOr(scheme.openIdConnectUrl),
            scopes,
            authorizationUrl: Option.fromNullishOr(
              flows.map((flow) => flow.authorizationUrl).find((url) => url !== undefined)
            ),
            tokenUrl: Option.fromNullishOr(flows.map((flow) => flow.tokenUrl).find((url) => url !== undefined))
          }
        ]
      }
    })
  )
}

export const compileSpec = (source: string, text: string): Effect.Effect<CompiledSpec, SpecError> =>
  Effect.tryPromise({
    try: async () => {
      const normalized = new OASNormalize(text)
      const version = await normalized.version()
      const document =
        version.specification === "openapi"
          ? await normalized.bundle()
          : await new OASNormalize(await normalized.convert()).bundle()
      return document
    },
    catch: (cause) =>
      new SpecError({
        source,
        detail: describeCause(cause),
        cause
      })
  }).pipe(
    Effect.flatMap((document) =>
      Effect.try({
        try: (): CompiledSpec => {
          const documentJson = asJson(document)
          const documentObject = isJsonObject(documentJson) ? documentJson : {}
          const oas = Oas.init({ ...documentObject })
          const definition = oas.getDefinition()
          const securitySchemes = compileSecuritySchemes(documentJson)
          const context: AdaptationContext = {
            servers: (definition.servers ?? []).map((server) => server.url),
            securitySchemes
          }

          const pathsJson = property(documentJson, "paths")
          const declared = Object.entries(oas.getPaths()).flatMap(([path, methods]) => {
            const pathServer = declaredServer(property(pathsJson, path))
            return Object.entries(methods).flatMap(([rawMethod, operation]) =>
              Option.match(Schema.decodeUnknownOption(HttpMethod)(rawMethod), {
                onNone: () => [],
                onSome: (method) => [
                  {
                    method,
                    path,
                    operation,
                    server: Option.orElse(declaredServer(asJson(operation.schema)), () => pathServer)
                  }
                ]
              })
            )
          })
          const outputs = compileOutputs(
            documentObject,
            new Map(
              declared.flatMap(({ operation }) =>
                Option.match(successContent(operation), {
                  onNone: () => [],
                  onSome: (schema) => [[operation, schema] as const]
                })
              )
            )
          )
          const operations = declared.map(({ method, path, operation, server }) =>
            compileOperation(method, path, operation, server, Option.fromNullishOr(outputs.get(operation)), context)
          )

          return {
            title: Option.fromNullishOr(definition.info?.title),
            description: Option.fromNullishOr(definition.info?.description),
            version: Option.fromNullishOr(definition.info?.version),
            servers: (definition.servers ?? []).map((server) => ({
              url: server.url,
              description: Option.fromNullishOr(server.description),
              variables: Object.fromEntries(
                Object.entries(server.variables ?? {}).flatMap(([name, variable]) =>
                  variable.default === undefined ? [] : [[name, String(variable.default)]]
                )
              )
            })),
            securitySchemes,
            operations: withUniqueNames(operations).toSorted((left, right) => left.name.localeCompare(right.name)),
            document: documentJson
          }
        },
        catch: (cause) =>
          new SpecError({
            source,
            detail: `Could not project operations: ${describeCause(cause)}`,
            cause
          })
      })
    )
  )

export const previewOf = (compiled: CompiledSpec): Effect.Effect<OpenApiPreview, SpecError> =>
  Schema.decodeUnknownEffect(OpenApiPreview)({
    title: Option.getOrNull(compiled.title),
    description: Option.getOrNull(compiled.description),
    version: Option.getOrNull(compiled.version),
    operationCount: compiled.operations.length,
    operations: compiled.operations.map((operation) => ({
      operationId: operation.name,
      method: operation.method,
      path: operation.path,
      summary: Option.getOrNull(operation.summary),
      tags: operation.tags,
      deprecated: operation.deprecated
    })),
    tags: [...new Set(compiled.operations.flatMap((operation) => operation.tags))],
    servers: compiled.servers.map((server) => ({
      url: server.url,
      description: Option.getOrNull(server.description)
    })),
    securitySchemes: compiled.securitySchemes.map((scheme) => ({
      name: scheme.name,
      type: scheme.type,
      scheme: Option.getOrNull(scheme.scheme),
      bearerFormat: Option.getOrNull(scheme.bearerFormat),
      in: Option.getOrNull(scheme.in),
      headerName: Option.getOrNull(scheme.headerName),
      description: Option.getOrNull(scheme.description),
      openIdConnectUrl: Option.getOrNull(scheme.openIdConnectUrl)
    }))
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SpecError({
          source: Option.getOrElse(compiled.title, () => "specification"),
          detail: "Could not describe the document",
          cause
        })
    )
  )

export const resolveServer = (
  compiled: CompiledSpec,
  options: {
    readonly baseUrl: Option.Option<string>
    readonly specSource: Option.Option<string>
  }
): Option.Option<string> => {
  if (Option.isSome(options.baseUrl)) return options.baseUrl
  const server = compiled.servers[0]
  const declared = server?.url.replace(/\{([^{}]+)\}/g, (whole, name: string) => server.variables[name] ?? whole) ?? "/"
  if (/^https?:\/\//.test(declared)) return Option.some(declared)
  return Option.map(options.specSource, (source) => new URL(declared, source).toString())
}
