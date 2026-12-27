import { chmod, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { Config, DateTime, Duration, Effect, Option, Schedule, Schema } from "effect"
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http"
import type { HttpClientResponse, HttpMethod } from "effect/http"
import {
  asGatewayError,
  integrationsHome,
  gatewayTransport,
  readGatewayMetadata,
  readGatewayConfig,
  resolveOperatorConnection
} from "@integragents/client"
import type { GatewayTransport } from "@integragents/client"
import { attempt, cliError, type IntegrationsCliError, openBrowser } from "./connection.ts"
import type { ChildProcessSpawner } from "effect/process"
import { GatewayError, optionalText, UnexpectedResponse, whenPresentMap } from "@integragents/contracts"

const OperatorSession = Schema.Struct({
  url: Schema.String,
  token: Schema.String,
  email: Schema.String
})
export type OperatorSession = typeof OperatorSession.Type

const OperatorSessionJson = Schema.fromJsonString(OperatorSession)
const decodeOperatorSession = Schema.decodeUnknownEffect(OperatorSessionJson)
const encodeOperatorSession = Schema.encodeSync(OperatorSessionJson)

export const operatorSessionPath = (): string => path.join(integrationsHome(), "operator-session.json")

const configuredUrl = optionalText("INTEGRATIONS_URL").pipe(
  Config.map(Option.map((value) => value.replace(/\/+$/, "")))
)

export const resolveGatewayUrl = Effect.fn("Session.resolveGatewayUrl")(function* (): Effect.fn.Return<
  string,
  IntegrationsCliError
> {
  const explicit = yield* Effect.orDie(configuredUrl)
  if (Option.isSome(explicit)) return explicit.value
  const config = yield* attempt(() => readGatewayConfig(integrationsHome()))
  if (config !== undefined) return config.url.replace(/\/+$/, "")
  return yield* cliError("No gateway found. Set INTEGRATIONS_URL, or start the local gateway with `ii serve`.")
})

export const readOperatorSession = Effect.fn("Session.read")(function* (): Effect.fn.Return<
  OperatorSession | undefined,
  IntegrationsCliError
> {
  const file = Bun.file(operatorSessionPath())
  if (!(yield* attempt(() => file.exists()))) return undefined
  const source = yield* attempt(() => file.text())
  return yield* decodeOperatorSession(source).pipe(
    Effect.mapError((cause) => cliError(`The saved ii session is invalid: ${cause.message}`))
  )
})

export const writeOperatorSession = Effect.fn("Session.write")((session: OperatorSession) =>
  attempt(async () => {
    const destination = operatorSessionPath()
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
    await Bun.write(destination, `${encodeOperatorSession(session)}\n`)
    await chmod(destination, 0o600)
  })
)

export const clearOperatorSession = Effect.fn("Session.clear")(() =>
  attempt(() => rm(operatorSessionPath(), { force: true }))
)

const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))

const decodeGatewayError = Schema.decodeUnknownOption(GatewayError)

const gatewayCall = Effect.fn("Session.call")(function* (
  method: HttpMethod.HttpMethod,
  url: string,
  options: {
    readonly headers?: Record<string, string>
    readonly body?: typeof Schema.Json.Type
  } = {}
): Effect.fn.Return<
  { readonly response: HttpClientResponse.HttpClientResponse; readonly payload: typeof Schema.Json.Type },
  GatewayError,
  HttpClient.HttpClient
> {
  const request = HttpClientRequest.make(method)(url, { headers: options.headers ?? {} })
  const response = yield* HttpClient.execute(
    options.body === undefined ? request : HttpClientRequest.setBody(request, HttpBody.jsonUnsafe(options.body))
  ).pipe(Effect.mapError(asGatewayError))
  const source = yield* response.text.pipe(Effect.mapError(asGatewayError))
  const unexpected = new UnexpectedResponse({ method, url, status: response.status })
  const payload =
    source.trim().length === 0 ? {} : yield* decodeJsonText(source).pipe(Effect.mapError(() => unexpected))
  if (response.status >= 200 && response.status < 300) return { response, payload }
  return yield* Option.getOrElse(decodeGatewayError(payload), (): GatewayError => unexpected)
})

const CliLoginStart = Schema.Struct({
  requestId: Schema.String,
  authorizationUrl: Schema.String,
  expiresAt: Schema.String,
  intervalMs: Schema.Number
})

const CliLoginPoll = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending"), expiresAt: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("authenticated"),
    token: Schema.String,
    email: Schema.String
  })
])

const decodeLoginStart = Schema.decodeUnknownEffect(CliLoginStart)
const decodeLoginPoll = Schema.decodeUnknownEffect(CliLoginPoll)

const decoded = <A>(effect: Effect.Effect<A, Schema.SchemaError>): Effect.Effect<A, IntegrationsCliError> =>
  Effect.mapError(effect, (cause) => cliError(cause.message))

const sessionToken = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<string, IntegrationsCliError> => {
  const match = /(?:^|;\s*)integrations_session=([^;]+)/.exec(response.headers["set-cookie"] ?? "")
  return match?.[1] === undefined
    ? Effect.fail(cliError("The gateway accepted the login but did not return a session"))
    : Effect.succeed(match[1])
}

const verifyGateway = (url: string): Effect.Effect<void, GatewayError, HttpClient.HttpClient> =>
  Effect.asVoid(readGatewayMetadata(url))

/** Signs in with a password, or claims the gateway with one, and saves the session. */
export const authenticateOperator = Effect.fn("Session.authenticate")(function* (
  route: "login" | "signup",
  input: { readonly email: string; readonly password: string; readonly tenantName?: string }
): Effect.fn.Return<OperatorSession, IntegrationsCliError | GatewayError, HttpClient.HttpClient> {
  const url = yield* resolveGatewayUrl()
  yield* verifyGateway(url)
  const { response } = yield* gatewayCall("POST", `${url}/v1/auth/${route}`, { body: input })
  const session = { url, token: yield* sessionToken(response), email: input.email }
  yield* writeOperatorSession(session)
  return session
})

export const loginOperatorInBrowser = Effect.fn("Session.loginInBrowser")(function* (options: {
  readonly noOpen: boolean
  readonly timeoutSeconds: number
  readonly onAuthorization: (url: string) => Effect.Effect<void>
}): Effect.fn.Return<
  OperatorSession,
  IntegrationsCliError | GatewayError,
  ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
> {
  const url = yield* resolveGatewayUrl()
  yield* verifyGateway(url)
  const started = yield* gatewayCall("POST", `${url}/v1/auth/cli/start`)
  const start = yield* decoded(decodeLoginStart(started.payload))
  yield* options.onAuthorization(start.authorizationUrl)
  if (!options.noOpen) yield* openBrowser(start.authorizationUrl)

  const patience = Duration.min(
    DateTime.distance(yield* DateTime.now, DateTime.makeUnsafe(start.expiresAt)),
    Duration.seconds(options.timeoutSeconds)
  )
  const settled = yield* Effect.gen(function* () {
    const polled = yield* gatewayCall("GET", `${url}/v1/auth/cli/${encodeURIComponent(start.requestId)}`)
    const poll = yield* decoded(decodeLoginPoll(polled.payload))
    if (poll.status !== "authenticated") return undefined
    return { url, token: poll.token, email: poll.email }
  }).pipe(
    Effect.repeat({
      schedule: Schedule.spaced(Duration.max(Duration.millis(250), Duration.millis(start.intervalMs))),
      while: (session) => session === undefined
    }),
    Effect.timeoutOrElse({ duration: patience, orElse: () => Effect.succeed(undefined) })
  )
  if (settled === undefined) {
    return yield* cliError("Browser login timed out. Run `ii login` to start a fresh sign-in.")
  }
  yield* writeOperatorSession(settled)
  return settled
})

export interface ControlPlaneClient {
  readonly url: string
  readonly request: (
    method: "GET" | "POST" | "DELETE",
    route: string,
    body?: typeof Schema.Json.Type
  ) => Effect.Effect<typeof Schema.Json.Type, GatewayError, HttpClient.HttpClient>
}

const controlPlaneRequest = (url: string, headers: Record<string, string>): ControlPlaneClient["request"] =>
  Effect.fn("Session.controlPlaneRequest")(function* (method, route, body) {
    const { payload } = yield* gatewayCall(method, `${url}${route}`, {
      headers,
      ...whenPresentMap("body", body, (present) => present)
    })
    return payload
  })

export const connectToControlPlane = Effect.fn("Session.connectToControlPlane")(function* (): Effect.fn.Return<
  ControlPlaneClient,
  IntegrationsCliError | GatewayError,
  HttpClient.HttpClient
> {
  const session = yield* readOperatorSession()
  if (session === undefined) {
    const connection = yield* attempt(() => resolveOperatorConnection())
    if (connection === undefined) {
      return yield* cliError(
        "No operator credential found. Sign in with `ii login`, or set INTEGRATIONS_URL and INTEGRATIONS_ADMIN_API_KEY."
      )
    }
    yield* verifyGateway(connection.url)
    return {
      url: connection.url,
      request: controlPlaneRequest(connection.url, {
        authorization: `Bearer ${connection.apiKey}`
      })
    }
  }
  const selectedUrl = yield* resolveGatewayUrl()
  if (selectedUrl !== session.url) {
    return yield* cliError(
      `The saved session belongs to ${session.url}, but the selected gateway is ${selectedUrl}. Run \`ii login\` again.`
    )
  }
  yield* verifyGateway(session.url)
  return {
    url: session.url,
    request: controlPlaneRequest(session.url, {
      cookie: `integrations_session=${session.token}`,
      origin: session.url
    })
  }
})

export const connectToOperatorGateway = Effect.fn("Session.connectToOperatorGateway")(function* (): Effect.fn.Return<
  GatewayTransport,
  IntegrationsCliError,
  HttpClient.HttpClient
> {
  const session = yield* readOperatorSession()
  if (session === undefined) {
    const connection = yield* attempt(() => resolveOperatorConnection())
    if (connection === undefined) {
      return yield* cliError(
        "No operator credential found. Sign in with `ii login`, or set INTEGRATIONS_URL and INTEGRATIONS_ADMIN_API_KEY."
      )
    }
    return yield* gatewayTransport(connection)
  }
  const selectedUrl = yield* resolveGatewayUrl()
  if (selectedUrl !== session.url) {
    return yield* cliError(
      `The saved session belongs to ${session.url}, but the selected gateway is ${selectedUrl}. Run \`ii login\` again.`
    )
  }
  return yield* gatewayTransport({ url: session.url, sessionToken: session.token })
})

export const logoutOperator = Effect.fn("Session.logout")(function* (): Effect.fn.Return<
  void,
  IntegrationsCliError,
  HttpClient.HttpClient
> {
  const session = yield* readOperatorSession()
  if (session === undefined) return
  yield* gatewayCall("POST", `${session.url}/v1/auth/logout`, {
    headers: { cookie: `integrations_session=${session.token}`, origin: session.url }
  }).pipe(Effect.ignore, Effect.ensuring(Effect.orDie(clearOperatorSession())))
})
