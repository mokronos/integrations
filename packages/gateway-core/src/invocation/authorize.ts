import {
  aliasForConnection,
  ApiKey,
  AuthorizationKeyRevoked,
  AuthorizationProfileRevoked,
  AuthorizationUnknownKey,
  connectionSubject,
  isDelegationTemplate,
  Profile,
  profileHasCapability
} from "../domain.ts"
import type { Authorization, Authorized, ConnectionRef, ProfileCapability, SubjectId, ToolName } from "../domain.ts"
import { hashApiKey } from "../keys.ts"
import { Effect, Schema } from "effect"
import { whenPresent, type CryptoServices } from "@integragents/contracts"
import type { ProfileStore } from "../store/index.ts"
import type { GatewayStoreError } from "../store/index.ts"

export const AuthenticatedProfile = Schema.Struct({
  status: Schema.Literal("authenticated"),
  profile: Profile,
  key: ApiKey
})
export type AuthenticatedProfile = typeof AuthenticatedProfile.Type

export const KeyAuthentication = Schema.Union([
  AuthenticatedProfile,
  AuthorizationUnknownKey,
  AuthorizationKeyRevoked,
  AuthorizationProfileRevoked
])
export type KeyAuthentication = typeof KeyAuthentication.Type

export const authenticateKey = Effect.fn("Authorization.authenticateKey")(function* (
  store: ProfileStore,
  secret: string
): Effect.fn.Return<KeyAuthentication, GatewayStoreError, CryptoServices> {
  const resolved = yield* store.findApiKeyByHash(yield* hashApiKey(secret))
  if (resolved === undefined) {
    return { status: "unknown-key", message: "This API key is not known to the server" }
  }
  if (resolved.key.revokedAt !== null) {
    return { status: "key-revoked", message: "This API key was revoked" }
  }

  const profile = resolved.profile
  if (profile.revokedAt !== null) {
    return { status: "profile-revoked", message: "The profile this credential belongs to was revoked" }
  }

  yield* store.touchApiKey(resolved.key.id)
  return { status: "authenticated", profile, key: resolved.key } satisfies AuthenticatedProfile
})

export const authorizeInvocation = Effect.fn("Authorization.authorizeInvocation")(function* (
  store: ProfileStore,
  input: {
    readonly secret: string
    readonly alias: string
    readonly tool: ToolName
  }
): Effect.fn.Return<Authorization, GatewayStoreError, CryptoServices> {
  const authentication = yield* authenticateKey(store, input.secret)
  if (authentication.status !== "authenticated") return authentication
  return yield* authorizeProfileInvocation(store, authentication.profile, {
    ...input,
    ...whenPresent("subject", authentication.key.subjectId ?? undefined)
  })
})

/** Names only what the profile holds: a connection of another profile reads the same as one that does not exist. */
const notEnabled = (
  { alias, tool }: { readonly alias: string; readonly tool: ToolName },
  held: ReadonlyArray<string>
): string => {
  if (held.length === 0) return `${alias}.${tool} is not enabled for this profile, which has no tools yet`
  return held.some((known) => known === alias)
    ? `${alias}.${tool} is not enabled for this profile`
    : `This profile has no connection ${alias}. The aliases it can call are: ${held.join(", ")}`
}

/**
 * The decision for a profile the caller has already identified, as an
 * embedding host does when the agent loop and the gateway share a process.
 *
 * A delegated tool is enabled on a template, a user-owned connection with no
 * subject. It resolves to the connection of the subject the call names, so the
 * same tool serves every user and no user reaches another's credential.
 */
export const authorizeProfileInvocation = Effect.fn("Authorization.authorizeProfileInvocation")(function* (
  store: ProfileStore,
  profile: Profile,
  input: {
    readonly alias: string
    readonly tool: ToolName
    readonly subject?: SubjectId
  }
): Effect.fn.Return<Authorization, GatewayStoreError> {
  if (profile.revokedAt !== null) {
    return { status: "profile-revoked", message: "The profile this credential belongs to was revoked" }
  }
  if (input.subject !== undefined && profile.subjects !== "any" && !profile.subjects.includes(input.subject)) {
    return {
      status: "not-authorized",
      alias: input.alias,
      tool: input.tool,
      message: `This profile may not act for ${input.subject}`
    }
  }
  const profileTool = (yield* store.listProfileTools(profile.id, input.tool)).find(
    (candidate) => aliasForConnection(candidate.connection) === input.alias
  )
  if (profileTool === undefined) {
    const held = new Set(
      (yield* store.listProfileTools(profile.id)).map((entry) => aliasForConnection(entry.connection))
    )
    return {
      status: "not-authorized",
      alias: input.alias,
      tool: input.tool,
      message: notEnabled(input, [...held])
    }
  }

  let connection: ConnectionRef = profileTool.connection
  if (isDelegationTemplate(connection)) {
    if (input.subject === undefined) {
      return {
        status: "not-authorized",
        alias: input.alias,
        tool: input.tool,
        message: `${input.alias}.${input.tool} acts for one person, and this credential is not bound to a subject`
      }
    }
    connection = { owner: "user", subject: input.subject, integration: connection.integration, name: connection.name }
  }

  return {
    status: "authorized",
    profile,
    profileTool,
    alias: aliasForConnection(profileTool.connection),
    connection,
    subject: connectionSubject(connection) ?? input.subject ?? null,
    decision: profileTool.decision
  } satisfies Authorized
})

export const CapabilityAuthorized = Schema.Struct({
  status: Schema.Literal("authorized"),
  profile: Profile,
  key: ApiKey
})
export type CapabilityAuthorized = typeof CapabilityAuthorized.Type

export const CapabilityNotPermitted = Schema.Struct({
  status: Schema.Literal("not-permitted"),
  message: Schema.Literal("This credential does not hold the required permission")
})
export type CapabilityNotPermitted = typeof CapabilityNotPermitted.Type

export const CapabilityAuthorization = Schema.Union([
  CapabilityAuthorized,
  AuthorizationUnknownKey,
  AuthorizationKeyRevoked,
  AuthorizationProfileRevoked,
  CapabilityNotPermitted
])
export type CapabilityAuthorization = typeof CapabilityAuthorization.Type

export const authorizeProfileCapability = Effect.fn("Authorization.authorizeProfileCapability")(function* (
  store: ProfileStore,
  secret: string,
  capability: ProfileCapability
): Effect.fn.Return<CapabilityAuthorization, GatewayStoreError, CryptoServices> {
  const authentication = yield* authenticateKey(store, secret)
  if (authentication.status !== "authenticated") return authentication
  if (!profileHasCapability(authentication.profile, capability)) {
    return {
      status: "not-permitted",
      message: "This credential does not hold the required permission"
    }
  }
  return {
    status: "authorized",
    profile: authentication.profile,
    key: authentication.key
  } satisfies CapabilityAuthorized
})
