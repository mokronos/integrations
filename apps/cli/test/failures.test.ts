import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { testServices } from "./fixtures.ts"
import { runCli, unreachableGateway } from "./stub-gateway.ts"

describe("a failing command", { concurrent: true }, () => {
  it.live("is reported by the released executable as it is by the CLI", () =>
    Effect.gen(function* () {
      const failed = yield* runCli("standalone", ["profiles"], unreachableGateway)

      expect(JSON.parse(failed.stderr)).toMatchObject({ error: { _tag: "GatewayUnavailable" } })
      expect(failed.exitCode).toBe(4)
    }).pipe(Effect.provide(testServices))
  )
})

describe("the CLI trace", () => {
  it.live("names the subcommands and none of their arguments", () =>
    Effect.gen(function* () {
      const { home } = yield* runCli("ii", ["login", "--password", "hunter2secret", "a@b.c"], unreachableGateway)
      const trace = readFileSync(path.join(home, "logs", "cli.trace.ndjson"), "utf8")

      expect(/"cli.command":"([^"]*)"/.exec(trace)?.[1]).toBe("login")
      expect(trace.includes("hunter2secret")).toBe(false)
    }).pipe(Effect.provide(testServices))
  )
})
