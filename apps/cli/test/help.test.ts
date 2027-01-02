import { describe, expect, test } from "@effect/vitest"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { run } from "./fixtures.ts"

const home = mkdtempSync(path.join(tmpdir(), "integrations-help-"))
const environment = { ...process.env, INTEGRATIONS_HOME: home, NO_COLOR: "1" }

const help = (args: ReadonlyArray<string>) => Effect.runPromise(run([...args, "--help"], environment))
const hasCommand = (help: string, command: string): boolean => {
  const subcommands = help.split("SUBCOMMANDS\n")[1] ?? ""
  return subcommands.split("\n").some((line) => {
    const name = line.trim().split(/\s+/)[0]
    return name === command || name?.split(",")[0] === command
  })
}

describe("i --help", () => {
  test("keeps running and administering a gateway in one group beside the commands agents use", async () => {
    const [top, gateway] = await Promise.all([help([]), help(["gateway"])])

    expect(top.exitCode, top.stderr).toBe(0)
    for (const command of ["discover", "tools", "schema", "connect", "execute", "login", "gateway"]) {
      expect(hasCommand(top.stdout, command), command).toBe(true)
    }
    for (const command of ["start", "install", "profiles", "key", "approvals", "audit", "maintenance"]) {
      expect(hasCommand(top.stdout, command), command).toBe(false)
      expect(hasCommand(gateway.stdout, command), command).toBe(true)
    }
  }, 30_000)

  test("every listing command windows with --limit and --offset", async () => {
    const commands = [
      ...["integrations", "tools", "connections"].map((command) => [command]),
      ...["profiles", "profile-tools", "keys", "audit", "approvals"].map((command) => ["gateway", command])
    ]
    for (const shown of await Promise.all(commands.map(help))) {
      expect(shown.exitCode).toBe(0)
      expect(shown.stdout).toContain("--limit")
      expect(shown.stdout).toContain("--offset")
      expect(shown.stdout).toContain("--verbose")
    }
  }, 30_000)

  test("reports a missing integrations service instead of failing obscurely", async () => {
    const result = await Effect.runPromise(run(["integrations"], environment))

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("No integrations gateway configured")
  })
})
