/** One run's world: a gateway with its own home, the services behind it, and the human who decides held calls. */
import { Database } from "bun:sqlite"
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { SnagDetail } from "../src/domain.ts"
import { seed } from "../src/seed.ts"
import type { Case, Facts } from "./cases.ts"
import { serve } from "./services.ts"

const example = path.resolve(import.meta.dirname, "..")

const Credential = Schema.fromJsonString(Schema.Struct({ url: Schema.String, apiKey: Schema.String }))
const decodeCredential = Schema.decodeUnknownSync(Credential)
const Approvals = Schema.Struct({
  approvals: Schema.Array(
    Schema.Struct({ id: Schema.String, tool: Schema.String, status: Schema.String, createdAt: Schema.String })
  )
})
const decodeApprovals = Schema.decodeUnknownSync(Schema.fromJsonString(Approvals))
const decodeSnag = Schema.decodeUnknownSync(Schema.fromJsonString(SnagDetail))

/** How long the human takes over a decision. */
const thinkingMillis = 8_000

const freePort = (): number => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const { port } = probe
  probe.stop(true)
  return port
}

const until = async (what: string, holds: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 60_000
  while (!(await holds().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(100)
  }
}

const readSnags = (file: string) => {
  const database = new Database(file, { readonly: true })
  const rows = database.query<{ readonly body: string }, []>("select body from snag").all()
  database.close()
  return rows
}

export interface Sandbox {
  readonly url: string
  readonly port: number
  readonly key: string
  readonly facts: () => Promise<Pick<Facts, "approvals" | "changed">>
  readonly stop: () => Promise<void>
}

export const start = async (options: {
  readonly case: Case
  readonly checkout: string
  readonly run: string
}): Promise<Sandbox> => {
  const { run, checkout } = options
  const home = path.join(run, "gateway")
  const agentHome = path.join(run, "agent")
  for (const directory of [home, agentHome]) mkdirSync(directory, { recursive: true })
  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  const log = openSync(path.join(run, "sandbox.log"), "a")
  const spawn = (command: ReadonlyArray<string>, cwd: string, env: Readonly<Record<string, string>>) =>
    Bun.spawn([...command], {
      cwd,
      env: { PATH: process.env["PATH"] ?? "", HOME: run, ...env },
      stdin: "ignore",
      stdout: log,
      stderr: log
    })
  const cli = path.join(checkout, "apps/cli/src")
  const database = path.join(run, "fjel.sqlite")
  const fjelPort = freePort()
  const planner = serve(freePort())
  const children = [
    spawn(["bun", "run", path.join(cli, "main.ts"), "gateway", "start", "--port", String(port)], checkout, {
      INTEGRATIONS_HOME: home
    }),
    spawn(["bun", "run", "src/mcp.ts", String(fjelPort)], example, { FJEL_DB: database }),
    spawn(["socat", "UNIX-LISTEN:gateway.sock,fork", `TCP:127.0.0.1:${port}`], run, {})
  ]
  const stop = async () => {
    planner.stop()
    for (const child of children) child.kill()
    await Promise.all(children.map((child) => child.exited))
  }

  try {
    const credential = path.join(home, "gateway.json")
    await until("the gateway", async () => existsSync(credential))
    await until("the gateway's health", async () => (await fetch(`${url}/v1/health`)).ok)
    await until("fjel", async () => (await fetch(`http://127.0.0.1:${fjelPort}/mcp`)).status > 0)
    const urls = {
      fjel: `http://127.0.0.1:${fjelPort}/mcp`,
      planner: `http://127.0.0.1:${planner.port}/mcp`
    }
    for (const service of options.case.services) {
      for (const words of [
        ["discover", urls[service], "--slug", service],
        ["connect", service]
      ]) {
        const done = spawn(["bun", "run", path.join(cli, "main.ts"), ...words], checkout, { INTEGRATIONS_HOME: home })
        if ((await done.exited) !== 0) throw new Error(`i ${words.join(" ")} failed, see ${run}/sandbox.log`)
      }
    }
    if (options.case.renamed === true) planner.renameTools()
    copyFileSync(credential, path.join(agentHome, "gateway.json"))

    const { apiKey: key } = decodeCredential(readFileSync(credential, "utf8"))
    /** The gateway takes a request from its own dashboard for the person at this machine. */
    const asPerson = { "sec-fetch-site": "same-origin", origin: url, "content-type": "application/json" }
    const ask = async (route: string, init: RequestInit = {}): Promise<string> => {
      const answer = await fetch(`${url}${route}`, { ...init, headers: asPerson })
      const body = await answer.text()
      if (!answer.ok) throw new Error(`${route} answered ${answer.status}: ${body}`)
      return body
    }
    const approvals = async () => decodeApprovals(await ask("/v1/approvals")).approvals

    let denials = options.case.denies ?? 0
    const decide = async () => {
      const waiting = (await approvals())
        .filter(({ status, createdAt }) => status === "pending" && Date.now() - Date.parse(createdAt) > thinkingMillis)
        .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
      for (const { id } of waiting) {
        const verdict = denials > 0 ? "deny" : "approve"
        await ask(`/v1/approvals/${id}/${verdict}`, { method: "POST", body: "{}" })
        denials -= 1
      }
    }
    let working = true
    const human = (async () => {
      while (working) {
        await decide()
        await Bun.sleep(1000)
      }
    })()
    human.catch(() => {})
    const leave = async () => {
      working = false
      await human
    }

    return {
      url,
      port,
      key,
      facts: async () => {
        await leave()
        const held = await approvals()
        const rows = existsSync(database) ? readSnags(database) : []
        const seeded = new Map(seed.snags.map((snag) => [snag.number, snag]))
        return {
          approvals: held.map(({ tool, status }) => ({ tool, status })),
          changed: rows
            .map(({ body }) => decodeSnag(body))
            .flatMap((after) => {
              const before = seeded.get(after.number)
              return before === undefined || Bun.deepEquals(before, after) ? [] : [{ before, after }]
            })
        }
      },
      stop: async () => {
        await leave().catch(() => {})
        await stop()
      }
    }
  } catch (cause) {
    await stop()
    throw cause
  }
}
