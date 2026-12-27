import { Effect } from "effect"
import type { HttpClient } from "effect/http"
import { asGatewayError } from "@integragents/client"
import type { GatewayCallFailure, GatewayTransport } from "@integragents/client"
import type { GatewayError } from "@integragents/contracts"
import { connectToGateway } from "./agent-credentials.ts"
import { IntegrationsCliError } from "./connection.ts"

/** What a command can fail with: the gateway's own error, or the CLI's about its input and setup. */
export type CliFailure = GatewayError | IntegrationsCliError

export const asCliFailure = (failure: GatewayCallFailure | IntegrationsCliError): CliFailure =>
  failure instanceof IntegrationsCliError ? failure : asGatewayError(failure)

export const gatewayTask = <A, E extends GatewayCallFailure | IntegrationsCliError, R>(
  task: (client: GatewayTransport) => Effect.Effect<A, E, R>
): Effect.Effect<A, CliFailure, R | HttpClient.HttpClient> =>
  connectToGateway().pipe(Effect.flatMap(task), Effect.mapError(asCliFailure))

export type GatewayTask = typeof gatewayTask
