import { approvalCommand } from "./commands/approval.ts"
import { discoverCommand, integrationsCommand, schemaCommand, searchCommand, toolsCommand } from "./commands/catalog.ts"
import { connectCommand, connectionsCommand, disconnectCommand } from "./commands/connections.ts"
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
import { gatewayTask } from "./tasks.ts"
import type { GatewayTask } from "./tasks.ts"

export const sharedSubcommands = (task: GatewayTask) =>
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
