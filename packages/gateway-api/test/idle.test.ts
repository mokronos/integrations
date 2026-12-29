import { describe, expect, it, vi } from "@effect/vitest"
import { defaultLocalSubjectId } from "@integragents/gateway-core"
import { Effect } from "effect"
import { createGatewayService } from "../src/index.ts"
import { temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"
import { mcpClient, profileWithKey } from "./http-support.ts"

describe("an idle gateway", () => {
  it.effect("leaves no timer running once it has answered, so a host that bills for awake time can suspend it", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.useFakeTimers({
            toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
            shouldAdvanceTime: true
          })
        ),
        () => Effect.sync(() => vi.useRealTimers())
      )
      const home = yield* temporaryDirectory("gateway-idle-")
      const gateway = yield* Effect.acquireRelease(
        Effect.promise(() =>
          createGatewayService({
            home,
            encryption: testEncryption,
            maintenance: false,
            connect: () => () => Promise.reject(new Error("nothing to reach"))
          })
        ),
        (running) => Effect.promise(() => running.close())
      )
      const { key } = yield* profileWithKey(gateway.store, "assistant", [], defaultLocalSubjectId)

      const listed = yield* Effect.promise(() =>
        gateway.handle(
          new Request("http://gateway.test/v1/tools", { headers: { authorization: `Bearer ${key.secret}` } })
        )
      )
      expect(listed.status).toBe(200)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* mcpClient(gateway.handle, key.secret)
          yield* Effect.promise(() => app.listTools())
        })
      )

      expect(vi.getTimerCount()).toBe(0)
    }).pipe(Effect.provide(testServices))
  )
})
