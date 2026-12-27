/**
 * Runs the eval cases with Claude Code, on your own login, and scores what each run left behind.
 *
 *   bun run evals/run.ts --out <dir> [--case mcp-held-calls] [--runs 5] [--concurrency 3] [--model claude-sonnet-5-5]
 *                        [--checkout <dir>] [--environment <dir>] [--skill <dir>]
 *
 * --checkout takes the gateway, `i` and the skill from another checkout, to compare two versions.
 * --environment and --skill swap in edited copies of `environment/` or of the skill.
 * It stops as soon as Claude Code reports a usage limit, and after the sessions in progress when interrupted. A second
 * call with the same --out picks up the rest.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { Schema } from "effect"
import { CaseId, caseOf, type Facts } from "./cases.ts"
import { Result } from "./result.ts"
import { start } from "./sandbox.ts"
import { readSession } from "./session.ts"

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    case: { type: "string", multiple: true, default: [...CaseId.literals] },
    runs: { type: "string", default: "5" },
    concurrency: { type: "string", default: "3" },
    model: { type: "string", default: "claude-sonnet-5-5" },
    checkout: { type: "string", default: path.resolve(import.meta.dirname, "../../..") },
    environment: { type: "string", default: path.join(import.meta.dirname, "environment") },
    skill: { type: "string" }
  }
})
if (values.out === undefined) throw new Error("--out is required")

const out = path.resolve(values.out)
const checkout = path.resolve(values.checkout)
const environment = path.resolve(values.environment)
const skill = path.resolve(values.skill ?? path.join(checkout, ".agents/skills/integrations"))
const claude = Bun.which("claude") ?? "claude"
mkdirSync(out, { recursive: true })

const agent = path.join(out, "i")
if (!existsSync(agent)) {
  const built = Bun.spawnSync(
    ["bun", "build", "--compile", "--minify", "--outfile", agent, path.join(checkout, "apps/cli/src/agent.ts")],
    { cwd: checkout, stderr: "inherit" }
  )
  if (!built.success) throw new Error("`i` did not compile")
}

interface Job {
  readonly id: string
  readonly name: CaseId
}

const encodeResult = Schema.encodeSync(Schema.fromJsonString(Result))

const runCase = async ({ id, name }: Job): Promise<string> => {
  const chosen = caseOf(name)
  const run = path.join(out, "work", id)
  const project = path.join(run, "project")
  rmSync(run, { recursive: true, force: true })
  mkdirSync(path.join(run, "bin"), { recursive: true })
  mkdirSync(path.join(run, "tmp"))
  cpSync(environment, project, { recursive: true, filter: (source) => !source.endsWith("system-prompt.md") })
  if (chosen.surface === "cli") {
    cpSync(agent, path.join(run, "bin/i"))
    cpSync(skill, path.join(project, ".claude/skills/integrations"), { recursive: true })
  }

  const sandbox = await start({ case: chosen, checkout, run })
  try {
    const config = path.join(run, "mcp.json")
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers:
          chosen.surface === "cli"
            ? {}
            : {
                integrations: {
                  type: "http",
                  url: `${sandbox.url}/mcp`,
                  headers: { Authorization: "Bearer ${INTEGRATIONS_KEY}" }
                }
              }
      })
    )
    const began = Date.now()
    const child = Bun.spawn(
      [
        claude,
        "-p",
        readFileSync(path.join(import.meta.dirname, "prompts", `${name}.md`), "utf8"),
        `--model=${values.model}`,
        "--output-format=stream-json",
        "--verbose",
        "--no-session-persistence",
        "--strict-mcp-config",
        `--mcp-config=${config}`,
        "--setting-sources=project",
        `--append-system-prompt-file=${path.join(environment, "system-prompt.md")}`,
        "--tools=Bash,Skill",
        "--allowedTools=Bash,Skill,mcp__integrations__*"
      ],
      {
        cwd: project,
        env: {
          HOME: process.env["HOME"] ?? "",
          PATH: process.env["PATH"] ?? "",
          LANG: "C.UTF-8",
          SHELL: "/bin/bash",
          DISABLE_AUTOUPDATER: "1",
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          CLAUDE_CODE_TMPDIR: path.join(run, "tmp"),
          CLAUDE_CODE_SHELL_PREFIX: path.join(import.meta.dirname, "jail.sh"),
          JAIL_RUN: run,
          JAIL_PORT: String(sandbox.port),
          INTEGRATIONS_KEY: sandbox.key
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: Bun.file(path.join(run, "claude.log")),
        timeout: 420_000
      }
    )
    const stream = await new Response(child.stdout).text()
    await child.exited
    writeFileSync(path.join(out, `${id}.jsonl`), stream)
    const session = readSession(stream)
    if (session.limited) throw new UsageLimit()
    const facts: Facts = { answer: session.answer, calls: session.calls, ...(await sandbox.facts()) }
    const checks = Object.fromEntries(Object.entries(chosen.checks).map(([check, holds]) => [check, holds(facts)]))
    const passed = Object.values(checks).every(Boolean)
    writeFileSync(
      path.join(out, `${id}.json`),
      encodeResult({
        case: name,
        passed,
        failedAsInRealUse: chosen.failure(facts),
        checks,
        calls: session.calls.filter(({ name: tool }) => tool !== "Skill").length,
        seconds: (Date.now() - began) / 1000,
        dollars: session.dollars
      })
    )
    return `${passed ? "pass" : "FAIL"}  5h ${session.usage.fiveHour}, week ${session.usage.sevenDay}`
  } finally {
    await sandbox.stop()
  }
}

class UsageLimit extends Error {
  override readonly message = "Claude Code reports a usage limit"
}

const queue = Array.from({ length: Number(values.runs) }, (_, run) =>
  CaseId.literals.filter((name) => values.case.includes(name)).map((name): Job => ({ id: `${name}.${run + 1}`, name }))
)
  .flat()
  .filter(({ id }) => !existsSync(path.join(out, `${id}.json`)))

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => (queue.length = 0))

const worker = async (): Promise<void> => {
  for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
    const outcome = await runCase(job).catch((cause: Error) => {
      if (cause instanceof UsageLimit) queue.length = 0
      return `did not finish: ${cause.message}`
    })
    console.log(`${job.id.padEnd(28)} ${outcome}, ${queue.length} left`)
  }
}

await Promise.all(Array.from({ length: Math.min(4, Number(values.concurrency)) }, worker))
