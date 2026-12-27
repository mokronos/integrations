import { BunHttpClient, type BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { CliError, Command } from "effect/cli"
import type { HttpClient } from "effect/http"
import packageMetadata from "../package.json" with { type: "json" }
import { exitCodes, reportFailure } from "./failure.ts"
import { cliLayer, commandSpan } from "./telemetry.ts"

/** Runs one command line to its end and leaves the exit code it came to. */
export const runCli = async <const Name extends string, Input, ContextInput, E>(
  command: Command.Command<Name, Input, ContextInput, E, BunServices.BunServices | HttpClient.HttpClient>,
  serviceName: string,
  argv: ReadonlyArray<string>
): Promise<void> => {
  try {
    await Effect.runPromise(
      Command.runWith(command, { version: packageMetadata.version })(argv).pipe(
        Effect.catchIf(
          (error) => error instanceof CliError.ShowHelp,
          (help) =>
            Effect.sync(() => {
              if (help.errors.length > 0) process.exitCode = exitCodes.input
            })
        ),
        commandSpan(command, argv),
        Effect.provide(Layer.merge(cliLayer(serviceName), BunHttpClient.layer))
      )
    )
  } catch (cause) {
    process.exitCode = reportFailure(cause)
  }
}
