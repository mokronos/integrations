import {
  AuthMethod,
  OAuthSessionState,
  ProfileId,
  SubjectId,
  TenantId,
  userOwner,
  whenPresent
} from "@integragents/contracts"

import { Clock, Context, Deferred, Effect, Exit, Schema, Scope } from "effect"
import type { SqlClient } from "effect/sql"
import { randomUuid } from "@integragents/contracts"
import { authorizeOAuthFlow, captureConnectedTools } from "@integragents/integrations"
import type { StorageError } from "@integragents/integrations"
import { toGatewayError } from "../errors.ts"
import type { CallerFailure } from "../errors.ts"
import { OAuthFlowError, startRemoteAuthorization } from "./flows.ts"
import type { LocalAuthorizer, OAuthOperations } from "./flows.ts"

/**
 * Everything needed to run the authorization again, minus the OAuth client
 * credentials: a secret belongs in the credential store, not in a session.
 */
export const OAuthSessionRequest = Schema.Struct({
  integration: Schema.String,
  connection: Schema.String,
  authMethod: AuthMethod,
  timeoutMs: Schema.optional(Schema.Number),
  bindingTenant: Schema.optional(TenantId),
  /** The profile whose app asked for the connection; a new connection's tools join it. */
  requestedBy: Schema.optional(ProfileId),
  /** The person this flow connects for. Set at start, so a leaked URL can only ever finish their connection. */
  subject: Schema.optional(SubjectId),
  /** The connection did not exist when the flow started; re-authorizing one leaves profiles as they are. */
  newConnection: Schema.optional(Schema.Boolean)
})
export type OAuthSessionRequest = typeof OAuthSessionRequest.Type

export type OAuthSession = {
  readonly id: string
  readonly integration: string
  readonly connection: string
  readonly bindingTenant?: TenantId
  readonly subject?: SubjectId
  readonly request: OAuthSessionRequest
  readonly state: OAuthSessionState
}

export class OAuthSessionError extends Schema.TaggedError<OAuthSessionError>()("OAuthSessionError", {
  operation: Schema.String,
  cause: Schema.Defect()
}) {
  override get message(): string {
    return `OAuth ${this.operation} failed: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`
  }
}

type FlowFailure = CallerFailure | StorageError | OAuthSessionError

/** What a session that ended in `failure` shows; a storage failure goes to the log, not the caller. */
const failedState = (failure: FlowFailure, integration: string): Effect.Effect<OAuthSessionState> => {
  if (failure._tag === "StorageError" || failure._tag === "OAuthSessionError") {
    return Effect.logError("OAuth session failed", failure).pipe(
      Effect.as({ status: "failed" as const, message: "The gateway could not record the connection" })
    )
  }
  const error = toGatewayError(failure, integration)
  return Effect.succeed({ status: "failed", message: error.message, error })
}

/** A connection some profile's app asked for. */
export interface RequestedConnection {
  readonly requestedBy: ProfileId
  readonly integration: string
  readonly connection: string
}

const asksFor =
  (wanted: RequestedConnection) =>
  (session: OAuthSession): boolean =>
    session.request.requestedBy === wanted.requestedBy &&
    session.integration === wanted.integration &&
    session.connection === wanted.connection

export interface OAuthSessionStore {
  put(session: OAuthSession): Effect.Effect<void, OAuthSessionError>
  get(id: string): Effect.Effect<OAuthSession | undefined, OAuthSessionError>
  /** The latest session a profile's app started for this connection. */
  latest(wanted: RequestedConnection): Effect.Effect<OAuthSession | undefined, OAuthSessionError>
  putState(state: string, sessionId: string): Effect.Effect<void, OAuthSessionError>
  findState(state: string): Effect.Effect<string | undefined, OAuthSessionError>
  deleteState(state: string): Effect.Effect<void, OAuthSessionError>
}

const sessionTtlMs = 24 * 60 * 60 * 1000

const StoredSessionRow = Schema.Struct({
  id: Schema.String,
  integration: Schema.String,
  connection_name: Schema.String,
  status_json: Schema.fromJsonString(OAuthSessionState),
  request_json: Schema.fromJsonString(OAuthSessionRequest),
  created_at: Schema.Number
})
const decodeStoredSessions = Schema.decodeUnknownEffect(Schema.Array(StoredSessionRow))
const StateOwnerRow = Schema.Struct({ session_id: Schema.String, created_at: Schema.Number })
const decodeStateOwners = Schema.decodeUnknownEffect(Schema.Array(StateOwnerRow))
const encodeRequestJson = Schema.encodeSync(Schema.fromJsonString(OAuthSessionRequest))

const sessionOf = (row: typeof StoredSessionRow.Type): OAuthSession => ({
  id: row.id,
  integration: row.integration,
  connection: row.connection_name,
  request: row.request_json,
  ...whenPresent("bindingTenant", row.request_json.bindingTenant),
  ...whenPresent("subject", row.request_json.subject),
  state: row.status_json
})

/**
 * Sessions in the gateway's own tables, so a flow started on one instance
 * completes on another and survives a restart.
 */
export const sqlOAuthSessionStore = (sql: SqlClient.SqlClient): OAuthSessionStore => {
  const operation = <A, E>(name: string, effect: Effect.Effect<A, E>): Effect.Effect<A, OAuthSessionError> =>
    effect.pipe(
      Effect.mapError((cause) => new OAuthSessionError({ operation: name, cause })),
      Effect.withSpan(`OAuthSessionStore.${name}`)
    )

  return {
    put: (session) =>
      operation(
        "put",
        Effect.gen(function* () {
          yield* sql.unsafe(
            `INSERT INTO gateway_oauth_session (id, integration, connection_name, status_json, request_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           integration = excluded.integration,
           connection_name = excluded.connection_name,
           status_json = excluded.status_json,
           request_json = excluded.request_json`,
            [
              session.id,
              session.integration,
              session.connection,
              JSON.stringify(session.state),
              encodeRequestJson(session.request),
              yield* Clock.currentTimeMillis
            ]
          )
        })
      ),

    get: (id) =>
      operation(
        "get",
        Effect.gen(function* () {
          const rows = yield* decodeStoredSessions(
            yield* sql.unsafe(
              `SELECT id, integration, connection_name, status_json, request_json, created_at
         FROM gateway_oauth_session WHERE id = ?`,
              [id]
            )
          )
          const row = rows[0]
          if (row === undefined) return undefined
          if ((yield* Clock.currentTimeMillis) - row.created_at > sessionTtlMs) return undefined
          return sessionOf(row)
        })
      ),

    latest: (wanted) =>
      operation(
        "latest",
        Effect.gen(function* () {
          const rows = yield* decodeStoredSessions(
            yield* sql.unsafe(
              `SELECT id, integration, connection_name, status_json, request_json, created_at
         FROM gateway_oauth_session WHERE integration = ? AND connection_name = ? AND created_at > ?
         ORDER BY created_at DESC`,
              [wanted.integration, wanted.connection, (yield* Clock.currentTimeMillis) - sessionTtlMs]
            )
          )
          return rows.map(sessionOf).find(asksFor(wanted))
        })
      ),

    putState: (state, sessionId) =>
      operation(
        "putState",
        Effect.gen(function* () {
          yield* sql.unsafe(
            `INSERT INTO gateway_oauth_state (state, session_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT (state) DO UPDATE SET session_id = excluded.session_id`,
            [state, sessionId, yield* Clock.currentTimeMillis]
          )
        })
      ),

    findState: (state) =>
      operation(
        "findState",
        Effect.gen(function* () {
          const rows = yield* decodeStateOwners(
            yield* sql.unsafe("SELECT session_id, created_at FROM gateway_oauth_state WHERE state = ?", [state])
          )
          const owner = rows[0]
          if (owner === undefined) return undefined
          if ((yield* Clock.currentTimeMillis) - owner.created_at > sessionTtlMs) return undefined
          return owner.session_id
        })
      ),

    deleteState: (state) =>
      operation("deleteState", Effect.asVoid(sql.unsafe("DELETE FROM gateway_oauth_state WHERE state = ?", [state])))
  }
}

export interface OAuthSessions {
  start(
    input: OAuthSessionRequest & {
      readonly clientId?: string
      readonly clientSecret?: string
    }
  ): Effect.Effect<OAuthSession, OAuthSessionError | OAuthFlowError>
  provideClient(
    id: string,
    client: { readonly clientId: string; readonly clientSecret?: string }
  ): Effect.Effect<OAuthSession | undefined, OAuthSessionError | OAuthFlowError>
  get(id: string): Effect.Effect<OAuthSession | undefined, OAuthSessionError>
  /** The latest session a profile's app started for this connection. */
  latest(wanted: RequestedConnection): Effect.Effect<OAuthSession | undefined, OAuthSessionError>
  /**
   * Authorizes the connection `state` belongs to with every parameter its callback carried. A session that comes back
   * `connected` has no tools yet: `captureTools` reads them, for which nobody has to wait.
   */
  authorizeByState(state: string, callback: URLSearchParams): Effect.Effect<OAuthSession | undefined, OAuthSessionError>
  /** Reads the tools of a session's connection and gives them to the profiles that take new ones. */
  captureTools(session: OAuthSession): Effect.Effect<OAuthSession, OAuthSessionError>
  /** `authorizeByState` and `captureTools` together. */
  completeByState(state: string, callback: URLSearchParams): Effect.Effect<OAuthSession | undefined, OAuthSessionError>
  stop(): Effect.Effect<void>
}

export interface OAuthSessionsOptions {
  readonly publicUrl?: string
  readonly publicUrlOf?: () => string | undefined
  /** Whether authorization servers can fetch the client metadata document at the public URL; on when absent. */
  readonly clientMetadataDocument?: boolean
  /** Completes flows on a host-owned listener when no public URL is configured. */
  readonly authorizeLocally?: LocalAuthorizer
  readonly store?: OAuthSessionStore
  readonly onConnected?: (session: OAuthSession) => Effect.Effect<void, OAuthSessionError>
}

const setupUrl = (publicUrl: string, session: string): string => {
  const url = new URL("/integrations", publicUrl)
  url.searchParams.set("setup", session)
  return url.toString()
}

const inMemoryStore = (): OAuthSessionStore & { clear(): void } => {
  const sessions = new Map<string, OAuthSession>()
  const flowsByState = new Map<string, string>()
  return {
    put: (session) =>
      Effect.sync(() => {
        sessions.set(session.id, session)
      }),
    get: (id) => Effect.sync(() => sessions.get(id)),
    latest: (wanted) => Effect.sync(() => [...sessions.values()].findLast(asksFor(wanted))),
    putState: (state, sessionId) =>
      Effect.sync(() => {
        flowsByState.set(state, sessionId)
      }),
    findState: (state) => Effect.sync(() => flowsByState.get(state)),
    deleteState: (state) =>
      Effect.sync(() => {
        flowsByState.delete(state)
      }),
    clear: () => {
      sessions.clear()
      flowsByState.clear()
    }
  }
}

export const createOAuthSessions = (
  host: Context.Context<OAuthOperations>,
  options: OAuthSessionsOptions = {}
): OAuthSessions => {
  const memory = inMemoryStore()
  const store: OAuthSessionStore = options.store ?? memory
  let stopped = false

  let flowScopeCell: Scope.Closeable | undefined
  const flowScope = Effect.suspend(() =>
    flowScopeCell === undefined
      ? Effect.map(Scope.make(), (made) => {
          flowScopeCell = made
          return made
        })
      : Effect.succeed(flowScopeCell)
  )

  const finish = Effect.fn("OAuthSession.finish")(function* (
    id: string,
    state: OAuthSessionState
  ): Effect.fn.Return<void, OAuthSessionError> {
    const existing = yield* store.get(id)
    if (existing === undefined) return
    yield* store.put({ ...existing, state })
  })

  const authorize = Effect.fn("OAuthSession.authorize")(function* (
    id: string,
    input: OAuthSessionRequest,
    client: { readonly clientId?: string; readonly clientSecret?: string }
  ): Effect.fn.Return<OAuthSession, OAuthSessionError | OAuthFlowError> {
    const publicUrl = options.publicUrlOf?.() ?? options.publicUrl
    const base = {
      id,
      integration: input.integration,
      connection: input.connection,
      request: input,
      ...whenPresent("bindingTenant", input.bindingTenant),
      ...whenPresent("subject", input.subject)
    }
    const owner = input.subject === undefined ? {} : { owner: userOwner(input.subject) }

    if (publicUrl !== undefined) {
      const started = yield* Effect.result(
        startRemoteAuthorization({
          integration: input.integration,
          connection: input.connection,
          ...owner,
          authMethod: input.authMethod,
          publicUrl,
          ...whenPresent("clientMetadataDocument", options.clientMetadataDocument),
          ...whenPresent("clientId", client.clientId),
          ...whenPresent("clientSecret", client.clientSecret),
          ...whenPresent("timeoutMs", input.timeoutMs)
        }).pipe(Effect.provide(host))
      )
      if (started._tag === "Failure") {
        if (started.failure.stage !== "client-required") return yield* started.failure
        const waiting: OAuthSession = {
          ...base,
          state: {
            status: "needs-client",
            setupUrl: setupUrl(publicUrl, id),
            guidance: started.failure.detail
          }
        }
        yield* store.put(waiting)
        return waiting
      }
      const flow = started.success
      if (flow.status === "connected") {
        const connected: OAuthSession = {
          ...base,
          state: { status: "connected", connection: flow.connection }
        }
        yield* store.put(connected)
        if (options.onConnected !== undefined) {
          yield* options.onConnected(connected)
        }
        return connected
      }
      yield* store.putState(flow.state, id)
      const pending: OAuthSession = {
        ...base,
        state: { status: "pending", authorizationUrl: flow.authorizationUrl }
      }
      yield* store.put(pending)
      return pending
    }

    const authorizeLocally = options.authorizeLocally
    if (authorizeLocally === undefined) {
      return yield* new OAuthFlowError({
        stage: "configure",
        reason: "unsupported",
        detail: "OAuth needs a public URL for the provider to redirect to, and none is configured"
      })
    }
    const parent = yield* flowScope
    const announced = yield* Deferred.make<string>()

    yield* authorizeLocally({
      integration: input.integration,
      connection: input.connection,
      ...owner,
      authMethod: input.authMethod,
      ...whenPresent("clientId", client.clientId),
      ...whenPresent("clientSecret", client.clientSecret),
      ...whenPresent("timeoutMs", input.timeoutMs),
      onAuthorizationUrl: (url) => {
        Deferred.doneUnsafe(announced, Effect.succeed(url))
      }
    }).pipe(
      Effect.provide(host),
      Effect.matchEffect({
        onSuccess: (connection) =>
          Effect.gen(function* () {
            yield* finish(id, { status: "connected", connection })
            const session = yield* store.get(id)
            if (session !== undefined && options.onConnected !== undefined) {
              yield* options.onConnected(session)
            }
          }),
        onFailure: (failure) => Effect.flatMap(failedState(failure, input.integration), (state) => finish(id, state))
      }),
      Effect.catch((failure) =>
        Effect.logError(`OAuth session ${id} could not be settled: ${failure.message}`).pipe(
          Effect.annotateLogs({ session: id, operation: "OAuthSession.settle" })
        )
      ),
      Effect.ensuring(
        Effect.sync(() => {
          Deferred.doneUnsafe(announced, Effect.succeed(""))
        })
      ),
      Effect.scoped,
      Effect.forkIn(parent)
    )

    const authorizationUrl = yield* Deferred.await(announced)
    const session = (yield* store.get(id)) ?? {
      ...base,
      state: { status: "pending" as const, authorizationUrl }
    }
    yield* store.put(session)
    return session
  })

  const authorizeByState = Effect.fn("OAuthSession.authorizeByState")(function* (
    state: string,
    callback: URLSearchParams
  ): Effect.fn.Return<OAuthSession | undefined, OAuthSessionError> {
    if (stopped) return undefined
    const id = yield* store.findState(state)
    if (id === undefined) return undefined
    yield* store.deleteState(state)
    const session = yield* store.get(id)
    if (session === undefined || session.state.status !== "pending") return undefined
    const result = yield* Effect.result(authorizeOAuthFlow(callback).pipe(Effect.provide(host)))
    yield* finish(
      id,
      result._tag === "Success"
        ? { status: "connected", connection: result.success }
        : yield* failedState(result.failure, session.integration)
    )
    return yield* store.get(id)
  })

  const captureTools = Effect.fn("OAuthSession.captureTools")(function* (
    session: OAuthSession
  ): Effect.fn.Return<OAuthSession, OAuthSessionError> {
    if (session.state.status !== "connected") return session
    const connection = yield* captureConnectedTools(session.state.connection).pipe(Effect.provide(host))
    const captured: OAuthSession = { ...session, state: { status: "connected", connection } }
    if (connection !== session.state.connection) yield* store.put(captured)
    if (options.onConnected !== undefined) yield* options.onConnected(captured)
    return captured
  })

  return {
    start: Effect.fn("OAuthSession.start")(function* (input) {
      if (stopped) {
        return yield* new OAuthSessionError({
          operation: "start",
          cause: new Error("The gateway is shutting down")
        })
      }
      const id = yield* randomUuid
      return yield* authorize(
        id,
        {
          integration: input.integration,
          connection: input.connection,
          authMethod: input.authMethod,
          ...whenPresent("timeoutMs", input.timeoutMs),
          ...whenPresent("bindingTenant", input.bindingTenant),
          ...whenPresent("requestedBy", input.requestedBy),
          ...whenPresent("subject", input.subject),
          ...whenPresent("newConnection", input.newConnection)
        },
        input
      )
    }),

    provideClient: Effect.fn("OAuthSession.provideClient")(function* (id, client) {
      if (stopped) {
        return yield* new OAuthSessionError({
          operation: "provideClient",
          cause: new Error("The gateway is shutting down")
        })
      }
      const session = yield* store.get(id)
      if (session === undefined || session.state.status !== "needs-client") return undefined
      return yield* authorize(id, session.request, client)
    }),

    get: (id) => store.get(id),
    latest: (wanted) => store.latest(wanted),

    authorizeByState,
    captureTools,

    completeByState: Effect.fn("OAuthSession.completeByState")(function* (state, callback) {
      const session = yield* authorizeByState(state, callback)
      return session === undefined ? undefined : yield* captureTools(session)
    }),

    stop: () =>
      Effect.gen(function* () {
        stopped = true
        if (flowScopeCell !== undefined) {
          const closing = flowScopeCell
          flowScopeCell = undefined
          yield* Scope.close(closing, Exit.void)
        }
        if (options.store === undefined) memory.clear()
      })
  }
}
