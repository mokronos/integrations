import { Effect, Layer } from "effect"
import * as BunServices from "@effect/platform-bun/BunServices"
import type { ChildProcessSpawner } from "effect/process"
import { FetchHttpClient, type HttpClient } from "effect/http"
import { defaultGatewayPort, integrationsHome, readGatewayConfig } from "@integragents/client"
import { operatorProgram } from "../apps/cli/install-local.ts"
import { serviceLabel } from "../apps/cli/src/service-descriptors.ts"
import {
  installService,
  serviceIsRegistered,
  startDetachedGateway,
  stopGateway,
  stopService
} from "../apps/cli/src/service.ts"

interface LocalGateway {
  readonly registered: boolean
  readonly port: number
}

const run = <A, E>(
  effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient>
): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(FetchHttpClient.layer, BunServices.layer))))

export const stopLocalGateway = async (): Promise<LocalGateway> => {
  const port = (await readGatewayConfig(integrationsHome()))?.port ?? defaultGatewayPort
  const registered = await serviceIsRegistered()
  if (registered) {
    await run(stopService())
    console.log(`stopped ${serviceLabel}`)
  }
  const stopped = await run(stopGateway())
  console.log(
    stopped === undefined
      ? "no other gateway was listening"
      : `stopped pid ${stopped.pid}${stopped.forced ? " (SIGTERM ignored, killed)" : ""}`
  )
  return { registered, port }
}

export const startLocalGateway = async ({ registered, port }: LocalGateway): Promise<void> => {
  const program = operatorProgram()
  if (registered) {
    const descriptor = await run(installService({ program, port }))
    console.log(`restarted ${serviceLabel} on port ${descriptor.port}`)
    return
  }
  const started = await run(startDetachedGateway({ program, port, host: "127.0.0.1" }))
  console.log(`gateway listening at ${started.url} (pid ${started.pid})`)
  console.log(`logs: ${started.logPath}`)
}
