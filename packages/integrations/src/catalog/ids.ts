import { Schema } from "effect"

export const AuthTemplateSlug = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("AuthTemplateSlug"))
export type AuthTemplateSlug = typeof AuthTemplateSlug.Type

export const OAuthClientSlug = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("OAuthClientSlug"))
export type OAuthClientSlug = typeof OAuthClientSlug.Type

/** The OAuth app a person registered for one auth method of an integration, which every connection through it shares. */
export const gatewayOAuthClientSlug = (integration: string, template: string): OAuthClientSlug =>
  OAuthClientSlug.make(`${integration}-${template}-gateway`)

export const OAuthState = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("OAuthState"))
export type OAuthState = typeof OAuthState.Type
