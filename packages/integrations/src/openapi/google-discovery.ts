import { Option, Schema } from "effect"
import {
  asJson,
  isJsonObject,
  isJsonString,
  objectEntries,
  property,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { Json } from "@integragents/contracts"

const Reference = Schema.Struct({ $ref: Schema.String })

const Parameter = Schema.Struct({
  description: Schema.optional(Schema.String),
  location: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
  repeated: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.String),
  format: Schema.optional(Schema.String),
  enum: Schema.optional(Schema.Array(Schema.String)),
  default: Schema.optional(Schema.String),
  pattern: Schema.optional(Schema.String)
})
type Parameter = typeof Parameter.Type

const Method = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  /** `path` with every segment spelled out, where a resource name in it spans several. */
  flatPath: Schema.optional(Schema.String),
  httpMethod: Schema.String,
  description: Schema.optional(Schema.String),
  parameters: Schema.optional(Schema.Record(Schema.String, Parameter)),
  request: Schema.optional(Reference),
  mediaUpload: Schema.optional(
    Schema.Struct({
      accept: Schema.optional(Schema.Array(Schema.String)),
      protocols: Schema.Struct({ simple: Schema.Struct({ path: Schema.String }) })
    })
  )
})
type Method = typeof Method.Type

const Document = Schema.Struct({
  kind: Schema.Literal("discovery#restDescription"),
  title: Schema.String,
  description: Schema.optional(Schema.String),
  rootUrl: Schema.String,
  servicePath: Schema.String,
  parameters: Schema.optional(Schema.Record(Schema.String, Parameter)),
  schemas: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  auth: Schema.optional(Schema.Struct({ oauth2: Schema.Struct({ scopes: Schema.Record(Schema.String, Schema.Json) }) }))
})

const decodeDocument = Schema.decodeUnknownSync(Document)
const decodeMethod = Schema.decodeUnknownOption(Method)

export const isGoogleDiscovery = (document: Json): boolean => property(document, "kind") === "discovery#restDescription"

const componentReference = (name: string): string => `#/components/schemas/${name}`

const withComponentReferences = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(withComponentReferences)
  if (!isJsonObject(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "$ref" && isJsonString(entry) ? componentReference(entry) : withComponentReferences(entry)
    ])
  )
}

/** A schema without its `id`, which JSON Schema would read as the base of the references inside it. */
const componentOf = (schema: Json): Json => {
  const { id: _id, ...component } = objectEntries(schema)
  return withComponentReferences(component)
}

const methodsOf = (resource: Json): ReadonlyArray<Method> => [
  ...Object.values(objectEntries(property(resource, "methods"))).flatMap((method) =>
    Option.toArray(decodeMethod(method))
  ),
  ...Object.values(objectEntries(property(resource, "resources"))).flatMap(methodsOf)
]

const parameterOf = (name: string, location: "path" | "query", parameter: Parameter): Json => {
  const { description, repeated, required, location: _location, ...schema } = parameter
  return {
    name,
    in: location,
    required: location === "path" || required === true,
    ...whenPresent("description", description),
    schema: repeated === true ? { type: "array", items: asJson(schema) } : asJson(schema)
  }
}

const operationOf = (method: Method, path: string, shared: Readonly<Record<string, Parameter>>): Json => {
  const declared = { ...shared, ...method.parameters }
  const segments = [...path.matchAll(/\{([^{}]+)\}/g)].flatMap(([, name]) => name ?? [])
  return {
    operationId: method.id,
    ...whenPresent("description", method.description),
    parameters: [
      ...segments.map((name) =>
        parameterOf(
          name,
          "path",
          declared[name] ?? { type: "string", description: `The {${name}} segment of ${path}, without slashes.` }
        )
      ),
      ...Object.entries(declared).flatMap(([name, parameter]) =>
        parameter.location === "path" ? [] : [parameterOf(name, "query", parameter)]
      )
    ],
    ...whenPresentMap("requestBody", method.request, ({ $ref }) => ({
      content: { "application/json": { schema: { $ref: componentReference($ref) } } }
    }))
  }
}

/** The method again, sending a file in place of JSON; Google serves it at an address of its own. */
const uploadOf = (method: Method, root: string, shared: Readonly<Record<string, Parameter>>) => {
  if (method.mediaUpload === undefined) return undefined
  const { accept = [], protocols } = method.mediaUpload
  const { path } = protocols.simple
  const sendsMail = accept.includes("message/*")
  const upload = {
    ...method,
    id: `${method.id}Media`,
    description: `${method.description ?? ""} (media upload)`.trim()
  }
  return {
    path: `${path}?uploadType=media`,
    operation: {
      ...objectEntries(operationOf(upload, path, shared)),
      servers: [{ url: root }],
      requestBody: { required: true, content: { [sendsMail ? "message/rfc822" : "*/*"]: {} } }
    }
  }
}

export const googleDiscoveryToOpenApi = (source: Json): Json => {
  const document = decodeDocument(source)
  const paths: Record<string, Record<string, Json>> = {}
  const shared = document.parameters ?? {}
  for (const method of methodsOf(source)) {
    const spelledOut = method.path.includes("{+") ? (method.flatPath ?? method.path) : method.path
    const path = `/${spelledOut.replaceAll("{+", "{").replace(/^\//, "")}`
    paths[path] = {
      ...paths[path],
      [method.httpMethod.toLowerCase()]: operationOf(method, path, shared)
    }
    const upload = uploadOf(method, document.rootUrl, shared)
    if (upload !== undefined) {
      paths[upload.path] = { ...paths[upload.path], [method.httpMethod.toLowerCase()]: upload.operation }
    }
  }
  const scopes = document.auth?.oauth2.scopes
  return {
    openapi: "3.0.3",
    info: { title: document.title, ...whenPresent("description", document.description) },
    servers: [{ url: new URL(document.servicePath, document.rootUrl).toString() }],
    paths,
    components: {
      schemas: Object.fromEntries(
        Object.entries(document.schemas ?? {}).map(([name, schema]) => [name, componentOf(schema)])
      ),
      securitySchemes:
        scopes === undefined
          ? {}
          : {
              oauth2: {
                type: "oauth2",
                flows: {
                  authorizationCode: {
                    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
                    tokenUrl: "https://oauth2.googleapis.com/token",
                    scopes
                  }
                }
              }
            }
    }
  }
}
