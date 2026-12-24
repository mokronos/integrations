/**
 * Runs every task in every mode with Claude Code and keeps the session transcripts.
 *
 *   bun run bench/run.ts --out <dir> --gateway-home <sandbox home> [--task github-month] [--mode gateway] [--runs 3] [--concurrency 6] [--model claude-sonnet-5-5]
 *
 * GitHub allows 30 searches a minute, so run github-month with --concurrency 1.
 * --checkout <dir> takes the `i` CLI and its skill from another checkout, to compare versions.
 *
 * Needs `gh` logged in, `psql`, `kubectl`, `tmux`, `bwrap`, `dist/fjel` (bun run build), `bun run mcp`, `bench/services.ts`, and a sandbox gateway
 * with the servers connected as `github`, `postgres`, `kubernetes` and `fjel`.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Schema } from "effect"
import { cluster, postgresUrl, serverUrls } from "./endpoints.ts"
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
    "fjel-url": { type: "string", default: "http://127.0.0.1:47920/mcp" }
  }
})
if (values.out === undefined || values["gateway-home"] === undefined)
  throw new Error("--out and --gateway-home are required")

const out = path.resolve(values.out)
const gatewayHome = values["gateway-home"]
const example = path.resolve(import.meta.dirname, "..")
const checkout = path.resolve(values.checkout)
const skill = path.join(checkout, ".agents/skills/integrations")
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

const gateway = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String, apiKey: Schema.String }))
)(readFileSync(path.join(gatewayHome, "gateway.json"), "utf8"))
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

const installed = (name: string): string => {
  const found = Bun.which(name)
  if (found === null) throw new Error(`${name} is not installed`)
  return found
}

/** Runs keep scratch files under the same obvious names, so each gets a /tmp of its own. */
const privateTmp = (directory: string): ReadonlyArray<string> =>
  [installed("bwrap"), "--dev-bind", "/", "/", "--tmpfs", "/tmp"].concat(
    [directory, checkout, gatewayHome].flatMap((visible) => ["--bind", visible, visible]),
    "--chdir",
    directory
  )

interface Job {
  readonly id: string
  readonly task: TaskId
  readonly mode: Mode
}

const prepare = (job: Job) => {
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
        : { [tool]: { ...servers[tool], alwaysLoad: job.mode === "native" } }
  const config = path.join(directory, ".mcp-bench.json")
  writeFileSync(config, JSON.stringify({ mcpServers }))
  if (job.mode === "cli" && tool === "fjel") symlinkSync(path.join(example, "dist/fjel"), path.join(bin, "fjel"))
  if (job.mode === "gateway") {
    const agent = path.join(checkout, "apps/cli/dist/i")
    if (!existsSync(agent)) throw new Error(`${agent} is missing: run \`bun run install:local\` in ${checkout}`)
    symlinkSync(agent, path.join(bin, "i"))
    cpSync(skill, path.join(directory, ".claude/skills/integrations"), { recursive: true })
  }
  const env = new Map([
    ["HOME", homedir()],
    ["USER", process.env["USER"] ?? ""],
    ["PATH", `${bin}:/usr/local/bin:/usr/bin:/bin`],
    ["LANG", "C.UTF-8"],
    ["TERM", "xterm-256color"],
    ["SHELL", "/bin/bash"],
    ["DISABLE_AUTOUPDATER", "1"],
    ["ENABLE_TOOL_SEARCH", "true"],
    ["FJEL_DB", path.join(directory, ".fjel.sqlite")]
  ])
  if (server === "tool" && tool === "github") env.set("GITHUB_TOKEN", token)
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
  const transcript = path.join(
    homedir(),
    ".claude/projects",
    directory.replaceAll(/[^a-zA-Z0-9]/g, "-"),
    `${session}.jsonl`
  )
  return {
    directory,
    env: Object.fromEntries(env),
    command: [...privateTmp(directory), values.claude, ...args],
    transcript,
    prompt: promptFor(tasks[job.task], job.mode)
  }
}

type Prepared = ReturnType<typeof prepare>

const until = async (what: string, seconds: number, holds: () => boolean): Promise<void> => {
  const deadline = Date.now() + seconds * 1000
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(500)
  }
}

const headless = async ({ directory, env, command, prompt }: Prepared): Promise<void> => {
  const child = Bun.spawn([...command, "-p", prompt], {
    cwd: directory,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    timeout: 600_000
  })
  await child.exited
}

/** Code Mode only runs in an interactive session, so it gets a terminal of its own. */
const interactive = async (job: Job, { directory, env, command, prompt, transcript }: Prepared): Promise<void> => {
  const tmux = (...action: ReadonlyArray<string>): string =>
    Bun.spawnSync(["tmux", "-L", "fjel-bench", ...action]).stdout.toString()
  const name = job.id.replaceAll(".", "-")
  const screen = () => tmux("capture-pane", "-p", "-t", name)
  const launcher = path.join(directory, ".launch.json")
  writeFileSync(launcher, JSON.stringify({ command, env }), { mode: 0o600 })
  const start =
    `const { command, env } = await Bun.file(${JSON.stringify(launcher)}).json();` +
    `Bun.spawnSync(command, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" })`
  tmux(
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    name,
    "-x",
    "180",
    "-y",
    "50",
    "-c",
    directory,
    installed("bun"),
    "-e",
    start
  )
  try {
    const ready = () => /shift\+tab to cycle/.test(screen())
    await until("Claude Code to start", 60, () => ready() || screen().includes("trust this folder"))
    if (!ready()) {
      await Bun.sleep(1000)
      tmux("send-keys", "-t", name, "Down")
      await until("the trust choice", 10, () => screen().includes("❯ Yes"))
      tmux("send-keys", "-t", name, "Enter")
    }
    await until("the prompt", 60, ready)
    rmSync(launcher)
    await Bun.sleep(2000)
    tmux("send-keys", "-t", name, "-l", prompt)
    await Bun.sleep(1000)
    tmux("send-keys", "-t", name, "Enter")
    await until(
      "the answer",
      600,
      () => existsSync(transcript) && readFileSync(transcript, "utf8").includes('"stop_reason":"end_turn"')
    )
    await Bun.sleep(1000)
    if (!readFileSync(transcript, "utf8").includes('"name":"REPL"')) throw new Error("Code Mode was off")
  } finally {
    tmux("kill-session", "-t", name)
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

const worker = async (): Promise<void> => {
  for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
    const { id, mode } = job
    const prepared = prepare(job)
    const failure = await (inCodeMode(mode) ? interactive(job, prepared) : headless(prepared)).then(
      () => copyFileSync(prepared.transcript, path.join(out, `${id}.jsonl`)),
      (cause: Error) => cause
    )
    console.log(`${id} ${failure === undefined ? "done" : `failed: ${failure.message}`}, ${queue.length} left`)
  }
}

mkdirSync(out, { recursive: true })
await Promise.all(Array.from({ length: Number(values.concurrency) }, worker))
