import { Option, Schema } from "effect"
import { whenPresent } from "@integragents/contracts"
import type { AuthMethod, AuthPlacement, Json } from "@integragents/contracts"
import { bearerPlacements, noAuthMethod } from "../catalog/auth-methods.ts"

const basicPlacements: ReadonlyArray<AuthPlacement> = [
  {
    carrier: "header",
    name: "Authorization",
    prefix: "Basic "
  }
]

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
