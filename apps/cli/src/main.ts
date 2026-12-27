#!/usr/bin/env bun
import path from "node:path"
import { BunHttpClient } from "@effect/platform-bun"
import { Data, Effect, Layer, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { HttpClient } from "effect/http"
import { defaultGatewayPort } from "@integragents/client"
import { whenPresent } from "@integragents/contracts"
import { cliLayer, commandSpan } from "./telemetry.ts"
import { controlPlaneSubcommands, operatorClientSubcommands } from "./commands.ts"
import { authenticationSubcommands } from "./auth-commands.ts"
import { openBrowser } from "./connection.ts"
import { writeStdoutLine } from "./output.ts"
import { installService, serviceLabel, serviceProgram, startDetachedGateway, uninstall } from "./service.ts"
import type { Uninstalled } from "./service.ts"
import packageMetadata from "../package.json" with { type: "json" }
import { exitCodeHelp, exitCodes, reportFailure } from "./failure.ts"

class ServeError extends Data.TaggedError("ServeError")<{ readonly message: string }> {}

// oxlint-disable-next-line anti-slop/no-unknown-parameters
const serveError = (error: unknown): ServeError =>
  new ServeError({ message: error instanceof Error ? error.message : String(error) })

const loopbackWarning = (host: string): void => {
  if (host !== "127.0.0.1") {
    console.error(
      "Warning: binding outside loopback exposes a credential that unlocks every connection. Terminate TLS in front of it."
    )
  }
}

const bundledWebDirectory = path.join(import.meta.dirname, "..", "web")

const runForeground = async (port: number, host: string): Promise<void> => {
  const { serveGateway } = await import("@integragents/gateway-api")
  const { nativeConnect } = await import("@integragents/integrations/native-egress")
  const running = await serveGateway({
    port,
    hostname: host,
    connect: nativeConnect,
    webDirectory: process.env["INTEGRATIONS_WEB_DIR"] ?? bundledWebDirectory,
    ...whenPresent("build", process.env["INTEGRATIONS_BUILD"])
  })
  await Effect.runPromise(writeStdoutLine(`integrations gateway listening at ${running.url}`))
  loopbackWarning(host)
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      void running.stop().then(resolve)
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
  })
}

const serveCommand = Command.make(
  "serve",
  {
    port: Flag.Int("port").pipe(
      Flag.withDefault(defaultGatewayPort),
      Flag.withDescription(`Port to listen on (default: ${defaultGatewayPort})`)
    ),
    host: Flag.String("host").pipe(
      Flag.withDefault("127.0.0.1"),
      Flag.withDescription("Bind address. Anything other than loopback exposes credentials")
    ),
    detach: Flag.Boolean("detach").pipe(
      Flag.withDefault(false),
      Flag.withAlias("d"),
      Flag.withDescription("Start in the background and return, waiting until the gateway is ready")
    )
  },
  ({ port, host, detach }) =>
    Effect.gen(function* () {
      if (!detach) {
        return yield* Effect.tryPromise({
          try: () => runForeground(port, host),
          catch: serveError
        })
      }
      const started = yield* startDetachedGateway({ program: serviceProgram(), port, host })
      loopbackWarning(host)
      yield* writeStdoutLine(
        `integrations gateway listening at ${started.url} (pid ${started.pid})\nlogs: ${started.logPath}\nstop: kill ${started.pid}\nAt login too: ii install`
      )
    })
).pipe(Command.withDescription("Run the integration gateway, in this terminal or detached"))

const answersHealth = (url: string): Effect.Effect<boolean, never, HttpClient.HttpClient> =>
  HttpClient.get(`${url}/v1/health`).pipe(
    Effect.match({
      onFailure: () => false,
      onSuccess: (response) => response.status >= 200 && response.status < 300
    })
  )

const healthCommand = Command.make(
  "health",
  {
    url: Flag.String("url").pipe(Flag.optional, Flag.withDescription("Gateway to probe (default: the local gateway)"))
  },
  ({ url }) =>
    Effect.gen(function* () {
      const { readGatewayConfig, integrationsHome } = yield* Effect.promise(() => import("@integragents/client"))
      const target = Option.isSome(url)
        ? url.value
        : ((yield* Effect.promise(() => readGatewayConfig(integrationsHome())))?.url ??
          `http://127.0.0.1:${defaultGatewayPort}`)
      if (!(yield* answersHealth(target))) {
        return yield* new ServeError({ message: `The gateway at ${target} is not healthy.` })
      }
      yield* writeStdoutLine(`ok ${target}`)
    })
).pipe(Command.withDescription("Exit 0 when the gateway answers its health check"))

const dashboardCommand = Command.make(
  "dashboard",
  {
    print: Flag.Boolean("print").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the URL instead of opening a browser")
    )
  },
  ({ print }) =>
    Effect.gen(function* () {
      const { readGatewayConfig, integrationsHome } = yield* Effect.promise(() => import("@integragents/client"))
      const config = yield* Effect.promise(() => readGatewayConfig(integrationsHome()))
      if (config === undefined) {
        return yield* new ServeError({
          message: "No gateway found. Start one with `ii serve`, then try again."
        })
      }
      if (!(yield* answersHealth(config.url))) {
        return yield* new ServeError({
          message: `Nothing is answering at ${config.url}. Start the gateway with \`ii serve\`.`
        })
      }
      if (!print) yield* openBrowser(config.url)
      yield* writeStdoutLine(print ? config.url : `Opening the control plane at ${config.url}`)
    })
).pipe(Command.withDescription("Open the gateway's control plane in a browser"))

const installCommand = Command.make(
  "install",
  {
    port: Flag.Int("port").pipe(
      Flag.withDefault(defaultGatewayPort),
      Flag.withDescription(`Port the service listens on (default: ${defaultGatewayPort})`)
    ),
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withDefault(false),
      Flag.withAlias("v"),
      Flag.withDescription("Show service-manager output")
    )
  },
  ({ port, verbose }) =>
    installService({ program: serviceProgram(), port, verbose }).pipe(
      Effect.flatMap((descriptor) =>
        writeStdoutLine(
          `integrations gateway service installed and started as ${serviceLabel} at http://127.0.0.1:${descriptor.port}\nRemove integrations with: ii uninstall`
        )
      )
    )
).pipe(Command.withDescription("Register and start the gateway as a per-user service"))

const uninstalledReport = (outcome: Uninstalled): string =>
  [
    ...(outcome.deregistered ? [`${serviceLabel} stopped and deregistered.`] : []),
    ...(outcome.gateway === undefined
      ? []
      : [`Stopped the gateway at ${outcome.gateway.url} (pid ${outcome.gateway.pid}).`]),
    ...outcome.removed.map((file) => `Removed ${file}`),
    ...(outcome.removed.length === 0 ? ["This is a source install, so no executable was removed."] : []),
    outcome.purged
      ? `Deleted ${outcome.home}.`
      : `Connections and credentials were left in ${outcome.home}; delete it to remove them too.`
  ].join("\n")

const uninstallCommand = Command.make(
  "uninstall",
  {
    purge: Flag.Boolean("purge").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Also delete every connection, credential, and log in the integrations home")
    ),
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withDefault(false),
      Flag.withAlias("v"),
      Flag.withDescription("Show service-manager output")
    )
  },
  ({ purge, verbose }) =>
    uninstall({ purge, verbose }).pipe(Effect.flatMap((outcome) => writeStdoutLine(uninstalledReport(outcome))))
).pipe(Command.withDescription("Stop the gateway, deregister its service, and remove the installed executable"))

export const rootCommand = Command.make("ii").pipe(
  Command.withDescription(
    `Discover, authorize, delegate, and invoke integrations through the gateway. ${exitCodeHelp}`
  ),
  Command.withSubcommands([
    ...operatorClientSubcommands,
    ...controlPlaneSubcommands,
    ...authenticationSubcommands,
    serveCommand,
    healthCommand,
    dashboardCommand,
    installCommand,
    uninstallCommand
  ])
)

export const main = async (argv: ReadonlyArray<string>): Promise<void> => {
  await Effect.runPromise(
    Command.runWith(rootCommand, { version: packageMetadata.version })(argv).pipe(
      Effect.catchTag("ShowHelp", (error) =>
        error.errors.length === 0
          ? Effect.void
          : Effect.sync(() => {
              process.exitCode = exitCodes.input
            })
      ),
      commandSpan(rootCommand, argv),
      Effect.provide(Layer.merge(cliLayer("integrations-cli"), BunHttpClient.layer))
    )
  )
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
    process.exitCode = process.exitCode ?? 0
  } catch (error) {
    process.exitCode = reportFailure(error)
  }
}
