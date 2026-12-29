import path from "node:path"
import { Effect } from "effect"

export { freePort, temporaryDirectory, testServices } from "@integragents/contracts/test-fixtures"

export const repoRoot = path.resolve(import.meta.dirname, "../../..")
export const agentCli = path.join(repoRoot, "apps", "cli", "src", "agent.ts")
export const operatorCli = path.join(repoRoot, "apps", "cli", "src", "main.ts")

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

export const run = (
  cli: string,
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>
) => spawned(["run", cli, ...args], repoRoot, environment)
