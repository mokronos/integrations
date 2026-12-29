import { Option } from "effect"
import { customHeadersTemplate, whenPresent } from "@integragents/contracts"
import type { AuthMethod, AuthPlacement, McpProbe } from "@integragents/contracts"

/** A connection's credential, and where its auth method says it goes in a request. */
export interface ResolvedCredential {
  readonly value: string
  readonly placements: ReadonlyArray<AuthPlacement>
  /** Sent as they are, in place of `value`. */
  readonly headers?: Readonly<Record<string, string>>
}

export const bearerPlacements: ReadonlyArray<AuthPlacement> = [
  {
    carrier: "header",
    name: "Authorization",
    prefix: "Bearer "
  }
]

export const noAuthMethod: AuthMethod = {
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

export const findAuthMethod = (methods: ReadonlyArray<AuthMethod>, template: string): Option.Option<AuthMethod> =>
  Option.fromNullishOr(methods.find((method) => method.template === template))

export const requiresAuthentication = (methods: ReadonlyArray<AuthMethod>): boolean =>
  methods.length > 0 && !methods.some((method) => method.kind === "none")
