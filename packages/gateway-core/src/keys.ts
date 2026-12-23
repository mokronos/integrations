import { Effect } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { utf8Bytes, type CryptoServices } from "@integragents/contracts"
import {
  ApiKeyHash,
  AppSessionId,
  ApiKeyId,
  ApprovalId,
  ApprovalDeliveryId,
  ApprovalDestinationId,
  AuditId,
  ProfileId,
  ApprovalRuleId,
  LoginHandoffHash,
  OAuthApplicationId,
  OAuthGrantId,
  SubjectId,
  TenantId
} from "./domain.ts"

const keyPrefix = "igk_"

/** Bytes of entropy behind every secret we mint. */
const secretBytes = 32

const randomBytes = (size: number): Effect.Effect<Uint8Array, never, CryptoServices> =>
  SecureRandom.SecureRandom.use((random) => random.randomBytes(size))

const uuid: Effect.Effect<string, never, CryptoServices> = SecureRandom.SecureRandom.use((random) => random.uuidV4())

export const sha256Hex = (text: string): Effect.Effect<string, never, CryptoServices> =>
  Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, utf8Bytes(text)))

export const sha256Base64Url = (text: string): Effect.Effect<string, never, CryptoServices> =>
  Digest.Digest.use((digest) => digest.digest(Digest.sha256, utf8Bytes(text))).pipe(Effect.map(Base64Url.encode))

const prefixedSecret = (prefix: string): Effect.Effect<string, never, CryptoServices> =>
  Effect.map(randomBytes(secretBytes), (bytes) => `${prefix}${Base64Url.encode(bytes)}`)

export interface IssuedApiKey {
  readonly id: ApiKeyId
  readonly secret: string
  readonly hash: ApiKeyHash
}

export const generateApiKey: Effect.Effect<IssuedApiKey, never, CryptoServices> = Effect.gen(function* () {
  const secret = yield* prefixedSecret(keyPrefix)
  return {
    id: ApiKeyId.make(yield* uuid),
    secret,
    hash: yield* hashApiKey(secret)
  }
})

export const hashApiKey = (secret: string): Effect.Effect<ApiKeyHash, never, CryptoServices> =>
  Effect.map(sha256Hex(secret), ApiKeyHash.make)

export interface IssuedLoginHandoff {
  readonly secret: string
  readonly hash: LoginHandoffHash
}

export const generateLoginHandoff: Effect.Effect<IssuedLoginHandoff, never, CryptoServices> = Effect.gen(function* () {
  const secret = yield* prefixedSecret("igl_")
  return { secret, hash: yield* hashLoginHandoff(secret) }
})

export const hashLoginHandoff = (secret: string): Effect.Effect<LoginHandoffHash, never, CryptoServices> =>
  Effect.map(sha256Hex(secret), LoginHandoffHash.make)

export const generateApprovalSigningSecret: Effect.Effect<string, never, CryptoServices> = prefixedSecret("igs_")

/** Session tokens carry the same prefix and entropy as approval secrets. */
export const sessionSecret: Effect.Effect<string, never, CryptoServices> = prefixedSecret("igs_")

export const newProfileId: Effect.Effect<ProfileId, never, CryptoServices> = Effect.map(uuid, ProfileId.make)
export const newApprovalRuleId: Effect.Effect<ApprovalRuleId, never, CryptoServices> = Effect.map(
  uuid,
  ApprovalRuleId.make
)
export const newApprovalId: Effect.Effect<ApprovalId, never, CryptoServices> = Effect.map(uuid, ApprovalId.make)
export const newApprovalDestinationId: Effect.Effect<ApprovalDestinationId, never, CryptoServices> = Effect.map(
  uuid,
  ApprovalDestinationId.make
)
export const newApprovalDeliveryId: Effect.Effect<ApprovalDeliveryId, never, CryptoServices> = Effect.map(
  uuid,
  ApprovalDeliveryId.make
)
export const newAuditId: Effect.Effect<AuditId, never, CryptoServices> = Effect.map(uuid, AuditId.make)
/** Unguessable, since the link a person opens names it. */
export const newAppSessionId: Effect.Effect<AppSessionId, never, CryptoServices> = Effect.map(
  prefixedSecret("igapp_"),
  AppSessionId.make
)
export const newTenantId: Effect.Effect<TenantId, never, CryptoServices> = Effect.map(uuid, TenantId.make)
export const newSubjectId: Effect.Effect<SubjectId, never, CryptoServices> = Effect.map(uuid, SubjectId.make)
export const newOAuthApplicationId: Effect.Effect<OAuthApplicationId, never, CryptoServices> = Effect.map(
  uuid,
  OAuthApplicationId.make
)
export const newOAuthGrantId: Effect.Effect<OAuthGrantId, never, CryptoServices> = Effect.map(uuid, OAuthGrantId.make)
export const newOAuthRequestId: Effect.Effect<string, never, CryptoServices> = prefixedSecret("igor_")
export const newOAuthAuthorizationCode: Effect.Effect<string, never, CryptoServices> = prefixedSecret("igoc_")
export const newOAuthAccessToken: Effect.Effect<string, never, CryptoServices> = prefixedSecret("igoa_")
export const newOAuthRefreshToken: Effect.Effect<string, never, CryptoServices> = prefixedSecret("igorf_")
export const newOAuthDeviceCode: Effect.Effect<string, never, CryptoServices> = prefixedSecret("igod_")

/** Consonants only, so a code reads aloud cleanly and never spells a word. */
const userCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ"

/** Eight letters a person types from one screen into another, as `ABCD-EFGH`. */
export const newOAuthUserCode: Effect.Effect<string, never, CryptoServices> = Effect.map(randomBytes(8), (bytes) => {
  const letters = Array.from(bytes, (byte) => userCodeAlphabet[byte % userCodeAlphabet.length]).join("")
  return `${letters.slice(0, 4)}-${letters.slice(4)}`
})
export const newOAuthTokenFamilyId: Effect.Effect<string, never, CryptoServices> = Effect.map(uuid, (value) => value)
