import { aliasForConnection, ApiKey, connectionSubject, isDelegationTemplate, Profile } from "../domain.ts"
import type { Authorization, Authorized, ConnectionRef, ProfileTool, SubjectId, ToolName } from "../domain.ts"
import { hashApiKey } from "../keys.ts"
import { Effect, Schema } from "effect"
import { profileActsFor, type CryptoServices } from "@integragents/contracts"
import type { ProfileStore } from "../store/index.ts"
import type { GatewayStoreError } from "../store/index.ts"

export const KeyAuthentication = Schema.Union([
  Schema.Struct({ status: Schema.Literal("authenticated"), profile: Profile, key: ApiKey }),
  Schema.Struct({ status: Schema.Literals(["unknown-key", "key-revoked", "profile-revoked"]) })
])
export type KeyAuthentication = typeof KeyAuthentication.Type

export const authenticateKey = Effect.fn("Authorization.authenticateKey")(function* (
  store: ProfileStore,
  secret: string
): Effect.fn.Return<KeyAuthentication, GatewayStoreError, CryptoServices> {
  const resolved = yield* store.findApiKeyByHash(yield* hashApiKey(secret))
  if (resolved === undefined) return { status: "unknown-key" }
  if (resolved.key.revokedAt !== null) return { status: "key-revoked" }
  if (resolved.profile.revokedAt !== null) return { status: "profile-revoked" }

  yield* store.touchApiKey(resolved.key.id)
  return { status: "authenticated", profile: resolved.profile, key: resolved.key }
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

/** An enabled tool on the connection it runs on: a delegated one on that of the person the call is for. */
export const authorizedTool = (profile: Profile, profileTool: ProfileTool, subject: SubjectId | null): Authorized => {
  const held = profileTool.connection
  const connection: ConnectionRef =
    isDelegationTemplate(held) && subject !== null
      ? { owner: "user", subject, integration: held.integration, name: held.name }
      : held
  return {
    status: "authorized",
    profile,
    profileTool,
    alias: aliasForConnection(held),
    connection,
    subject: connectionSubject(connection) ?? subject,
    decision: profileTool.decision
  }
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
  if (input.subject !== undefined && !profileActsFor(profile, input.subject)) {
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
    const held = (yield* store.listHeldConnections(profile.id)).map(aliasForConnection)
    return {
      status: "not-authorized",
      alias: input.alias,
      tool: input.tool,
      message: notEnabled(input, held)
    }
  }

  if (isDelegationTemplate(profileTool.connection) && input.subject === undefined) {
    return {
      status: "not-authorized",
      alias: input.alias,
      tool: input.tool,
      message: `${input.alias}.${input.tool} acts for one person, and this credential is not bound to a subject`
    }
  }
  return authorizedTool(profile, profileTool, input.subject ?? null)
})
