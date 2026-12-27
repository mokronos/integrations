/**
 * Runs every task in every mode with Claude Code and keeps the session transcripts.
 *
 *   bun run bench/run.ts --out <dir> --gateway-home <sandbox home> [--task github-month] [--mode gateway] [--runs 3] [--concurrency 6] [--model claude-sonnet-5-5]
 *
 * GitHub allows 30 searches a minute, so run github-month with --concurrency 1.
 * --crowd connects the servers of every task at once, as a real setup would have.
 * --fjel-url and --fjel-cli point at another build of fjel, see variants.ts.
 * --checkout <dir> takes the `i` CLI and its skill from another checkout, to compare versions.
 *
 * Needs `gh` logged in, `psql`, `kubectl`, `tmux`, `bwrap`, `dist/fjel` (bun run build), `bun run mcp`, `bench/services.ts`, and a sandbox gateway
 * with the servers connected as `github`, `postgres`, `kubernetes` and `fjel`.
 */
import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { cluster, postgresUrl, serverUrls } from "./endpoints.ts"
import {
  baseEnv,
  gatewayIn,
  headless,
  installAgent,
  installed,
  interactive,
  privateTmp,
  transcriptOf,
  usedCodeMode,
  type Session
} from "./session.ts"
import { Mode, promptFor, TaskId, tasks } from "./tasks.ts"

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    "gateway-home": { type: "string" },
    runs: { type: "string", default: "3" },
    task: { type: "string", multiple: true, default: [...TaskId.literals] },
    mode: { type: "string", multiple: true, default: [...Mode.literals] },
    concurrency: { type: "string", default: "6" },
    model: { type: "string", default: "claude-sonnet-5-5" },
    claude: { type: "string", default: Bun.which("claude") ?? "claude" },
    checkout: { type: "string", default: path.resolve(import.meta.dirname, "../../..") },
    crowd: { type: "boolean", default: false },
    "fjel-cli": { type: "string", default: path.resolve(import.meta.dirname, "../dist/fjel") },
    "fjel-url": { type: "string", default: "http://127.0.0.1:47920/mcp" }
  }
})
if (values.out === undefined || values["gateway-home"] === undefined)
  throw new Error("--out and --gateway-home are required")

const out = path.resolve(values.out)
const gatewayHome = values["gateway-home"]
const checkout = path.resolve(values.checkout)
const token = Bun.spawnSync(["gh", "auth", "token"]).stdout.toString().trim()
const servers = {
  github: {
    type: "http",
    url: "https://api.githubcopilot.com/mcp/readonly",
    headers: { Authorization: "Bearer ${GITHUB_TOKEN}" }
  },
  postgres: { type: "http", url: serverUrls.postgres },
  kubernetes: { type: "http", url: serverUrls.kubernetes },
  fjel: { type: "http", url: values["fjel-url"] }
} as const

const gateway = gatewayIn(gatewayHome)
const gatewayServer = {
  type: "http",
  url: `${gateway.url}/mcp`,
  headers: { Authorization: "Bearer ${INTEGRATIONS_KEY}" }
} as const

/** Which MCP server a mode gives the agent: the tool's own, the gateway, or none. */
const serverOf = {
  native: "tool",
  search: "tool",
  cli: undefined,
  code: "tool",
  gateway: undefined,
  "gateway-search": "gateway",
  "gateway-code": "gateway"
} as const satisfies Record<Mode, "tool" | "gateway" | undefined>

const inCodeMode = (mode: Mode): boolean => mode === "code" || mode === "gateway-code"

interface Job {
  readonly id: string
  readonly task: TaskId
  readonly mode: Mode
}

const prepare = (job: Job): Session => {
  const { tool } = tasks[job.task]
  const directory = path.join(out, "work", job.id)
  const bin = path.join(directory, ".bin")
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(bin, { recursive: true })
  const server = serverOf[job.mode]
  const mcpServers =
    server === undefined
      ? {}
      : server === "gateway"
        ? { integrations: gatewayServer }
        : Object.fromEntries(
            Object.entries(servers)
              .filter(([name]) => values.crowd || name === tool)
              .map(([name, connected]) => [name, { ...connected, alwaysLoad: job.mode === "native" }])
          )
  const config = path.join(directory, ".mcp-bench.json")
  writeFileSync(config, JSON.stringify({ mcpServers }))
  if (job.mode === "cli" && tool === "fjel") symlinkSync(path.resolve(values["fjel-cli"]), path.join(bin, "fjel"))
  if (job.mode === "gateway") installAgent(checkout, directory, bin)
  const env = new Map([...baseEnv(bin), ["FJEL_DB", path.join(directory, ".fjel.sqlite")]])
  if (server === "tool" && (values.crowd || tool === "github")) env.set("GITHUB_TOKEN", token)
  if (server === "gateway") env.set("INTEGRATIONS_KEY", gateway.apiKey)
  if (job.mode === "cli" && tool === "postgres") {
    const { hostname, port, username, password, pathname } = new URL(postgresUrl)
    for (const [name, value] of Object.entries({
      PGHOST: hostname,
      PGPORT: port,
      PGUSER: username,
      PGPASSWORD: password,
      PGDATABASE: pathname.slice(1)
    })) {
      env.set(name, value)
    }
  }
  if (job.mode === "cli" && tool === "kubernetes") {
    const kubeconfig = path.join(directory, ".kubeconfig")
    const configure = (...rest: ReadonlyArray<string>) =>
      Bun.spawnSync(["kubectl", "config", "--kubeconfig", kubeconfig, ...rest])
    configure("set-cluster", "company", `--server=${cluster}`)
    configure("set-context", "company", "--cluster=company")
    configure("use-context", "company")
    copyFileSync(installed("kubectl"), path.join(bin, "kubectl"))
    env.set("KUBECONFIG", kubeconfig)
  }
  if (job.mode === "gateway") env.set("INTEGRATIONS_HOME", gatewayHome)
  if (inCodeMode(job.mode)) env.set("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE", "1")
  const session = crypto.randomUUID()
  const args = [
    `--model=${values.model}`,
    `--session-id=${session}`,
    "--strict-mcp-config",
    `--mcp-config=${config}`,
    "--setting-sources=project",
    `--allowedTools=Bash,Read,Write,Skill,mcp__${server === "gateway" ? "integrations" : tool}__*`
  ]
  return {
    directory,
    env: Object.fromEntries(env),
    command: [...privateTmp(directory, [checkout, gatewayHome]), values.claude, ...args],
    transcript: transcriptOf(directory, session),
    prompt: promptFor(tasks[job.task], job.mode)
  }
}

const queue = Array.from({ length: Number(values.runs) }, (_, run) =>
  TaskId.literals
    .filter((task) => values.task.includes(task))
    .flatMap((task) =>
      Mode.literals
        .filter((mode) => values.mode.includes(mode))
        .map((mode): Job => ({ id: `${task}.${mode}.${run + 1}`, task, mode }))
    )
)
  .flat()
  .filter((job) => !existsSync(path.join(out, `${job.id}.jsonl`)))

const runJob = async ({ id, mode }: Job, session: Session): Promise<void> => {
  await (inCodeMode(mode) ? interactive(id, session) : headless(session))
  if (inCodeMode(mode) && !usedCodeMode(session.transcript)) throw new Error("Code Mode was off")
  copyFileSync(session.transcript, path.join(out, `${id}.jsonl`))
}

const worker = async (): Promise<void> => {
  for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
    const failure = await runJob(job, prepare(job)).then(
      () => undefined,
      (cause: Error) => cause
    )
    console.log(`${job.id} ${failure === undefined ? "done" : `failed: ${failure.message}`}, ${queue.length} left`)
  }
}

mkdirSync(out, { recursive: true })
await Promise.all(Array.from({ length: Number(values.concurrency) }, worker))
