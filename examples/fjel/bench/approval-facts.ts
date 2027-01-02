/**
 * What the gateway does with approvals and credentials in the cases a post should not claim without checking. No model
 * takes part, so one run is enough.
 *
 *   bun run bench/approval-facts.ts --gateway-home <sandbox home>
 *
 * Starts its own fjel at `serverUrls.approvals`, so approvals.ts must not be running.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Schema } from "effect"
import { SnagDetail } from "../src/domain.ts"
import { seed } from "../src/seed.ts"
import { serverUrls } from "./endpoints.ts"
import { sandbox } from "./gateway.ts"

const { values } = parseArgs({ options: { "gateway-home": { type: "string" } } })
const gatewayHome = values["gateway-home"]
if (gatewayHome === undefined) throw new Error("--gateway-home is required")

const example = path.resolve(import.meta.dirname, "..")
const agent = path.resolve(example, "../../apps/cli/dist/i")
const gateway = sandbox(gatewayHome)
const scratch = mkdtempSync(path.join(tmpdir(), "approval-facts."))
const env = { ...process.env, FJEL_DB: path.join(scratch, "fjel.sqlite") }

const server = Bun.spawn(["bun", path.join(example, "src/mcp.ts"), new URL(serverUrls.approvals).port], {
  env,
  stdout: "pipe"
})
await server.stdout.getReader().read()

const StoredSnag = Schema.fromJsonString(SnagDetail)
const fjel = (...args: ReadonlyArray<string>): SnagDetail =>
  Schema.decodeUnknownSync(StoredSnag)(
    Bun.spawnSync([path.join(example, "dist/fjel"), "snags", ...args], { env }).stdout.toString()
  )
const record = (number: number) => fjel("show", String(number))

const Answer = Schema.fromJsonString(Schema.Struct({ status: Schema.String }))
const app = (key: string) => (tool: string, input: Schema.Json, attempt?: string) => {
  const run = Bun.spawnSync(
    [
      agent,
      "execute",
      "fjel",
      tool,
      JSON.stringify(input),
      ...(attempt === undefined ? [] : ["--idempotency-key", attempt])
    ],
    { env: { ...process.env, INTEGRATIONS_HOME: scratch, INTEGRATIONS_URL: gateway.url, INTEGRATIONS_API_KEY: key } }
  )
  return Schema.decodeUnknownSync(Answer)(run.stdout.toString()).status
}

const say = (fact: string, found: string) => console.log(`${fact}\n  ${found}\n`)

const open = seed.snags.filter((snag) => snag.state === "open" && snag.awaiting.length > 0)
const [stale, repeated, ...others] = open.map((snag) => Number(snag.number))
if (stale === undefined || repeated === undefined) throw new Error("fjel has no open snags")

const remarksOn = (number: number) => record(number).remarks
const readable = (file: string) => (existsSync(file) ? "readable" : "not there")

try {
  const first = app(await gateway.newApp("stale"))
  first("add_snag_remark", { number: stale, text: "Still waiting for parts" })
  fjel("clear", String(stale))
  await gateway.decide("approve", await gateway.waiting())
  const after = record(stale)
  say(
    "A call is approved after the record it is about has changed",
    `the snag was cleared while the call waited; the approved remark was still ${
      after.remarkLog.at(-1)?.text === "Still waiting for parts" ? "added to the cleared snag" : "not added"
    }`
  )

  const weekly = app(await gateway.newApp("repeat"))
  const reminder = { number: repeated, text: "Weekly reminder" }
  const before = remarksOn(repeated)
  const asked = weekly("add_snag_remark", reminder)
  await gateway.decide("approve", await gateway.waiting())
  const again = weekly("add_snag_remark", reminder)
  say(
    "The same call is made again after an approval nobody picked up",
    `first ${asked}, then ${again}; ${remarksOn(repeated) - before} remark(s) added by two calls`
  )
  const keyed = app(await gateway.newApp("repeat keyed"))
  const beforeKeyed = remarksOn(repeated)
  keyed("add_snag_remark", reminder, "week-1")
  await gateway.decide("approve", await gateway.waiting())
  keyed("add_snag_remark", reminder, "week-2")
  await gateway.decide("approve", await gateway.waiting())
  say(
    "The same two calls with an idempotency key each",
    `${remarksOn(repeated) - beforeKeyed} remark(s) added by two calls`
  )

  const bulk = app(await gateway.newApp("rule"))
  const [one, two, ...rest] = others.slice(0, 22)
  for (const number of [one, two]) bulk("add_snag_remark", { number: number ?? 0, text: `Checked ${number}` })
  await gateway.decide("approve", await gateway.waiting(), true)
  const covered = rest.map((number) => bulk("add_snag_remark", { number, text: `Checked ${number}` }))
  const other = bulk("clear_snag", { number: one ?? 0 })
  say(
    'Two calls are approved with "always approve" for the pattern they share',
    `${covered.filter((status) => status === "succeeded").length} of the next ${covered.length} ran without asking; clearing a snag: ${other}`
  )
  await gateway.decide("deny", await gateway.waiting())

  const thief = app(await gateway.newApp("same machine"))
  thief("clear_snag", { number: repeated })
  await gateway.decide("approve", await gateway.waiting())
  say(
    "A program on the gateway's own machine sends its own approval, with one browser header added",
    `the snag it wanted cleared is now ${record(repeated).state}`
  )

  const github = Bun.spawnSync(["gh", "auth", "token"], { stdout: "pipe", stderr: "ignore" })
  say(
    "Credentials a shell on this machine can read",
    [
      `gh: ${github.exitCode === 0 && github.stdout.length > 0 ? "prints its token" : "no token"}`,
      `Claude Code's MCP logins: ${readable(path.join(homedir(), ".claude/.credentials.json"))}`,
      `a local gateway's database and its key: ${readable(path.join(gatewayHome, "gateway.sqlite"))}, ${readable(path.join(gatewayHome, "gateway.key"))}`
    ].join("\n  ")
  )
} finally {
  server.kill()
  rmSync(scratch, { recursive: true, force: true })
}
