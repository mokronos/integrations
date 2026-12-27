#!/usr/bin/env bun
import { Command } from "effect/cli"
import { clientSubcommands } from "./commands.ts"
import { exitCodeHelp } from "./failure.ts"
import { runCli } from "./run.ts"

export const rootCommand = Command.make("i").pipe(
  Command.withDescription(`Discover, connect, and invoke integrations. ${exitCodeHelp}`),
  Command.withSubcommands(clientSubcommands)
)

export const main = (argv: ReadonlyArray<string>): Promise<void> => runCli(rootCommand, "integrations-agent-cli", argv)

if (import.meta.main) await main(process.argv.slice(2))
