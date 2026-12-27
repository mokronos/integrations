import { describe, expect, it } from "@effect/vitest"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Clock, Deferred, Effect, Fiber, Layer, Option, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { OpenApiInvoker } from "../src/openapi/invoke.ts"
import { BlobStore } from "../src/storage/blobs.ts"

interface Answer {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: Stream.Stream<string>
}

const upstream = Effect.fnUntraced(function* (answer: Answer) {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(path.join(tmpdir(), "stalled-body-"))),
    (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true }))
  )
  const closed = yield* Deferred.make<void>()
  const client = HttpClient.make((request) =>
    answer.body.pipe(
      Stream.ensuring(Deferred.succeed(closed, undefined)),
      Stream.encodeText,
      Stream.toReadableStreamEffect(),
      Effect.map((body) => HttpClientResponse.fromWeb(request, new Response(body, answer)))
    )
  )
  const call = Effect.flatMap(OpenApiInvoker, (invoker) =>
    invoker.call({
      integration: "Payments",
      call: { kind: "http", method: "post", path: "/charges", parameters: [], locations: {} },
      tool: "create_charge",
      server: "https://payments.example",
      input: {},
      credential: Option.none()
    })
  ).pipe(
    Effect.provide(
      OpenApiInvoker.layer.pipe(
        Layer.provide(Layer.merge(Layer.succeed(HttpClient.HttpClient, client), BlobStore.fileLayer(directory)))
      )
    )
  )
  return {
    call,
    closed,
    storedFiles: () => readdirSync(directory, { recursive: true, encoding: "utf8" }).filter((name) => name !== "blobs")
  }
})

const nextMacrotask = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))

/** Runs the clock a minute at a time, for up to an hour, until the call has ended. */
const withinTheHour = <A, E>(call: Effect.Effect<A, E>) =>
  Effect.raceFirst(
    call,
    TestClock.adjust("1 minute").pipe(
      Effect.andThen(nextMacrotask),
      Effect.repeat({ times: 59 }),
      Effect.andThen(TestClock.withLive(Effect.sleep("1 second"))),
      Effect.as("still waiting after an hour" as const)
    )
  )

const json = { "content-type": "application/json" }
const stalling = Stream.concat(Stream.succeed('{"id":'), Stream.never)

describe("an OpenAPI upstream that stops sending its body", () => {
  for (const [body, answer] of [
    ["an error", { status: 500, headers: json, body: stalling }],
    [
      "a small answer of a declared size",
      { status: 200, headers: { ...json, "content-length": "20" }, body: stalling }
    ],
    ["an answer of an undeclared size", { status: 200, headers: json, body: stalling }],
    ["a body it never starts", { status: 200, headers: json, body: Stream.never }]
  ] as const) {
    it.effect(`ends the call and the connection after five minutes, reading ${body}`, () =>
      Effect.gen(function* () {
        const { call, closed, storedFiles } = yield* upstream(answer)

        const outcome = yield* withinTheHour(Effect.flip(call))

        expect(outcome).toMatchObject({
          _tag: "InvocationError",
          code: "timeout",
          detail: `payments.example answered HTTP ${answer.status}, then sent nothing more for 5 minutes`
        })
        expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(5 * 60_000)
        yield* Deferred.await(closed)
        expect(storedFiles()).toEqual([])
      })
    )
  }

  it.effect("waits for a body that keeps moving, however long it takes in all", () =>
    Effect.gen(function* () {
      const { call } = yield* upstream({
        status: 200,
        headers: json,
        body: Stream.make("[1", ",2", ",3", ",4]").pipe(Stream.tap(() => Effect.sleep("3 minutes")))
      })

      expect(yield* withinTheHour(call)).toEqual([1, 2, 3, 4])
    })
  )

  it.effect("closes the connection and keeps nothing when the caller leaves", () =>
    Effect.gen(function* () {
      const { call, closed, storedFiles } = yield* upstream({ status: 200, headers: json, body: stalling })
      const calling = yield* Effect.forkChild(call)
      yield* nextMacrotask.pipe(Effect.repeat({ until: () => storedFiles().length > 0 }))

      yield* Fiber.interrupt(calling)

      yield* Deferred.await(closed)
      expect(storedFiles()).toEqual([])
    })
  )
})
