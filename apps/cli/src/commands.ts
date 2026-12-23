import {
  approvalCommand,
  approvalsCommand,
  approveCommand,
  auditCommand,
  denyCommand,
  driftCommand,
  maintenanceCommand
} from "./commands/approvals-audit.ts"
import {
  discoverCommand,
  integrationsCommand,
  renameCommand,
  schemaCommand,
  searchCommand,
  toolsCommand
} from "./commands/catalog.ts"
import { connectCommand, connectionsCommand, disconnectCommand } from "./commands/connections.ts"
import {
  keyCommand,
  keysCommand,
  profileCommand,
  profilesCommand,
  profileToolCommand,
  profileToolsCommand,
  revokeCommand
} from "./commands/delegation.ts"
import { answerCommand, executeCommand, validateCommand } from "./commands/invocation.ts"
import { agentLoginCommand, agentLogoutCommand, whoamiCommand } from "./commands/login.ts"
import {
  appCommand,
  eventsCommand,
  pollCommand,
  resourceCommand,
  resourcesCommand,
  skillsCommand
} from "./commands/resources.ts"
import { gatewayTask, operatorGatewayTask } from "./tasks.ts"

export const clientSubcommands = [
  whoamiCommand,
  agentLoginCommand,
  agentLogoutCommand,
  discoverCommand(gatewayTask),
  searchCommand(gatewayTask),
  integrationsCommand(gatewayTask),
  toolsCommand(gatewayTask),
  schemaCommand(gatewayTask),
  connectCommand(gatewayTask),
  connectionsCommand(gatewayTask),
  disconnectCommand(gatewayTask),
  executeCommand,
  answerCommand,
  validateCommand(gatewayTask),
  approvalCommand,
  resourcesCommand,
  resourceCommand,
  skillsCommand,
  eventsCommand,
  pollCommand,
  appCommand
] as const

export const operatorClientSubcommands = [
  discoverCommand(operatorGatewayTask),
  searchCommand(operatorGatewayTask),
  integrationsCommand(operatorGatewayTask),
  renameCommand(operatorGatewayTask),
  toolsCommand(operatorGatewayTask),
  schemaCommand(operatorGatewayTask),
  connectCommand(operatorGatewayTask),
  connectionsCommand(operatorGatewayTask),
  disconnectCommand(operatorGatewayTask),
  executeCommand,
  answerCommand,
  validateCommand(operatorGatewayTask),
  approvalCommand,
  resourcesCommand,
  resourceCommand,
  skillsCommand,
  eventsCommand,
  pollCommand,
  appCommand
] as const

export const controlPlaneSubcommands = [
  profilesCommand,
  profileCommand,
  profileToolsCommand,
  profileToolCommand,
  keyCommand,
  keysCommand,
  revokeCommand,
  approvalsCommand,
  approveCommand,
  denyCommand,
  auditCommand,
  driftCommand,
  maintenanceCommand
] as const
