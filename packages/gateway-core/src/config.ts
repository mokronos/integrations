export type { ClientConnection } from "@integragents/contracts/gateway-config"
export {
  defaultGatewayPort,
  GatewayConfigFile,
  gatewayConfigPath,
  operatorGatewayConfigPath,
  readGatewayConfig,
  readOperatorGatewayConfig,
  resolveOperatorConnection,
  writeGatewayConfig,
  writeOperatorGatewayConfig
} from "@integragents/contracts/gateway-config"

export const defaultArgumentRetentionDays = 30
