import { Effect, Layer } from "effect"
import { Command } from "effect/cli"
import { BunServices } from "@effect/platform-bun"
import { integrationsHome } from "@integragents/client"
import { traceFilePath } from "@integragents/contracts/gateway-config"
import { telemetryLayer } from "@integragents/observability"
import packageMetadata from "../package.json" with { type: "json" }

/** Platform services plus telemetry: stdout stays the command's, spans land in the CLI trace file. */
export const cliLayer = (serviceName: string) =>
  telemetryLayer({
    serviceName,
    serviceVersion: packageMetadata.version,
    console: "stderr",
    traceFile: traceFilePath(integrationsHome(), "cli")
  }).pipe(Layer.provideMerge(BunServices.layer))

const subcommandNames = (command: Command.Command.Any, argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const [name, ...rest] = argv
  const subcommand = command.subcommands
    .flatMap(({ commands }) => commands)
    .find((candidate) => candidate.name === name || candidate.alias === name)
  return subcommand === undefined ? [] : [subcommand.name, ...subcommandNames(subcommand, rest)]
}

/** Names the invocation by its subcommands only; arguments and flag values can carry secrets. */
export const commandSpan = (command: Command.Command.Any, argv: ReadonlyArray<string>) =>
  Effect.withSpan("Cli.command", { attributes: { "cli.command": subcommandNames(command, argv).join(" ") } })
