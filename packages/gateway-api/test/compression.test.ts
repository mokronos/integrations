import { describe, expect, it } from "@effect/vitest"
import { request } from "node:http"
import type { IncomingHttpHeaders } from "node:http"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { Effect, FileSystem } from "effect"
import { readOperatorGatewayConfig } from "@integragents/contracts/gateway-config"
import { defaultTenantId } from "@integragents/gateway-core"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { localProfileName, serveGateway } from "../src/index.ts"
import { temporaryDirectory, testServices } from "./fixtures.ts"

const script = "export const dashboard = () => 'control plane'\n".repeat(200)

interface Answer {
  readonly status: number | undefined
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

interface Asked {
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
  /** Hang up after the first bytes, for an answer that never ends. */
  readonly firstChunkOnly?: boolean
}

/** node:http, because fetch adds an Accept-Encoding of its own and hides what was sent. */
const ask = (url: string, asked: Asked = {}): Effect.Effect<Answer> =>
  Effect.callback((resume) => {
    const outgoing = request(url, { method: asked.method ?? "GET", headers: asked.headers ?? {} }, (incoming) => {
      const chunks: Array<Buffer> = []
      const answer = () =>
        resume(Effect.succeed({ status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks) }))
      incoming.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
        if (asked.firstChunkOnly === true) {
          answer()
          outgoing.destroy()
        }
      })
      incoming.on("end", answer)
    })
    outgoing.on("error", (error) => resume(Effect.die(error)))
    outgoing.end(asked.body)
    return Effect.sync(() => outgoing.destroy())
  })

const served = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory("gateway-compression-")
  const webDirectory = yield* temporaryDirectory("gateway-compression-web-")
  yield* Effect.orDie(fs.writeFileString(path.join(webDirectory, "index.html"), "<!doctype html>"))
  yield* Effect.orDie(fs.writeFileString(path.join(webDirectory, "app.js"), script))
  const running = yield* Effect.acquireRelease(
    Effect.promise(() => serveGateway({ home, port: 0, connect: nativeConnect, webDirectory })),
    (gateway) => Effect.promise(() => gateway.stop())
  )
  const operator = yield* Effect.promise(() => readOperatorGatewayConfig(home))
  const profile = yield* running.service.store.findProfileByName(defaultTenantId, localProfileName)
  return { url: running.url, authorization: `Bearer ${operator?.apiKey ?? ""}`, profileId: profile?.id ?? "" }
})

describe("what a browser downloads", { concurrent: true }, () => {
  it.live("sends the dashboard gzipped, and not again to a browser that holds it", () =>
    Effect.gen(function* () {
      const { url } = yield* served

      const first = yield* ask(`${url}/app.js`, { headers: { "accept-encoding": "gzip, deflate, br, zstd" } })
      expect(first.headers["content-encoding"]).toBe("gzip")
      expect(first.headers.vary).toBe("Accept-Encoding")
      expect(gunzipSync(first.body).toString()).toBe(script)

      const again = yield* ask(`${url}/app.js`, {
        headers: { "accept-encoding": "gzip, deflate, br, zstd", "if-none-match": first.headers.etag ?? "" }
      })
      expect(again.status).toBe(304)
      expect(again.headers.vary).toBe("Accept-Encoding")
      expect(again.body.length).toBe(0)
    }).pipe(Effect.provide(testServices))
  )

  it.live("sends plain bytes to a client that accepts no encoding", () =>
    Effect.gen(function* () {
      const { url } = yield* served

      const answer = yield* ask(`${url}/app.js`)

      expect(answer.headers["content-encoding"]).toBeUndefined()
      expect(answer.headers.vary).toBe("Accept-Encoding")
      expect(answer.body.toString()).toBe(script)
    }).pipe(Effect.provide(testServices))
  )

  it.live("answers a range with the file's own bytes", () =>
    Effect.gen(function* () {
      const { url } = yield* served

      const answer = yield* ask(`${url}/app.js`, { headers: { "accept-encoding": "gzip", range: "bytes=7-4006" } })

      expect(answer.status).toBe(206)
      expect(answer.headers["content-encoding"]).toBeUndefined()
      expect(answer.headers["content-range"]).toBe(`bytes 7-4006/${script.length}`)
      expect(answer.body.toString()).toBe(script.slice(7, 4007))
    }).pipe(Effect.provide(testServices))
  )

  it.live("tells a HEAD request how large the file is", () =>
    Effect.gen(function* () {
      const { url } = yield* served

      const answer = yield* ask(`${url}/app.js`, { method: "HEAD", headers: { "accept-encoding": "gzip" } })

      expect(answer.headers["content-length"]).toBe(String(script.length))
      expect(answer.headers["content-encoding"]).toBeUndefined()
    }).pipe(Effect.provide(testServices))
  )

  it.live("gzips the JSON it lists, but not the answer that hands out a key", () =>
    Effect.gen(function* () {
      const { url, authorization, profileId } = yield* served
      const headers = { authorization, "accept-encoding": "gzip", "content-type": "application/json" }
      const keys = `${url}/v1/profiles/${profileId}/keys`

      const name = "caller's own text, ".repeat(200).trim()
      const issued = yield* ask(keys, {
        method: "POST",
        headers,
        body: JSON.stringify({ name })
      })
      expect(issued.status).toBe(201)
      expect(issued.headers["content-encoding"]).toBeUndefined()

      const listed = yield* ask(keys, { headers })
      expect(listed.headers["content-encoding"]).toBe("gzip")
      expect(listed.headers.vary).toBe("Accept-Encoding")
      expect(gunzipSync(listed.body).toString()).toContain(name)
    }).pipe(Effect.provide(testServices))
  )

  it.live("sends the first event at once to a browser that accepts gzip", () =>
    Effect.gen(function* () {
      const { url, authorization } = yield* served

      const answer = yield* ask(`${url}/v1/events`, {
        headers: { authorization, "accept-encoding": "gzip, deflate, br, zstd" },
        firstChunkOnly: true
      }).pipe(Effect.timeout("3 seconds"))

      expect(answer.headers["content-encoding"]).toBeUndefined()
      expect(answer.body.toString()).toContain(`"_tag":"Connected"`)
    }).pipe(Effect.provide(testServices))
  )
})
