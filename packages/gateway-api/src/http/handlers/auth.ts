import { DateTime, Duration, Effect } from "effect"
import { HttpServerResponse } from "effect/http"
import type { HttpClient } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { SubjectId, TenantId, type CryptoServices } from "@integragents/contracts"
import type { GoogleIdentityOAuth, LoginHandoffHash } from "@integragents/gateway-core"
import {
  googleIdentityAuthorizationUrl,
  googleIdentityCallbackUrl,
  resolveGoogleIdentity
} from "@integragents/gateway-core"
import {
  catalogProfileTools,
  defaultLocalSubjectId,
  generateLoginHandoff,
  hashLoginHandoff,
  newProfileId,
  newSubjectId,
  newTenantId
} from "@integragents/gateway-core"
import { generateSessionToken, hashPassword, verifyPassword } from "@integragents/gateway-core"
import type { GatewayStore, PasswordHash } from "@integragents/gateway-core"
import { GatewayStoreService } from "@integragents/gateway-core"
import {
  AlreadyExists,
  Forbidden,
  InvalidCredentials,
  LoginHandoffFailed,
  NotImplemented,
  PasswordRequired,
  SignupClosed,
  integrationLogoUrl,
  userOwner,
  whenPresent
} from "@integragents/contracts"
import { Integrations } from "@integragents/integrations"
import { GatewayApi } from "../api.ts"
import { browserPageResponse } from "../browser-page.ts"
import { clearSessionCookie, setSessionCookie } from "../authority.ts"
import { Identity } from "../identity.ts"
import type { SignInPolicy } from "../services.ts"
import { SessionPolicy } from "../services.ts"
import { capture, currentTraceId } from "../observability.ts"

const googlePage = { name: "Google", logoUrl: integrationLogoUrl("google.com") }

const signInFailed = (status: number, content: { readonly title: string; readonly message: string }) =>
  Effect.map(currentTraceId, (traceId) =>
    browserPageResponse(status, {
      outcome: "failure",
      flow: "Signing in with Google",
      integration: googlePage,
      traceId,
      ...content
    })
  )

const googleUnavailable = signInFailed(501, {
  title: "Google sign-in unavailable",
  message: "This gateway has not configured Google sign-in."
})

/** The account these credentials belong to; undefined for an unknown email, an account without a password, or a wrong one. */
const verifyLoginPassword = Effect.fn("Auth.verifyLoginPassword")(function* (
  store: GatewayStore,
  email: string,
  password: string
) {
  const login = yield* store.findLoginByEmail(email)
  if (login === undefined || login.passwordHash === null) return undefined
  return (yield* verifyPassword(password, login.passwordHash)) ? login : undefined
})

const defaultProfileName = "Default"

/**
 * A tenant of its own for a new account, named after the email unless a name is given, with a profile that holds
 * every shared tool and takes those of each service connected later.
 */
const createAccount = Effect.fn("Auth.createAccount")(function* (
  store: GatewayStore,
  integrations: Integrations["Service"],
  account: { readonly email: string; readonly tenantName?: string; readonly passwordHash: PasswordHash | null }
) {
  const { email, passwordHash } = account
  const tenant = yield* store.createTenant({
    id: yield* newTenantId,
    name: account.tenantName || (email.split("@")[0] ?? email)
  })
  const subject = yield* store.createSubject({ id: yield* newSubjectId, tenantId: tenant.id })
  yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: tenant.id,
    name: defaultProfileName,
    capabilities: ["provision_connections"],
    includeNewTools: true,
    tools: yield* catalogProfileTools(integrations)
  })
  const login = yield* store.createLogin({ subjectId: subject.id, tenantId: tenant.id, email, passwordHash })
  return { tenant, login }
})

const safeReturnPath = (candidate: string | undefined): string | null => {
  if (candidate === undefined || !candidate.startsWith("/")) return null
  const base = "https://gateway.invalid"
  const resolved = new URL(candidate, base)
  return resolved.origin === base ? `${resolved.pathname}${resolved.search}${resolved.hash}` : null
}

export const AuthLayer = HttpApiBuilder.group(GatewayApi, "auth", (handlers) =>
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const sessions = yield* SessionPolicy
    const integrations = yield* Integrations
    const secureCookies = sessions.secureCookies

    const issueSession = Effect.fnUntraced(function* (subjectId: SubjectId, tenantId: TenantId) {
      const token = yield* generateSessionToken
      const expiresAt = DateTime.toDateUtc(DateTime.addDuration(yield* DateTime.now, sessionTtl))
      yield* capture(store.createSession({ tokenHash: token.hash, subjectId, tenantId, expiresAt }))
      return { token: token.secret }
    })

    const startSession = (token: string) =>
      setSessionCookie(token, {
        maxAgeSeconds: Duration.toSeconds(sessionTtl),
        secure: secureCookies
      })

    return handlers
      .handle("providers", () =>
        Effect.gen(function* () {
          const signupOpen = yield* capture(sessions.signupOpen())
          const google = sessions.google
          return {
            signupOpen,
            google:
              google === undefined
                ? ({ enabled: false } as const)
                : ({
                    enabled: true,
                    startUrl: "/v1/auth/google/start",
                    callbackUrl: googleIdentityCallbackUrl(google)
                  } as const)
          }
        })
      )
      .handle("cliStart", () =>
        Effect.gen(function* () {
          const google = sessions.google
          if (google === undefined) {
            return yield* new NotImplemented({ feature: "Browser sign-in" })
          }
          const request = yield* generateLoginHandoff
          const expiresAt = DateTime.toDateUtc(DateTime.addDuration(yield* DateTime.now, handoffTtl))
          yield* capture(store.createLoginHandoff({ requestHash: request.hash, expiresAt }))
          const start = new URL("/v1/auth/google/start", googleIdentityCallbackUrl(google))
          start.searchParams.set("handoff", request.secret)
          return {
            requestId: request.secret,
            authorizationUrl: start.toString(),
            expiresAt,
            intervalMs: 1_000
          }
        })
      )
      .handle("cliPoll", (request) =>
        Effect.gen(function* () {
          const requestHash = yield* hashLoginHandoff(request.params["id"])
          const handoff = yield* capture(store.getLoginHandoff(requestHash))
          if (handoff === undefined) {
            return yield* new LoginHandoffFailed({ state: "unknown" })
          }
          if (DateTime.isLessThanOrEqualTo(DateTime.fromDateUnsafe(handoff.expiresAt), yield* DateTime.now)) {
            return yield* new LoginHandoffFailed({ state: "expired" })
          }
          if (handoff.collectedAt !== null) {
            return yield* new LoginHandoffFailed({ state: "collected" })
          }
          const subjectId = handoff.subjectId
          const tenantId = handoff.tenantId
          const email = handoff.email
          if (subjectId === null || tenantId === null || email === null) {
            return { status: "pending" as const, expiresAt: handoff.expiresAt }
          }
          if (!(yield* capture(store.collectLoginHandoff(requestHash)))) {
            return yield* new LoginHandoffFailed({ state: "collected" })
          }
          const session = yield* issueSession(subjectId, tenantId)
          return {
            status: "authenticated" as const,
            token: session.token,
            email
          }
        })
      )
      .handle("googleStart", (request) =>
        Effect.gen(function* () {
          const google = sessions.google
          if (google === undefined) {
            return yield* googleUnavailable
          }
          const handoffSecret = request.query["handoff"]
          const handoffHash = handoffSecret === undefined ? null : yield* hashLoginHandoff(handoffSecret)
          if (handoffHash !== null) {
            const handoff = yield* capture(store.getLoginHandoff(handoffHash))
            const now = yield* DateTime.now
            if (
              handoff === undefined ||
              DateTime.isLessThanOrEqualTo(DateTime.fromDateUnsafe(handoff.expiresAt), now) ||
              handoff.collectedAt !== null
            ) {
              return yield* signInFailed(410, {
                title: "Sign-in link expired",
                message: "Return to the terminal and run `ii login` again."
              })
            }
          }
          const state = yield* generateLoginHandoff
          const returnPath = safeReturnPath(request.query["returnTo"])
          const stateExpiresAt = DateTime.toDateUtc(DateTime.addDuration(yield* DateTime.now, handoffTtl))
          yield* capture(
            store.createIdentityOAuthState({
              stateHash: state.hash,
              provider: "google",
              handoffHash,
              returnPath,
              expiresAt: stateExpiresAt
            })
          )
          return HttpServerResponse.redirect(googleIdentityAuthorizationUrl(google, state.secret), {
            status: 302,
            headers: { "cache-control": "no-store" }
          })
        })
      )
      .handle("googleCallback", (request) =>
        Effect.gen(function* () {
          const google = sessions.google
          if (google === undefined) {
            return yield* googleUnavailable
          }
          const stateSecret = request.query["state"]
          const code = request.query["code"]
          if (stateSecret === undefined || code === undefined) {
            return yield* signInFailed(400, {
              title: "Sign-in failed",
              message: "Google did not return a complete sign-in response."
            })
          }
          const state = yield* capture(store.consumeIdentityOAuthState(yield* hashLoginHandoff(stateSecret)))
          if (state === undefined) {
            return yield* signInFailed(400, {
              title: "Sign-in expired",
              message: "This sign-in could not be verified. Start again."
            })
          }
          const outcome = yield* completeGoogleSignIn(
            { store, sessions, integrations },
            google,
            code,
            state,
            issueSession
          )
          if (outcome._tag === "page") {
            return yield* signInFailed(outcome.status, { title: outcome.title, message: outcome.message })
          }
          yield* startSession(outcome.token)
          if (state.handoffHash !== null) {
            return browserPageResponse(200, {
              outcome: "success",
              integration: googlePage,
              title: "Signed in",
              message: "The terminal is authenticated. You can close this window and return to ii."
            })
          }
          return HttpServerResponse.redirect(state.returnPath ?? "/", {
            status: 302,
            headers: { "cache-control": "no-store" }
          })
        })
      )
      .handle("signup", (request) =>
        Effect.gen(function* () {
          if (!(yield* capture(sessions.signupOpen()))) {
            return yield* new SignupClosed()
          }
          const body = request.payload
          if ((yield* capture(store.findLoginByEmail(body.email))) !== undefined) {
            return yield* new AlreadyExists({ resource: "account", id: body.email })
          }
          const passwordHash = yield* capture(hashPassword(body.password))
          const { tenant, login } = yield* capture(
            createAccount(store, integrations, {
              email: body.email,
              ...whenPresent("tenantName", body.tenantName?.trim()),
              passwordHash
            })
          )
          const session = yield* issueSession(login.subjectId, tenant.id)
          yield* startSession(session.token)
          return {
            tenant: { id: tenant.id, name: tenant.name },
            subjectId: login.subjectId,
            email: body.email
          }
        })
      )
      .handle("login", (request) =>
        Effect.gen(function* () {
          const login = yield* capture(verifyLoginPassword(store, request.payload.email, request.payload.password))
          if (login === undefined) {
            return yield* new InvalidCredentials()
          }
          const session = yield* issueSession(login.subjectId, login.tenantId)
          yield* startSession(session.token)
          return {
            email: login.email,
            subjectId: login.subjectId
          }
        })
      )
      .handle("logout", () =>
        Effect.gen(function* () {
          const caller = yield* Identity
          if (caller.kind === "session") {
            yield* capture(store.revokeSession(caller.tokenHash))
          }
          yield* clearSessionCookie({ secure: secureCookies })
          return { loggedOut: true }
        })
      )
      .handle("whoami", () =>
        Effect.gen(function* () {
          const caller = yield* Identity
          if (caller.kind === "session") {
            const login = yield* capture(store.findLoginBySubject(caller.subjectId))
            const identities = yield* capture(store.listExternalIdentities(caller.subjectId))
            return {
              authenticated: true as const,
              kind: "session" as const,
              email: caller.email,
              tenantId: caller.tenantId,
              subjectId: caller.subjectId,
              hasPassword: login?.passwordHash !== null && login?.passwordHash !== undefined,
              identityProviders: identities.map((identity) => identity.provider)
            }
          }
          if (caller.kind === "key" || caller.kind === "grant") {
            return {
              authenticated: true as const,
              kind: "profile" as const,
              profileId: caller.profile.id,
              tenantId: caller.profile.tenantId,
              capabilities: caller.profile.capabilities
            }
          }
          if (caller.kind === "local") {
            return {
              authenticated: true as const,
              kind: "local" as const,
              profileId: caller.profile.id,
              tenantId: caller.profile.tenantId,
              subjectId: defaultLocalSubjectId
            }
          }
          return { authenticated: false as const }
        })
      )
      .handle("changeEmail", (request) =>
        Effect.gen(function* () {
          const caller = yield* Identity
          if (caller.kind !== "session") {
            return yield* new Forbidden({ code: "not-permitted" })
          }
          const body = request.payload
          const login = yield* capture(verifyLoginPassword(store, caller.email, body.password))
          if (login === undefined) {
            return yield* new InvalidCredentials()
          }
          if (body.email !== login.email && (yield* capture(store.findLoginByEmail(body.email))) !== undefined) {
            return yield* new AlreadyExists({ resource: "account", id: body.email })
          }
          yield* capture(store.changeLoginEmail(caller.subjectId, body.email))
          return { email: body.email }
        })
      )
      .handle("changePassword", (request) =>
        Effect.gen(function* () {
          const caller = yield* Identity
          if (caller.kind !== "session") {
            return yield* new Forbidden({ code: "not-permitted" })
          }
          const body = request.payload
          const login = yield* capture(store.findLoginByEmail(caller.email))
          const currentPassword = body.currentPassword
          const passwordHash = login === undefined ? null : login.passwordHash
          const accepted =
            login !== undefined &&
            (passwordHash === null
              ? currentPassword === undefined
              : currentPassword !== undefined && (yield* capture(verifyPassword(currentPassword, passwordHash))))
          if (!accepted || login === undefined) {
            return yield* new InvalidCredentials()
          }
          const newPasswordHash = yield* capture(hashPassword(body.newPassword))
          yield* capture(store.changeLoginPassword(caller.subjectId, newPasswordHash))
          const revoked = yield* capture(store.revokeSubjectSessions(caller.subjectId, caller.tokenHash))
          return { updated: true as const, revokedSessions: revoked }
        })
      )
      .handle("deleteAccount", (request) =>
        Effect.gen(function* () {
          const caller = yield* Identity
          if (caller.kind !== "session") {
            return yield* new Forbidden({ code: "not-permitted" })
          }
          const body = request.payload
          const login = yield* capture(store.findLoginByEmail(caller.email))
          const passwordHash = login?.passwordHash ?? null
          if (login !== undefined && passwordHash === null) {
            return yield* new PasswordRequired()
          }
          const presented = body.password
          const accepted =
            login !== undefined &&
            passwordHash !== null &&
            presented !== undefined &&
            (yield* capture(verifyPassword(presented, passwordHash)))
          if (!accepted) {
            return yield* new InvalidCredentials()
          }
          const own = yield* capture(integrations.listConnections({ owner: userOwner(caller.subjectId) }))
          yield* Effect.forEach(own, (connection) => capture(integrations.removeConnection(connection)), {
            discard: true
          })
          yield* capture(store.deleteSubject(caller.subjectId))
          if ((yield* capture(store.countSubjects(caller.tenantId))) === 0) {
            yield* capture(store.deleteTenant(caller.tenantId))
          }
          yield* clearSessionCookie({ secure: secureCookies })
          return { deleted: true }
        })
      )
  })
)

const sessionTtl = Duration.days(30)

const handoffTtl = Duration.minutes(10)

type GoogleCallbackOutcome =
  | {
      readonly _tag: "page"
      readonly status: number
      readonly title: string
      readonly message: string
    }
  | {
      readonly _tag: "signedIn"
      readonly token: string
    }

const completeGoogleSignIn = (
  dependencies: {
    readonly store: GatewayStore
    readonly sessions: SignInPolicy
    readonly integrations: Integrations["Service"]
  },
  google: GoogleIdentityOAuth,
  code: string,
  state: { readonly handoffHash: LoginHandoffHash | null },
  issueSession: (
    subjectId: SubjectId,
    tenantId: TenantId
  ) => Effect.Effect<{ readonly token: string }, never, CryptoServices>
): Effect.Effect<GoogleCallbackOutcome, never, CryptoServices | HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const store = dependencies.store
    const identity = yield* Effect.result(resolveGoogleIdentity(google, code))
    if (identity._tag === "Failure") {
      return {
        _tag: "page",
        status: 502,
        title: "Sign-in failed",
        message: "Google could not be reached to confirm this sign-in. Try again."
      } as const
    }
    const existingIdentity = yield* capture(store.findExternalIdentity("google", identity.success.providerSubject))
    let login = yield* capture(
      existingIdentity === undefined
        ? store.findLoginByEmail(identity.success.email)
        : store.findLoginBySubject(existingIdentity.subjectId)
    )

    if (login === undefined) {
      if (!(yield* capture(dependencies.sessions.signupOpen()))) {
        return {
          _tag: "page",
          status: 403,
          title: "Account not found",
          message: "This gateway does not allow new accounts. Ask an operator to invite or create yours."
        } as const
      }
      login = (yield* capture(
        createAccount(store, dependencies.integrations, { email: identity.success.email, passwordHash: null })
      )).login
    }

    yield* capture(
      store.createExternalIdentity({
        provider: "google",
        providerSubject: identity.success.providerSubject,
        subjectId: login.subjectId,
        tenantId: login.tenantId,
        email: identity.success.email
      })
    )
    const handoffHash = state.handoffHash
    if (handoffHash !== null) {
      const completed = yield* capture(
        store.completeLoginHandoff({
          requestHash: handoffHash,
          subjectId: login.subjectId,
          tenantId: login.tenantId,
          email: login.email
        })
      )
      if (!completed) {
        return {
          _tag: "page",
          status: 410,
          title: "Terminal sign-in expired",
          message: "Return to the terminal and run `ii login` again."
        } as const
      }
    }
    const session = yield* issueSession(login.subjectId, login.tenantId)
    return {
      _tag: "signedIn",
      token: session.token
    } as const
  })
