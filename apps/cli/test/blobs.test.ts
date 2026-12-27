import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { testServices } from "./fixtures.ts"
import { runCli, stubGateway } from "./stub-gateway.ts"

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
})
