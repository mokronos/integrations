import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schedule } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { freePort, operatorCli, run, temporaryDirectory, testServices } from "./fixtures.ts"

const services = Layer.merge(testServices, FetchHttpClient.layer)

/** A pid the test's scope signals, whichever way the test itself ends. */
const reaped = (pid: number) =>
  Effect.addFinalizer(() =>
    Effect.sync(() => {
      try {
        process.kill(pid, "SIGTERM")
      } catch {
        // already gone, which is what the test wanted anyway
      }
    })
  )

describe("integrations serve --detach", () => {
  it.live(
    "returns a usable gateway that outlives the launching process",
    () =>
      Effect.gen(function* () {
        const home = yield* temporaryDirectory("integrations-detach-")
        const port = yield* freePort
        const environment = { ...process.env, INTEGRATIONS_HOME: home, NO_COLOR: "1" }

        const detached = yield* run(operatorCli, ["serve", "--detach", "--port", String(port)], environment)
        expect(`detach exit ${detached.exitCode}: ${detached.stderr}`).toBe("detach exit 0: ")
        const pid = Number(/\(pid (\d+)\)/.exec(detached.stdout)?.[1])
        expect(Number.isInteger(pid)).toBe(true)
        yield* reaped(pid)
        expect(detached.stdout).toContain(`http://127.0.0.1:${port}`)

        const listed = yield* run(operatorCli, ["integrations"], environment)
        expect(`integrations exit ${listed.exitCode}: ${listed.stderr}`).toBe("integrations exit 0: ")
        expect(JSON.parse(listed.stdout)).toMatchObject({ integrations: [] })

        const second = yield* run(operatorCli, ["serve", "--detach", "--port", String(port)], environment)
        expect(second.exitCode).toBe(1)
        expect(second.stderr).toContain("already listening")

        yield* Effect.sync(() => process.kill(pid, "SIGTERM"))
        const closed = yield* Effect.retry(Effect.flip(HttpClient.get(`http://127.0.0.1:${port}`)), {
          schedule: Schedule.spaced("50 millis"),
          times: 40
        }).pipe(Effect.option)
        expect(closed._tag).toBe("Some")
      }).pipe(Effect.provide(services)),
    40_000
  )
})
