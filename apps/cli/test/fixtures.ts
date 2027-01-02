import path from "node:path"
import { Effect, Schema } from "effect"

export { freePort, temporaryDirectory, testServices } from "@integragents/contracts/test-fixtures"

export const repoRoot = path.resolve(import.meta.dirname, "../../..")
export const cli = path.join(repoRoot, "apps", "cli", "src", "main.ts")

/** Runs a program with Bun to its end. */
export const spawned = (
  command: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>
) =>
  Effect.promise(async () => {
    const subprocess = Bun.spawn({ cmd: [process.execPath, ...command], cwd, stdout: "pipe", stderr: "pipe", env })
    const [exitCode, stdout, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text()
    ])
    return { exitCode, stdout, stderr }
  })

export const run = (args: ReadonlyArray<string>, environment: Readonly<Record<string, string | undefined>>) =>
  spawned(["run", cli, ...args], repoRoot, environment)

const Profiles = Schema.Struct({
  profiles: Schema.Array(Schema.Struct({ profile: Schema.Struct({ id: Schema.String, name: Schema.String }) }))
})
const IssuedKey = Schema.Struct({ secret: Schema.String })

/** What the gateway takes for a request of its own dashboard, opened on this machine. */
export const asDashboard = (url: string) => ({
  "sec-fetch-site": "same-origin",
  origin: url,
  "content-type": "application/json"
})

/** A key a person made in the dashboard for the gateway's own administrator profile. */
export const administratorKey = (url: string) =>
  Effect.promise(async () => {
    const headers = asDashboard(url)
    const listed = await fetch(`${url}/v1/profiles`, { headers })
    const { profiles } = Schema.decodeUnknownSync(Profiles)(await listed.json())
    const administrator = profiles.find(({ profile }) => profile.name === "local")
    const issued = await fetch(`${url}/v1/profiles/${administrator?.profile.id ?? ""}/keys`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Administrator" })
    })
    return Schema.decodeUnknownSync(IssuedKey)(await issued.json()).secret
  })
