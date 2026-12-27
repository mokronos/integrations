import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { temporaryDirectory, testServices } from "./fixtures.ts"
import { runCli, stubGateway, unreachableGateway } from "./stub-gateway.ts"

const blobId = "a".repeat(32)

const SavedFile = Schema.Struct({ result: Schema.Struct({ path: Schema.String }) })
const savedPath = (stdout: string) => Schema.decodeUnknownSync(Schema.fromJsonString(SavedFile))(stdout).result.path

/** A gateway whose one tool returns a file of this name. */
const gatewayReturning = (filename: string, download: () => Response = () => new Response("payload")) =>
  stubGateway((request) =>
    new URL(request.url).pathname.startsWith("/v1/blobs/")
      ? download()
      : Response.json({
          status: "succeeded",
          invocationId: "inv_1",
          result: {
            "@integrations/blob": blobId,
            bytes: 7,
            contentType: "text/plain",
            sha256: "x",
            note: "n",
            filename
          }
        })
  )

describe("a file a call returned", { concurrent: true }, () => {
  for (const filename of ["x/../../../escaped.txt", "x\\..\\..\\escaped.txt"]) {
    it.live(`named ${filename} stays in the download directory`, () =>
      Effect.gen(function* () {
        const { home, stdout } = yield* runCli("i", ["execute", "a", "t"], yield* gatewayReturning(filename))

        expect(savedPath(stdout)).toBe(path.join(home, "downloads", `${blobId}-escaped.txt`))
        expect(readFileSync(savedPath(stdout), "utf8")).toBe("payload")
      }).pipe(Effect.provide(testServices))
    )
  }

  it.live("goes inside an existing directory given as --out", () =>
    Effect.gen(function* () {
      const home = yield* temporaryDirectory("integrations-cli-")
      mkdirSync(path.join(home, "reports"))
      const saved = yield* runCli(
        "i",
        ["execute", "a", "t", "--out", "reports"],
        yield* gatewayReturning("report.txt"),
        {
          home
        }
      )

      expect(saved.exitCode, saved.stderr).toBe(0)
      expect(savedPath(saved.stdout)).toBe(path.join(home, "reports", `${blobId}-report.txt`))
      expect(readFileSync(savedPath(saved.stdout), "utf8")).toBe("payload")
    }).pipe(Effect.provide(testServices))
  )

  const undeliverable = {
    "cannot be written": { out: "taken/report.txt", download: () => new Response("payload") },
    "cannot be downloaded": { out: "report.txt", download: () => new Response("down", { status: 503 }) }
  }
  for (const [problem, { out, download }] of Object.entries(undeliverable)) {
    it.live(`that ${problem} still shows the call's outcome, and is not a reason to repeat it`, () =>
      Effect.gen(function* () {
        const home = yield* temporaryDirectory("integrations-cli-")
        writeFileSync(path.join(home, "taken"), "")
        const url = yield* gatewayReturning("report.txt", download)
        const failed = yield* runCli("i", ["execute", "a", "t", "--out", out], url, { home })

        const outcome = JSON.parse(failed.stdout)
        expect(outcome).toMatchObject({ status: "succeeded", result: { "@integrations/blob": blobId } })
        expect(outcome.result).not.toHaveProperty("path")
        expect(JSON.parse(failed.stderr).error.message).toContain(`integrations://blobs/${blobId}`)
        expect(failed.exitCode).toBe(2)
      }).pipe(Effect.provide(testServices))
    )
  }
})

describe("a file sent with a call", () => {
  it.live("that cannot be uploaded reports the gateway's own error", () =>
    Effect.gen(function* () {
      const home = yield* temporaryDirectory("integrations-cli-")
      writeFileSync(path.join(home, "f.txt"), "x")
      const failed = yield* runCli(
        "i",
        ["execute", "a", "t", '{"file":{"@integrations/file":"f.txt"}}'],
        unreachableGateway,
        { home }
      )

      expect(JSON.parse(failed.stderr)).toMatchObject({ error: { _tag: "GatewayUnavailable" } })
      expect(failed.exitCode).toBe(4)
    }).pipe(Effect.provide(testServices))
  )
})
