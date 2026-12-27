import { Context, Effect, Layer } from "effect"
import type { Scope } from "effect"
import type { GoogleIdentityOAuth } from "@integragents/gateway-core"
import type { GatewayStoreError } from "@integragents/gateway-core"
import type { WebAssets } from "../web-assets.ts"

export interface SignInPolicy {
  readonly signupOpen: () => Effect.Effect<boolean, GatewayStoreError>
  readonly secureCookies: boolean
  readonly sessionTtlHours?: number
  readonly google?: GoogleIdentityOAuth
}

export class SessionPolicy extends Context.Service<SessionPolicy, SignInPolicy>()(
  "@integragents/gateway-api/SessionPolicy"
) {
  static readonly closed: Layer.Layer<SessionPolicy> = Layer.succeed(SessionPolicy, {
    signupOpen: () => Effect.succeed(false),
    secureCookies: false
  })
}

export interface GatewaySettings {
  readonly retentionDays: number
  readonly dashboardUrl?: () => string | undefined
  readonly oauthCallbackUrl?: () => string | undefined
  readonly mcpUrl?: () => string | undefined
  readonly registryUrl?: string
  /** Profiles the gateway signs its own machine in with, by name in the default tenant; they cannot be revoked. */
  readonly signInProfiles?: ReadonlyArray<string>
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewaySettings>()(
  "@integragents/gateway-api/GatewayConfig"
) {}

/** Where work a request starts but does not wait for runs, until the gateway is disposed. */
export class BackgroundScope extends Context.Service<BackgroundScope, Scope.Scope>()(
  "@integragents/gateway-api/BackgroundScope"
) {}

export class ControlPlaneAssets extends Context.Service<
  ControlPlaneAssets,
  { readonly assets: WebAssets | undefined }
>()("@integragents/gateway-api/ControlPlaneAssets") {
  static readonly layerOf = (assets: WebAssets | undefined): Layer.Layer<ControlPlaneAssets> =>
    Layer.succeed(ControlPlaneAssets, { assets })
}
