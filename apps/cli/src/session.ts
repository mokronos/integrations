import { chmod, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { DateTime, Duration, Effect, Option, Schedule, Schema } from "effect"
import type { HttpClient, HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import {
  asGatewayError,
  integrationsHome,
  gatewayTransport,
  readGatewayMetadata,
  resolveOperatorConnection
} from "@integragents/client"
import type { GatewayTransport } from "@integragents/client"
import {
  attempt,
  cliError,
  type IntegrationsCliError,
  openBrowser,
  resolveGatewayUrl,
  selectedGatewayUrl
} from "./connection.ts"
import type { ChildProcessSpawner } from "effect/process"
import { GatewayApi } from "@integragents/gateway-api/definition"
import type { GatewayError } from "@integragents/contracts"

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

const sessionToken = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<string, IntegrationsCliError> => {
  const match = /(?:^|;\s*)integrations_session=([^;]+)/.exec(response.headers["set-cookie"] ?? "")
  return match?.[1] === undefined
    ? Effect.fail(cliError("The gateway accepted the login but did not return a session"))
    : Effect.succeed(match[1])
}

/** Signs in with a password, or claims the gateway with one, and saves the session. */
export const authenticateOperator = Effect.fn("Session.authenticate")(function* (
  route: "login" | "signup",
  input: { readonly email: string; readonly password: string; readonly tenantName?: string }
): Effect.fn.Return<OperatorSession, IntegrationsCliError | GatewayError, HttpClient.HttpClient> {
  const url = yield* resolveGatewayUrl()
  yield* readGatewayMetadata(url)
  const { auth } = yield* HttpApiClient.make(GatewayApi, { baseUrl: url })
  const request = { payload: input, responseMode: "decoded-and-response" } as const
  const [, response] = yield* route === "signup"
    ? Effect.mapError(auth.signup(request), asGatewayError)
    : Effect.mapError(auth.login(request), asGatewayError)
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
  yield* readGatewayMetadata(url)
  const { auth } = yield* HttpApiClient.make(GatewayApi, { baseUrl: url })
  const start = yield* auth.cliStart().pipe(Effect.mapError(asGatewayError))
  yield* options.onAuthorization(start.authorizationUrl)
  if (!options.noOpen) yield* openBrowser(start.authorizationUrl)

  const patience = Duration.min(
    DateTime.distance(yield* DateTime.now, DateTime.fromDateUnsafe(start.expiresAt)),
    Duration.seconds(options.timeoutSeconds)
  )
  const settled = yield* Effect.gen(function* () {
    const poll = yield* auth.cliPoll({ params: { id: start.requestId } }).pipe(Effect.mapError(asGatewayError))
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
  const selected = yield* selectedGatewayUrl()
  if (Option.isSome(selected) && selected.value !== session.url) {
    return yield* cliError(
      `The saved session belongs to ${session.url}, but the selected gateway is ${selected.value}. Run \`ii login\` again.`
    )
  }
  return yield* gatewayTransport({ url: session.url, sessionToken: session.token })
})

export const logoutOperator = Effect.fn("Session.logout")(function* (): Effect.fn.Return<
  void,
  IntegrationsCliError,
  HttpClient.HttpClient
> {
  const session = yield* Effect.orElseSucceed(readOperatorSession(), () => undefined)
  if (session !== undefined) {
    const transport = yield* gatewayTransport({ url: session.url, sessionToken: session.token })
    const logout = yield* HttpApiClient.endpoint(GatewayApi, { ...transport, group: "auth", endpoint: "logout" })
    yield* Effect.ignore(logout())
  }
  yield* clearOperatorSession()
})
