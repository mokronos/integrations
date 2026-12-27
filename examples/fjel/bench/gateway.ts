/** The benchmarks' side of a sandbox gateway: apps of their own, and the person who decides. */
import path from "node:path"
import { Schema } from "effect"
import { gatewayIn } from "./session.ts"

const checkout = path.resolve(import.meta.dirname, "../../..")

const Profiles = Schema.fromJsonString(
  Schema.Struct({
    profiles: Schema.Array(Schema.Struct({ profile: Schema.Struct({ id: Schema.String, name: Schema.String }) }))
  })
)
const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Key = Schema.fromJsonString(Schema.Struct({ secret: Schema.String }))

export const Held = Schema.Struct({ id: Schema.String, tool: Schema.String, arguments: Schema.Json })
export type Held = typeof Held.Type
const Waiting = Schema.Struct({ approvals: Schema.Array(Held) })

export const sandbox = (home: string) => {
  const { url } = gatewayIn(home)
  const operate = (...args: ReadonlyArray<string>): string => {
    const run = Bun.spawnSync(["bun", path.join(checkout, "apps/cli/src/main.ts"), ...args], {
      env: { ...process.env, INTEGRATIONS_HOME: home }
    })
    if (run.exitCode !== 0) throw new Error(`ii ${args[0]}: ${run.stderr.toString()}`)
    return run.stdout.toString()
  }
  /** The gateway takes a request from its own dashboard for the person at this machine. */
  const asPerson = { "sec-fetch-site": "same-origin", origin: url, "content-type": "application/json" }
  return {
    url,
    /** A key for a fresh profile, so no earlier approval or saved rule applies to it. */
    newApp: (name: string): string => {
      const { profiles } = Schema.decodeUnknownSync(Profiles)(operate("profiles"))
      const usual = profiles.find(({ profile }) => profile.name === "local-agent")
      if (usual === undefined) throw new Error("the sandbox has no local-agent profile")
      const { id } = Schema.decodeUnknownSync(Created)(
        operate("profile", `${name} ${crypto.randomUUID().slice(0, 8)}`, "--copy-from", usual.profile.id)
      )
      return Schema.decodeUnknownSync(Key)(operate("key", id, name)).secret
    },
    waiting: async (): Promise<ReadonlyArray<Held>> => {
      const answer = await fetch(`${url}/v1/approvals?status=pending`, { headers: asPerson })
      return Schema.decodeUnknownSync(Waiting)(await answer.json()).approvals
    },
    decide: async (verdict: "approve" | "deny", calls: ReadonlyArray<Held>, remember = false): Promise<void> => {
      if (calls.length === 0) return
      const answer = await fetch(`${url}/v1/approvals/decide`, {
        method: "POST",
        headers: asPerson,
        body: JSON.stringify({ verdict, ids: calls.map(({ id }) => id), remember })
      })
      if (!answer.ok) throw new Error(`the gateway refused a decision: ${await answer.text()}`)
    }
  }
}
