import path from "node:path"
import { Effect } from "effect"

export { freePort, temporaryDirectory, testServices } from "@integragents/contracts/test-fixtures"

export const repoRoot = path.resolve(import.meta.dirname, "../../..")
export const agentCli = path.join(repoRoot, "apps", "cli", "src", "agent.ts")
export const operatorCli = path.join(repoRoot, "apps", "cli", "src", "main.ts")

export const run = (
  cli: string,
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>
) =>
  Effect.promise(async () => {
    const subprocess = Bun.spawn({
      cmd: [process.execPath, "run", cli, ...args],
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      env: environment
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text()
    ])
    return { exitCode, stdout, stderr }
  })
