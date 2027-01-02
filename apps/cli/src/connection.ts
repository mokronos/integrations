import { integrationsHome, readGatewayConfig } from "@integragents/client"
import { optionalText } from "@integragents/contracts"
import { Config, Data, Effect, Option } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export class IntegrationsCliError extends Data.TaggedError("IntegrationsCliError")<{
  readonly message: string
}> {}

export const cliError = (message: string): IntegrationsCliError => new IntegrationsCliError({ message })

/** The text of a value something threw, which is not always an `Error`. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters
export const thrownMessage = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown))

export const attempt = <A>(work: () => Promise<A>): Effect.Effect<A, IntegrationsCliError> =>
  Effect.tryPromise({ try: work, catch: (cause) => cliError(thrownMessage(cause)) })

const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, "")

/** The gateway INTEGRATIONS_URL names. */
export const configuredGatewayUrl = Effect.orDie(
  optionalText("INTEGRATIONS_URL").pipe(Config.map(Option.map(withoutTrailingSlash)))
)

/** The gateway INTEGRATIONS_URL names, or else the one running on this machine. */
export const selectedGatewayUrl = Effect.fn("Session.selectedGatewayUrl")(function* () {
  const configured = yield* configuredGatewayUrl
  if (Option.isSome(configured)) return configured
  const config = yield* Effect.promise(() => readGatewayConfig(integrationsHome()))
  return Option.map(Option.fromUndefinedOr(config), ({ url }) => withoutTrailingSlash(url))
})

export const resolveGatewayUrl = Effect.fn("Session.resolveGatewayUrl")(function* () {
  const selected = yield* selectedGatewayUrl()
  if (Option.isSome(selected)) return selected.value
  return yield* cliError("No gateway found. Set INTEGRATIONS_URL, or start the local gateway with `i gateway start`.")
})

/** Failing to open a browser is fine, because the URL was printed either way. */
export const openBrowser = (url: string): Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const [program, ...arguments_] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url]
  return Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    Effect.asVoid(
      Effect.forkDetach(
        Effect.ignore(
          spawner.exitCode(
            ChildProcess.make(program ?? "xdg-open", arguments_, {
              stdout: "ignore",
              stderr: "ignore"
            })
          )
        )
      )
    )
  )
}
