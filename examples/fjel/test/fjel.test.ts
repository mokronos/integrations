import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Schema } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Snag, SnagDetail } from "../src/domain.ts"

const root = path.resolve(import.meta.dirname, "..")
const home = mkdtempSync(path.join(tmpdir(), "fjel-test-"))
const env = { ...process.env, FJEL_DB: path.join(home, "fjel.sqlite") }

const fjel = (...args: ReadonlyArray<string>) => {
  const run = Bun.spawnSync(["bun", path.join(root, "src/cli.ts"), ...args], { env })
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() }
}

const Numbers = Schema.fromJsonString(Schema.Array(Schema.Struct({ number: Snag.fields.number })))
const numbersIn = (json: string) => Schema.decodeUnknownSync(Numbers)(json).map((snag) => snag.number)

const SnagPage = Schema.Struct({
  total: Schema.Int,
  items: Schema.Array(Schema.Struct({ number: Snag.fields.number })),
  nextCursor: Schema.NullOr(Schema.String)
})

const october = ["--raised-from", "2026-10-01", "--raised-to", "2026-10-31"]

const server = Bun.spawn(["bun", path.join(root, "src/mcp.ts"), "0"], { env, stdout: "pipe" })
const client = new Client({ name: "fjel-test", version: "0.0.0" })

beforeAll(async () => {
  const { value } = await server.stdout.getReader().read()
  const url = /http\S+/.exec(new TextDecoder().decode(value))?.[0]
  if (url === undefined) throw new Error("the MCP server did not say where it listens")
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
})

afterAll(async () => {
  await client.close()
  server.kill()
  rmSync(home, { recursive: true, force: true })
})

describe("fjel", () => {
  it("lists the same snags through the CLI and page by page through MCP", async () => {
    const paged: Array<number> = []
    let cursor: string | null = "0"
    while (cursor !== null) {
      const result = await client.callTool({
        name: "list_snags",
        arguments: { raisedFrom: "2026-10-01", raisedTo: "2026-10-31", fields: ["number"], limit: 100, cursor }
      })
      const page: typeof SnagPage.Type = Schema.decodeUnknownSync(SnagPage)(result.structuredContent)
      paged.push(...page.items.map((snag) => snag.number))
      cursor = page.nextCursor
    }
    const listed = numbersIn(fjel("snags", "list", ...october, "--limit", "1000", "--json", "number").out)
    expect(listed).toHaveLength(174)
    expect(paged).toEqual(listed)
  })

  it("says on stderr how much a limited list left out", () => {
    const { out, err } = fjel("snags", "list", ...october, "--limit", "5", "--json", "number")
    expect(numbersIn(out)).toHaveLength(5)
    expect(err).toContain("Showing 5 of 174")
  })

  it("names the fields that exist when asked for one that does not", () => {
    const { code, out, err } = fjel("snags", "list", "--json", "number,labels")
    expect(code).toBe(2)
    expect(out).toBe("")
    expect(err).toContain("marks")
  })

  it("rejects a day it cannot read", () => {
    const { code, err } = fjel("snags", "list", "--raised-from", "October")
    expect(code).toBe(2)
    expect(err).toContain("YYYY-MM-DD")
  })

  it("shows a write made through MCP in the CLI", async () => {
    await client.callTool({ name: "add_snag_remark", arguments: { number: 1300, text: "Replaced the roller" } })
    await client.callTool({ name: "clear_snag", arguments: { number: 1300 } })
    const snag = Schema.decodeUnknownSync(Schema.fromJsonString(SnagDetail))(fjel("snags", "show", "1300").out)
    expect(snag.state).toBe("cleared")
    expect(snag.remarkLog.at(-1)?.text).toBe("Replaced the roller")
    expect(snag.remarks).toBe(snag.remarkLog.length)
  })

  it("refuses a mark nobody defined", () => {
    const { code, err } = fjel("snags", "mark", "1300", "--add", "urgent")
    expect(code).toBe(2)
    expect(err).toContain("fjel marks list")
  })
})
