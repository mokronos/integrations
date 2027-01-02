/** The benchmarks' side of a sandbox gateway: apps of their own, and the person who decides. */
import { Schema } from "effect"
import { gatewayIn } from "./session.ts"

const Profiles = Schema.fromJsonString(
  Schema.Struct({
    profiles: Schema.Array(Schema.Struct({ profile: Schema.Struct({ id: Schema.String, name: Schema.String }) }))
  })
)
const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Key = Schema.fromJsonString(Schema.Struct({ secret: Schema.String }))

export const Held = Schema.Struct({ id: Schema.String, tool: Schema.String, arguments: Schema.Json })
export type Held = typeof Held.Type
const Waiting = Schema.fromJsonString(Schema.Struct({ approvals: Schema.Array(Held) }))

export const sandbox = (home: string) => {
  const { url } = gatewayIn(home)
  /** The gateway takes a request from its own dashboard for the person at this machine. */
  const asPerson = { "sec-fetch-site": "same-origin", origin: url, "content-type": "application/json" }
  const ask = async (route: string, body?: Schema.Json): Promise<string> => {
    const answer = await fetch(
      `${url}${route}`,
      body === undefined ? { headers: asPerson } : { headers: asPerson, method: "POST", body: JSON.stringify(body) }
    )
    const text = await answer.text()
    if (!answer.ok) throw new Error(`${route} answered ${answer.status}: ${text}`)
    return text
  }
  return {
    url,
    /** A key for a fresh profile, so no earlier approval or saved rule applies to it. */
    newApp: async (name: string): Promise<string> => {
      const { profiles } = Schema.decodeUnknownSync(Profiles)(await ask("/v1/profiles"))
      const usual = profiles.find(({ profile }) => profile.name === "local-agent")
      if (usual === undefined) throw new Error("the sandbox has no local-agent profile")
      const { id } = Schema.decodeUnknownSync(Created)(
        await ask("/v1/profiles", {
          name: `${name} ${crypto.randomUUID().slice(0, 8)}`,
          copyFrom: usual.profile.id
        })
      )
      return Schema.decodeUnknownSync(Key)(await ask(`/v1/profiles/${id}/keys`, { name })).secret
    },
    waiting: async (): Promise<ReadonlyArray<Held>> => {
      return Schema.decodeUnknownSync(Waiting)(await ask("/v1/approvals?status=pending")).approvals
    },
    decide: async (verdict: "approve" | "deny", calls: ReadonlyArray<Held>, remember = false): Promise<void> => {
      if (calls.length === 0) return
      await ask("/v1/approvals/decide", { verdict, ids: calls.map(({ id }) => id), remember })
    }
  }
}
