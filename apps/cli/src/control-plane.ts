import { Effect } from "effect"
import { HttpApiClient } from "effect/http-api"
import type { GatewayCallFailure, GatewayTransport } from "@integragents/client"
import { GatewayApi } from "@integragents/gateway-api/definition"
import type { IntegrationsCliError } from "./connection.ts"
import { gatewayTask } from "./tasks.ts"

const makeControlPlane = (transport: GatewayTransport) => HttpApiClient.makeWith(GatewayApi, transport)

/** Every endpoint of the gateway, which refuses the ones the caller's profile may not use. */
export type ControlPlane = Effect.Success<ReturnType<typeof makeControlPlane>>

export const controlPlaneTask = <A, E extends GatewayCallFailure | IntegrationsCliError, R>(
  task: (api: ControlPlane) => Effect.Effect<A, E, R>
) => gatewayTask((transport) => Effect.flatMap(makeControlPlane(transport), task))
