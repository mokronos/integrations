import { InvalidInput, localFileKey } from "@integragents/contracts"
import type { Profile } from "@integragents/contracts"
import {
  GatewayStoreService,
  newOAuthApplicationId,
  newOAuthDeviceCode,
  newOAuthGrantId,
  newOAuthUserCode,
  OAuthSecretHash,
  sha256Hex
} from "@integragents/gateway-core"
import type { OAuthActor } from "@integragents/gateway-core"
import { DateTime, Duration, Effect, Schema } from "effect"
import { deviceClientMetadata, deviceRequestLifetime, gatewayApiResource } from "./authorization-server.ts"
import { capture } from "./observability.ts"
import { GatewayConfig } from "./services.ts"

const installCommand = "curl -fsSL https://raw.githubusercontent.com/mokronos/integrations/main/install.sh | sh"

export const CliLogin = Schema.Struct({
  install: Schema.String,
  login: Schema.String,
  expiresAt: Schema.String,
  next: Schema.String
})

/** An administrator's profile reaches the whole gateway over its API, so only a person logs `i` in with one. */
export const mayLogInCli = (profile: Profile): boolean => !profile.capabilities.includes("administer_gateway")

/**
 * A device login already approved for the profile and person an MCP app acts
 * as, whose code `i login` exchanges once. Each app has one such login, which
 * its person sees and revokes beside the app.
 */
export const startCliLogin = Effect.fn("CliLogin.start")(function* (profile: Profile, actor: OAuthActor) {
  const store = yield* GatewayStoreService
  const resource = gatewayApiResource(yield* GatewayConfig)
  if (resource === undefined) {
    return yield* new InvalidInput({ field: "gateway", problem: "it has no public URL to log in to" })
  }
  const name = `i (${actor.applicationName})`
  const metadata = { ...deviceClientMetadata, client_name: name }
  const application = yield* capture(
    store.upsertOAuthApplication({
      id: yield* newOAuthApplicationId,
      kind: "dcr",
      clientIdentifier: `igo_client_cli_${actor.grantId}`,
      name,
      redirectUris: [],
      metadata
    })
  )
  const grant = yield* capture(
    store.findOrCreateOAuthGrant({
      id: yield* newOAuthGrantId,
      applicationId: application.id,
      subjectId: actor.subjectId,
      tenantId: profile.tenantId,
      profileId: profile.id,
      resource,
      scope: "mcp"
    })
  )
  const deviceCode = yield* newOAuthDeviceCode
  const userCode = yield* newOAuthUserCode
  const expiresAt = DateTime.addDuration(yield* DateTime.now, deviceRequestLifetime)
  yield* capture(
    store.createOAuthDeviceRequest({
      deviceCodeHash: OAuthSecretHash.make(yield* sha256Hex(deviceCode)),
      userCode,
      applicationId: application.id,
      resource,
      scope: "mcp",
      expiresAt: DateTime.toDateUtc(expiresAt)
    })
  )
  yield* capture(store.decideOAuthDeviceRequest(userCode, grant.id))
  return {
    install: installCommand,
    login: `i login --url ${resource} --code ${application.clientIdentifier}.${deviceCode}`,
    expiresAt: DateTime.formatIso(expiresAt),
    next:
      `Run \`install\` if \`i\` is missing; it goes to ~/.local/bin. Then run \`login\`: it works once, within ${Duration.toMinutes(deviceRequestLifetime)} minutes. ` +
      "Then `i execute <alias> <tool> '<json>'` calls a tool, where the alias is what stands before the tool in its name " +
      `here, and {"${localFileKey}":"<path>"} in the argument that takes a file's content sends a local one. ` +
      "`i --help` lists the other commands."
  } satisfies typeof CliLogin.Type
})
