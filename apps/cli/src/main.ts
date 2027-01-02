#!/usr/bin/env bun
import { Command } from "effect/cli"
import { approvalCommand } from "./commands/approval.ts"
import { discoverCommand, integrationsCommand, schemaCommand, searchCommand, toolsCommand } from "./commands/catalog.ts"
import { connectCommand, connectionsCommand, disconnectCommand } from "./commands/connections.ts"
import { gatewayCommand } from "./commands/gateway.ts"
import { answerCommand, executeCommand } from "./commands/invocation.ts"
import { loginCommand, logoutCommand, whoamiCommand } from "./commands/login.ts"
import {
  appCommand,
  eventsCommand,
  pollCommand,
  resourceCommand,
  resourcesCommand,
  skillsCommand
} from "./commands/resources.ts"
import { exitCodeHelp } from "./failure.ts"
import { runCli } from "./run.ts"

const rootCommand = Command.make("i").pipe(
  Command.withDescription(`Discover, connect, and invoke integrations. ${exitCodeHelp}`),
  Command.withSubcommands([
    whoamiCommand,
    loginCommand,
    logoutCommand,
    discoverCommand,
    searchCommand,
    integrationsCommand,
    toolsCommand,
    schemaCommand,
    connectCommand,
    connectionsCommand,
    disconnectCommand,
    executeCommand,
    answerCommand,
    approvalCommand,
    resourcesCommand,
    resourceCommand,
    skillsCommand,
    eventsCommand,
    pollCommand,
    appCommand,
    gatewayCommand
  ])
)

export const main = (argv: ReadonlyArray<string>): Promise<void> => runCli(rootCommand, argv)

if (import.meta.main) await main(process.argv.slice(2))
