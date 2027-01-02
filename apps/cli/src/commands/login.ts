import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import { DateTime, Duration, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import {
  forgetAgentLogin,
  loginToGateway,
  loginWithCode,
  savedLoginIdentity,
  savedLoginUrl
} from "../agent-credentials.ts"
import { gatewayTask } from "../tasks.ts"
import { cliError, resolveGatewayUrl } from "../connection.ts"
import { jsonOutput, writeStdoutLine } from "../output.ts"

const pendingOutput = (pending: {
  readonly userCode: string
  readonly verificationUri: string
  readonly expiresAt: number
}) =>
  jsonOutput(
    {
      status: "pending",
      code: pending.userCode,
      url: pending.verificationUri,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(pending.expiresAt)),
      next: `Ask your user to open ${pending.verificationUri}, check the code ${pending.userCode} and approve it for a profile. Then run \`i login\` again.`
    },
    false
  )

const authenticatedOutput = (gateway: string) =>
  jsonOutput({ status: "authenticated", gateway, next: "Run `i integrations` to see what you can use." }, false)

export const loginCommand = Command.make(
  "login",
  {
    url: Flag.String("url").pipe(
      Flag.optional,
      Flag.withDescription(
        "The gateway to log in to. Defaults to the last login, INTEGRATIONS_URL, or the local gateway"
      )
    ),
    code: Flag.String("code").pipe(
      Flag.optional,
      Flag.withDescription("A one-time code from the gateway's `set_up_cli` MCP tool, which needs no approval")
    ),
    wait: Flag.Boolean("wait").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Keep waiting until the code is approved or expires, instead of checking once")
    )
  },
  ({ url, code, wait }) =>
    Effect.gen(function* () {
      const gateway = Option.isSome(url) ? url.value : ((yield* savedLoginUrl) ?? (yield* resolveGatewayUrl()))
      if (!URL.canParse(gateway)) {
        return yield* cliError(`${gateway} is not a URL. Name the gateway as in https://integrations.example.com`)
      }
      const current = yield* savedLoginIdentity(gateway)
      if (Option.isSome(current)) {
        return yield* writeStdoutLine(
          jsonOutput(
            {
              status: "authenticated",
              gateway,
              profile: current.value.profile.name,
              next: "Already logged in. To use another profile, run `i logout` first."
            },
            false
          )
        )
      }
      if (Option.isSome(code)) {
        return yield* writeStdoutLine(authenticatedOutput(yield* loginWithCode({ url: gateway, code: code.value })))
      }
      const result = yield* loginToGateway({
        url: gateway,
        wait: wait ? Option.some(Duration.minutes(10)) : Option.none(),
        onPending: (pending) => writeStdoutLine(pendingOutput(pending))
      })
      if (result.status === "pending") {
        if (wait) return yield* cliError("Nobody approved the login in time. Run `i login` again for another try.")
        return yield* writeStdoutLine(pendingOutput(result.pending))
      }
      yield* writeStdoutLine(authenticatedOutput(result.url))
    })
).pipe(
  Command.withDescription(
    "Log in to a gateway: shows a code your user approves in the dashboard. Run it again to finish"
  )
)

export const logoutCommand = Command.make("logout", {}, () =>
  forgetAgentLogin().pipe(
    Effect.flatMap(() =>
      writeStdoutLine(
        jsonOutput(
          {
            status: "logged-out",
            next: "This machine forgot its login. Your user can also revoke it on the profile's page in the dashboard."
          },
          false
        )
      )
    )
  )
).pipe(Command.withDescription("Forget the login `i login` saved"))

export const whoamiCommand = Command.make("whoami", {}, () =>
  gatewayTask((client) =>
    Effect.map(
      Effect.flatMap(
        HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "whoami" }),
        (whoami) => whoami()
      ),
      (identity) => ({ gateway: client.baseUrl, ...identity })
    )
  ).pipe(Effect.flatMap((identity) => writeStdoutLine(jsonOutput(identity, false))))
).pipe(
  Command.withDescription(
    "Show which gateway `i` reaches and as whom: the profile, the key or login, and the person it acts for"
  )
)
