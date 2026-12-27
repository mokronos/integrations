import { Schema } from "effect"
import { OAuthApplicationId, OAuthGrantId, SubjectId } from "@integragents/contracts"

export const OAuthSecretHash = Schema.String.pipe(Schema.brand("OAuthSecretHash"))
export type OAuthSecretHash = typeof OAuthSecretHash.Type

export const OAuthTokenKind = Schema.Literals(["access", "refresh"])
export type OAuthTokenKind = typeof OAuthTokenKind.Type

export const OAuthActor = Schema.Struct({
  grantId: OAuthGrantId,
  applicationId: OAuthApplicationId,
  applicationName: Schema.String,
  subjectId: SubjectId
})
export type OAuthActor = typeof OAuthActor.Type
