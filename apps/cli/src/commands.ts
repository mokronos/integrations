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
import type { GatewayTask } from "./tasks.ts"

const sharedSubcommands = (task: GatewayTask) =>
  [
    discoverCommand(task),
    searchCommand(task),
    integrationsCommand(task),
    toolsCommand(task),
    schemaCommand(task),
    connectCommand(task),
    connectionsCommand(task),
    disconnectCommand(task),
    executeCommand,
    answerCommand,
    validateCommand(task),
    approvalCommand,
    resourcesCommand,
    resourceCommand,
    skillsCommand,
    eventsCommand,
    pollCommand,
    appCommand
  ] as const

export const clientSubcommands = [
  whoamiCommand,
  agentLoginCommand,
  agentLogoutCommand,
  ...sharedSubcommands(gatewayTask)
] as const

export const operatorClientSubcommands = [
  renameCommand(operatorGatewayTask),
  ...sharedSubcommands(operatorGatewayTask)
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
