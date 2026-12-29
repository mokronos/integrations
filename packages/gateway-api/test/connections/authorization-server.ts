import { createHash } from "node:crypto"
import { Option, Schema } from "effect"
import { whenPresent } from "@integragents/contracts"
import { recordedAuthorizationServer, recordedResource } from "./recording.ts"
import type { Recording } from "./recording.ts"

export interface OwnApp {
  readonly clientId: string
  readonly clientSecret: string
}

export interface TokenBehavior {
  /** Seconds an access token lives; the provider names no expiry when absent. */
  readonly lifetime?: number
  /** `rotating` spends a refresh token with its use; `lasting` keeps the first one and issues no other. */
  readonly refresh?: "rotating" | "lasting"
  /** Issues a refresh token only when the authorization asked this way. */
  readonly refreshNeeds?: readonly [name: string, value: string]
  /** Answers form-encoded unless asked for JSON, refusals too, and always with HTTP 200. */
  readonly github?: boolean
  /** Wraps answers in Slack's `ok` envelope, refusals too, always with HTTP 200. */
  readonly slack?: boolean
}

export interface AuthorizationBehavior {
  /** The app a person has to create at the provider, where clients cannot register themselves. */
  readonly ownApp?: OwnApp
  /** Whom registration is open to, when the provider turns others away. */
  readonly registration?: "refused"
  /** The client authentication a registration gets, whatever it asks for. */
  readonly registersAs?: "client_secret_basic" | "client_secret_post"
  readonly tokens?: TokenBehavior
}

interface Client {
  readonly id: string
  readonly secret: string | undefined
  /** Undefined for an app made by hand, which may use any method the server lists. */
  readonly method: string | undefined
  /** Undefined for an app made by hand, whose redirect a person entered at the provider. */
  readonly redirects: ReadonlyArray<string> | undefined
}

interface Grant {
  readonly client: string
  readonly scope: string
  readonly refreshable: boolean
}

const Registration = Schema.fromJsonString(
  Schema.Struct({
    client_name: Schema.String,
    redirect_uris: Schema.NonEmptyArray(Schema.String),
    grant_types: Schema.Array(Schema.String),
    response_types: Schema.Array(Schema.String),
    token_endpoint_auth_method: Schema.optional(Schema.String)
  })
)

const ClientDocument = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.String,
  redirect_uris: Schema.Array(Schema.String)
})

const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url")

export interface SimulatedAuthorizationServer {
  readonly answers: (request: Request) => Promise<Response | undefined>
  /** Whether the bearer token opens the MCP server right now. */
  readonly opens: (token: string) => boolean
  readonly expireAccessTokens: () => void
  /** Ends every grant, as a person removing the app at the provider does. */
  readonly revokeGrants: () => void
  readonly registrations: () => number
  readonly refreshes: () => number
}

/**
 * The provider's authorization server: its recorded metadata decides what it accepts, and it is as strict as the
 * specifications let it be, so a client that is only nearly right fails here.
 */
export const simulateAuthorizationServer = (
  recording: Recording,
  behavior: AuthorizationBehavior,
  fetchDocument: (url: string) => Promise<Response>
): SimulatedAuthorizationServer | undefined => {
  const metadata = recordedAuthorizationServer(recording)
  if (metadata === undefined) return undefined
  const resource = recordedResource(recording)
  const tokens = behavior.tokens ?? { lifetime: 3600, refresh: "rotating" }
  const methods = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic", "client_secret_post"]
  const knownScopes = [...(metadata.scopes_supported ?? []), ...(resource?.scopes_supported ?? [])]

  const clients = new Map<string, Client>()
  const ownApp = behavior.ownApp
  if (ownApp !== undefined) {
    clients.set(ownApp.clientId, {
      id: ownApp.clientId,
      secret: ownApp.clientSecret,
      method: undefined,
      redirects: undefined
    })
  }
  const codes = new Map<string, Grant & { readonly redirect: string; readonly challenge: string }>()
  const access = new Map<string, Grant & { readonly expiresAt: number }>()
  const refresh = new Map<string, Grant>()
  let issued = 0
  let registrations = 0
  let refreshes = 0
  const next = (kind: string) => `${kind}-${String((issued += 1))}-${sha256(`${metadata.issuer}${issued}`)}`

  const register = async (request: Request): Promise<Response> => {
    if (behavior.registration === "refused") {
      return Response.json({ error: "access_denied", error_description: "Client is not approved" }, { status: 403 })
    }
    const asked = Schema.decodeUnknownOption(Registration)(await request.text())
    if (Option.isNone(asked)) return Response.json({ error: "invalid_client_metadata" }, { status: 400 })
    const method = behavior.registersAs ?? asked.value.token_endpoint_auth_method ?? "client_secret_basic"
    if (!methods.includes(method)) return Response.json({ error: "invalid_client_metadata" }, { status: 400 })
    registrations += 1
    const id = next("client")
    const secret = method === "none" ? undefined : next("secret")
    clients.set(id, { id, secret, method, redirects: asked.value.redirect_uris })
    return Response.json(
      {
        ...asked.value,
        client_id: id,
        token_endpoint_auth_method: method,
        ...whenPresent("client_secret", secret),
        ...whenPresent("client_secret_expires_at", secret === undefined ? undefined : 0)
      },
      { status: 201 }
    )
  }

  const findClient = async (id: string): Promise<Client | undefined> => {
    const known = clients.get(id)
    if (known !== undefined) return known
    if (metadata.client_id_metadata_document_supported !== true || !id.startsWith("https://")) return undefined
    const document = Schema.decodeUnknownOption(ClientDocument)(await (await fetchDocument(id)).json())
    if (Option.isNone(document) || document.value.client_id !== id) return undefined
    const client: Client = { id, secret: undefined, method: "none", redirects: document.value.redirect_uris }
    clients.set(id, client)
    return client
  }

  /** The person signs in and agrees at once; a request the provider would show an error page for answers 400. */
  const authorize = async (url: URL): Promise<Response> => {
    const wrong = (problem: string) => new Response(`${metadata.issuer}: ${problem}`, { status: 400 })
    const asked = (name: string) => url.searchParams.get(name) ?? ""
    const client = await findClient(asked("client_id"))
    if (client === undefined) return wrong(`unknown client ${asked("client_id")}`)
    const redirect = asked("redirect_uri")
    if (client.redirects !== undefined && !client.redirects.includes(redirect)) return wrong(`redirect ${redirect}`)
    if (asked("response_type") !== "code") return wrong("response_type")
    if (asked("code_challenge_method") !== "S256" || asked("code_challenge").length !== 43) return wrong("PKCE")
    if (asked("state") === "") return wrong("state")
    if (resource !== undefined && asked("resource") !== resource.resource) return wrong(`resource ${asked("resource")}`)
    const scopes = asked("scope")
      .split(" ")
      .filter((scope) => scope !== "")
    const unknownScope = knownScopes.length === 0 ? undefined : scopes.find((scope) => !knownScopes.includes(scope))
    if (unknownScope !== undefined) return wrong(`scope ${unknownScope}`)

    const code = next("code")
    const needs = tokens.refreshNeeds
    codes.set(code, {
      client: client.id,
      scope: scopes.join(" "),
      redirect,
      challenge: asked("code_challenge"),
      refreshable: tokens.refresh !== undefined && (needs === undefined || asked(needs[0]) === needs[1])
    })
    const back = new URL(redirect)
    back.searchParams.set("code", code)
    back.searchParams.set("state", asked("state"))
    if (metadata.authorization_response_iss_parameter_supported === true) back.searchParams.set("iss", metadata.issuer)
    return new Response(null, { status: 302, headers: { location: back.href } })
  }

  const authenticated = (request: Request, form: URLSearchParams): Client | undefined => {
    const basic = /^Basic (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1]
    const [basicId, basicSecret] = basic === undefined ? [] : atob(basic).split(":").map(decodeURIComponent)
    const posted = form.get("client_secret")
    const used = basic !== undefined ? "client_secret_basic" : posted === null ? "none" : "client_secret_post"
    const client = clients.get(basicId ?? form.get("client_id") ?? "")
    if (client === undefined || !methods.includes(used)) return undefined
    if (client.method !== undefined && client.method !== used) return undefined
    return (basicSecret ?? posted ?? undefined) === client.secret ? client : undefined
  }

  const token = async (request: Request): Promise<Response> => {
    const json = request.headers.get("accept")?.includes("application/json") === true
    const say = (body: Record<string, string | number | boolean>, status: number): Response => {
      if (tokens.slack === true) return Response.json({ ok: status === 200, ...body })
      if (tokens.github === true) {
        return json
          ? Response.json(body)
          : new Response(new URLSearchParams(Object.entries(body).map(([name, value]) => [name, String(value)])))
      }
      return Response.json(body, { status })
    }
    if (request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") !== true) {
      return say({ error: "invalid_request" }, 400)
    }
    const form = new URLSearchParams(await request.text())
    const client = authenticated(request, form)
    if (client === undefined) return say({ error: "invalid_client" }, 401)
    if (resource !== undefined && form.get("resource") !== resource.resource) {
      return say({ error: "invalid_target" }, 400)
    }

    const issue = (grant: Grant, keptRefresh: string | undefined): Response => {
      const accessToken = next("access")
      access.set(accessToken, { ...grant, expiresAt: Date.now() + (tokens.lifetime ?? 1e9) * 1000 })
      const refreshToken = grant.refreshable ? (keptRefresh ?? next("refresh")) : undefined
      if (refreshToken !== undefined) refresh.set(refreshToken, grant)
      return say(
        {
          access_token: accessToken,
          token_type: tokens.github === true ? "bearer" : "Bearer",
          scope: tokens.github === true ? grant.scope.replaceAll(" ", ",") : grant.scope,
          ...whenPresent("expires_in", tokens.lifetime),
          ...whenPresent("refresh_token", keptRefresh === undefined ? refreshToken : undefined)
        },
        200
      )
    }

    if (form.get("grant_type") === "authorization_code") {
      const code = form.get("code") ?? ""
      const pending = codes.get(code)
      codes.delete(code)
      return pending === undefined ||
        pending.client !== client.id ||
        pending.redirect !== form.get("redirect_uri") ||
        pending.challenge !== sha256(form.get("code_verifier") ?? "")
        ? say({ error: tokens.github === true ? "bad_verification_code" : "invalid_grant" }, 400)
        : issue(pending, undefined)
    }
    if (form.get("grant_type") === "refresh_token") {
      const presented = form.get("refresh_token") ?? ""
      const grant = refresh.get(presented)
      if (grant === undefined || grant.client !== client.id) {
        return say({ error: tokens.github === true ? "bad_refresh_token" : "invalid_grant" }, 400)
      }
      refreshes += 1
      if (tokens.refresh === "lasting") return issue(grant, presented)
      refresh.delete(presented)
      return issue(grant, undefined)
    }
    return say({ error: "unsupported_grant_type" }, 400)
  }

  return {
    answers: async (request) => {
      const url = new URL(request.url)
      const address = `${url.origin}${url.pathname}`
      if (request.method === "GET" && address === metadata.authorization_endpoint) return authorize(url)
      if (request.method !== "POST") return undefined
      if (address === metadata.token_endpoint) return token(request)
      return address === metadata.registration_endpoint ? register(request) : undefined
    },
    opens: (presented) => {
      const held = access.get(presented)
      return held !== undefined && held.expiresAt > Date.now()
    },
    expireAccessTokens: () => access.clear(),
    revokeGrants: () => {
      access.clear()
      refresh.clear()
    },
    registrations: () => registrations,
    refreshes: () => refreshes
  }
}
