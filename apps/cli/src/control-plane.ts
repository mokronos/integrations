import { Effect } from "effect"
import type { HttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import type { GatewayCallFailure, GatewayTransport } from "@integragents/client"
import { GatewayApi } from "@integragents/gateway-api/definition"
import type { IntegrationsCliError } from "./connection.ts"
import { connectToOperatorGateway } from "./session.ts"
import { asCliFailure } from "./tasks.ts"
import type { CliFailure } from "./tasks.ts"

export const operatorGatewayTask = <A, E extends GatewayCallFailure | IntegrationsCliError, R>(
  task: (client: GatewayTransport) => Effect.Effect<A, E, R>
): Effect.Effect<A, CliFailure, R | HttpClient.HttpClient> =>
  connectToOperatorGateway().pipe(Effect.flatMap(task), Effect.mapError(asCliFailure))

const makeControlPlane = (transport: GatewayTransport) => HttpApiClient.makeWith(GatewayApi, transport)

/** Every endpoint of the gateway, called as its operator. */
export type ControlPlane = Effect.Success<ReturnType<typeof makeControlPlane>>

export const controlPlaneTask = <A, E extends GatewayCallFailure | IntegrationsCliError, R>(
  task: (api: ControlPlane) => Effect.Effect<A, E, R>
) => operatorGatewayTask((transport) => Effect.flatMap(makeControlPlane(transport), task))
