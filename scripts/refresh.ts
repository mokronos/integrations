import { installLocal, parseInstallOptions } from "../apps/cli/install-local.ts"
import { startLocalGateway, stopLocalGateway } from "./local-gateway.ts"

try {
  await installLocal(await parseInstallOptions([]))
  await startLocalGateway(await stopLocalGateway())
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : "refresh failed"}`)
  process.exitCode = 1
}
