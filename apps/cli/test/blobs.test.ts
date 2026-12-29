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
  it.live("is uploaded, and the call carries the gateway's handle in its place", () =>
    Effect.gen(function* () {
      const home = yield* temporaryDirectory("integrations-cli-")
      writeFileSync(path.join(home, "Übersicht.pdf"), "content")
      const received: Array<ReadonlyArray<string | null>> = []
      const url = yield* stubGateway(async (request) => {
        const { pathname, searchParams } = new URL(request.url)
        const body = await request.text()
        received.push([pathname, searchParams.get("filename"), searchParams.get("contentType"), body])
        return Response.json(
          pathname === "/v1/blobs"
            ? { "@integrations/blob": blobId }
            : { status: "succeeded", invocationId: "inv_1", result: null }
        )
      })
      const argument = JSON.stringify({ body: { files: [{ "@integrations/file": "Übersicht.pdf" }] } })
      const sent = yield* runCli("i", ["execute", "a", "t", argument], url, { home })

      expect(sent.exitCode, sent.stderr).toBe(0)
      expect(received[0]).toEqual(["/v1/blobs", "Übersicht.pdf", "application/pdf", "content"])
      expect(JSON.parse(received[1]?.[3] ?? "")).toMatchObject({
        arguments: { body: { files: [{ "@integrations/blob": blobId }] } }
      })
    }).pipe(Effect.provide(testServices))
  )

  it.live("that does not exist is refused by name, before anything is called", () =>
    Effect.gen(function* () {
      const failed = yield* runCli(
        "i",
        ["execute", "a", "t", '{"file":{"@integrations/file":"nowhere.txt"}}'],
        unreachableGateway
      )

      expect(JSON.parse(failed.stderr).error.message).toContain("nowhere.txt")
      expect(failed.exitCode).toBe(2)
    }).pipe(Effect.provide(testServices))
  )
})
