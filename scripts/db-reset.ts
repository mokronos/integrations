import { rm } from "node:fs/promises"
import path from "node:path"
import { integrationsHome } from "@integragents/client"
import { startLocalGateway, stopLocalGateway } from "./local-gateway.ts"

/**
 * What the gateway holds that only means something alongside its tables: the
 * database, the blobs its rows address, and the config naming an API key that
 * belongs to a client row. The master key stays, because it encrypts the data
 * rather than being any of it, and so do the logs and anything downloaded.
 */
const discardedEntries = [
  "gateway.sqlite",
  "gateway.sqlite-wal",
  "gateway.sqlite-shm",
  "blobs",
  "gateway.json"
] as const

export const usage = `Delete this machine's gateway database and start over.

Usage:
  bun run db:reset [--yes]

The gateway is stopped, its database, blobs and config are removed, and it is
started again on the port it was using, which re-runs the migrations and mints
a fresh local API key. The master key in gateway.key is kept.
`

const confirmed = async (home: string, force: boolean): Promise<boolean> => {
  if (force) return true
  if (process.stdin.isTTY !== true) {
    console.error(`error: nothing to confirm on, so ${home} was left alone; pass --yes to mean it`)
    return false
  }
  const answer = prompt(`Delete the gateway database and blobs under ${home}? [y/N]`)
  return answer !== null && /^y(es)?$/i.test(answer.trim())
}

const reset = async (argv: ReadonlyArray<string>): Promise<void> => {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage)
    return
  }
  const home = integrationsHome()
  if (!(await confirmed(home, argv.includes("--yes") || argv.includes("-y")))) {
    process.exitCode = 1
    return
  }

  const gateway = await stopLocalGateway()

  for (const entry of discardedEntries) {
    await rm(path.join(home, entry), { recursive: true, force: true })
  }
  console.log(`discarded ${discardedEntries.join(", ")} from ${home}`)

  await startLocalGateway(gateway)
}

try {
  await reset(process.argv.slice(2))
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : "reset failed"}`)
  process.exitCode = 1
}
