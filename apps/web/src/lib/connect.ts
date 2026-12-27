import { apiKeyPlaceholder } from "@/lib/mcp"

export const cliInstallCommand =
  "curl -fsSL https://raw.githubusercontent.com/mokronos/integrations/main/install.sh | sh"

export const skillInstallCommand =
  "npx skills add https://github.com/mokronos/integrations/tree/main/.agents/skills/integrations -g"

export const cliLoginCommand = (gatewayUrl: string): string => `i login --url ${gatewayUrl} --wait`

export const cliConfiguration = (gatewayUrl: string): string =>
  `export INTEGRATIONS_URL=${JSON.stringify(gatewayUrl)}\nexport INTEGRATIONS_API_KEY=${JSON.stringify(apiKeyPlaceholder)}\ni integrations`

export const tsClientInstallCommand = "bun add @integragents/client"

export const tsClientExample = (gatewayUrl: string): string =>
  `import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { makeGatewayClient } from "@integragents/client/client"

const program = Effect.gen(function*() {
  const gateway = yield* makeGatewayClient({ url: ${JSON.stringify(gatewayUrl)}, apiKey: ${JSON.stringify(apiKeyPlaceholder)} })
  const { tools } = yield* gateway.delegated.listTools({ query: { schemas: false } })
  console.log(tools)
})

Effect.runPromise(program.pipe(Effect.provide(FetchHttpClient.layer)))`
