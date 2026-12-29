import { Option, Schema } from "effect"
import { customHeadersTemplate, whenPresent } from "@integragents/contracts"
import type { AuthMethod, AuthPlacement, Json, McpProbe } from "@integragents/contracts"

/** A connection's credential, and where its auth method says it goes in a request. */
export interface ResolvedCredential {
  readonly value: string
  readonly placements: ReadonlyArray<AuthPlacement>
  /** Sent as they are, in place of `value`. */
  readonly headers?: Readonly<Record<string, string>>
}

const bearerPlacements: ReadonlyArray<AuthPlacement> = [
  {
    carrier: "header",
    name: "Authorization",
    prefix: "Bearer "
  }
]

const basicPlacements: ReadonlyArray<AuthPlacement> = [
  {
    carrier: "header",
    name: "Authorization",
    prefix: "Basic "
  }
]

const noAuthMethod: AuthMethod = {
  id: "none",
  label: "No authentication",
  kind: "none",
  template: "none"
}

const bearerMethod: AuthMethod = {
  id: "bearer",
  label: "Bearer token",
  kind: "header",
  template: "bearer",
  placements: bearerPlacements
}

/** For servers that want an API key in a header of their own, or more than one header. */
const headersMethod: AuthMethod = {
  id: "headers",
  label: "Custom headers",
  kind: "header",
  template: customHeadersTemplate
}

export const mcpAuthMethods = (probe: McpProbe, endpoint: string): ReadonlyArray<AuthMethod> => {
  if (!probe.requiresAuthentication) return [noAuthMethod]
  if (!probe.requiresOAuth) return [bearerMethod, headersMethod]
  return [
    {
      id: "oauth2",
      label: "OAuth",
      kind: "oauth",
      template: "oauth2",
      oauth: {
        discoveryUrl: endpoint,
        supportsDynamicRegistration: probe.supportsDynamicRegistration,
        ...whenPresent("scopes", probe.scopes.length === 0 ? undefined : probe.scopes)
      }
    },
    bearerMethod,
    headersMethod
  ]
}

const SecurityScheme = Schema.Union([
  Schema.Struct({ type: Schema.Literal("http"), scheme: Schema.String }),
  Schema.Struct({ type: Schema.Literal("apiKey"), in: Schema.Literals(["header", "query"]), name: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("oauth2"),
    flows: Schema.Struct({
      authorizationCode: Schema.Struct({
        authorizationUrl: Schema.String,
        tokenUrl: Schema.String,
        scopes: Schema.optional(Schema.Record(Schema.String, Schema.Json))
      })
    })
  }),
  Schema.Struct({ type: Schema.Literal("openIdConnect"), openIdConnectUrl: Schema.String })
])

const decodeSecurityScheme = Schema.decodeUnknownOption(SecurityScheme)

const securitySchemeMethod = (name: string, scheme: typeof SecurityScheme.Type): AuthMethod | undefined => {
  const named = { id: name, template: name }
  switch (scheme.type) {
    case "http":
      switch (scheme.scheme.toLowerCase()) {
        case "basic":
          return { ...named, label: `${name} (HTTP basic)`, kind: "header", placements: basicPlacements }
        case "bearer":
          return { ...named, label: `${name} (bearer token)`, kind: "header", placements: bearerPlacements }
        default:
          return undefined
      }
    case "apiKey":
      return {
        ...named,
        label: `${name} (API key in ${scheme.in})`,
        kind: "apikey",
        placements: [{ carrier: scheme.in, name: scheme.name, prefix: "" }]
      }
    case "oauth2": {
      const { authorizationUrl, tokenUrl, scopes = {} } = scheme.flows.authorizationCode
      const requested = Object.keys(scopes)
      return {
        ...named,
        label: `${name} (OAuth)`,
        kind: "oauth",
        oauth: { authorizationUrl, tokenUrl, ...whenPresent("scopes", requested.length === 0 ? undefined : requested) }
      }
    }
    case "openIdConnect":
      return { ...named, label: `${name} (OAuth)`, kind: "oauth", oauth: { discoveryUrl: scheme.openIdConnectUrl } }
  }
}

/** The security schemes of an OpenAPI document that the gateway can hold a credential for. */
export const openApiAuthMethods = (
  schemes: ReadonlyArray<readonly [name: string, scheme: Json]>
): ReadonlyArray<AuthMethod> => {
  const methods = schemes.flatMap(
    ([name, scheme]) =>
      Option.getOrUndefined(
        Option.map(decodeSecurityScheme(scheme), (decoded) => securitySchemeMethod(name, decoded))
      ) ?? []
  )
  return methods.length === 0 ? [noAuthMethod] : methods
}

export const findAuthMethod = (methods: ReadonlyArray<AuthMethod>, template: string): Option.Option<AuthMethod> =>
  Option.fromNullishOr(methods.find((method) => method.template === template))

export const requiresAuthentication = (methods: ReadonlyArray<AuthMethod>): boolean =>
  methods.length > 0 && !methods.some((method) => method.kind === "none")
