import path from "node:path"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { testServices } from "./fixtures.ts"
import { runCli, stubGateway } from "./stub-gateway.ts"

const Written = Schema.fromJsonString(
  Schema.Struct({ contents: Schema.Array(Schema.Struct({ uri: Schema.String, path: Schema.String })) })
)

const serving = (contents: ReadonlyArray<{ readonly uri: string; readonly text: string }>) =>
  stubGateway(() => Response.json({ contents: contents.map(({ uri, text }) => ({ uri, blob: btoa(text) })) }))

describe("a resource's binary contents", { concurrent: true }, () => {
  it.live("are written whatever the server put in their URI", () =>
    Effect.gen(function* () {
      const url = yield* serving([{ uri: "files://100%", text: "full" }])
      const { home, stdout, stderr } = yield* runCli("i", ["resource", "files://100%"], url)

      const [file] = Schema.decodeUnknownSync(Written)(stdout || stderr).contents
      expect(path.dirname(file?.path ?? "")).toBe(path.join(home, "downloads"))
      expect(readFileSync(file?.path ?? "", "utf8")).toBe("full")
    }).pipe(Effect.provide(testServices))
  )

  it.live("go into --out as a directory when there are several", () =>
    Effect.gen(function* () {
      const url = yield* serving([
        { uri: "files://a.bin", text: "first" },
        { uri: "files://b.bin", text: "second" }
      ])
      const { stdout } = yield* runCli("i", ["resource", "files://all", "--out", "saved"], url)

      const files = Schema.decodeUnknownSync(Written)(stdout).contents
      expect(files.map((file) => readFileSync(file.path, "utf8"))).toEqual(["first", "second"])
    }).pipe(Effect.provide(testServices))
  )
})
