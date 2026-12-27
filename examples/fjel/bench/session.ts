/** Starts Claude Code sessions for the benchmarks, each with its own folder, /tmp and environment. */
import { cpSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

export interface Session {
  readonly directory: string
  readonly env: Record<string, string>
  readonly command: ReadonlyArray<string>
  readonly transcript: string
  readonly prompt: string
}

export const installed = (name: string): string => {
  const found = Bun.which(name)
  if (found === null) throw new Error(`${name} is not installed`)
  return found
}

/** Runs keep scratch files under the same obvious names, so each gets a /tmp of its own. */
export const privateTmp = (directory: string, visible: ReadonlyArray<string>): ReadonlyArray<string> =>
  [installed("bwrap"), "--dev-bind", "/", "/", "--tmpfs", "/tmp"].concat(
    [directory, ...visible].flatMap((shown) => ["--bind", shown, shown]),
    "--chdir",
    directory
  )

export const baseEnv = (bin: string): ReadonlyArray<readonly [string, string]> => [
  ["HOME", homedir()],
  ["USER", process.env["USER"] ?? ""],
  ["PATH", `${bin}:/usr/local/bin:/usr/bin:/bin`],
  ["LANG", "C.UTF-8"],
  ["TERM", "xterm-256color"],
  ["SHELL", "/bin/bash"],
  ["DISABLE_AUTOUPDATER", "1"],
  ["ENABLE_TOOL_SEARCH", "true"]
]

export const transcriptOf = (directory: string, session: string): string =>
  path.join(homedir(), ".claude/projects", directory.replaceAll(/[^a-zA-Z0-9]/g, "-"), `${session}.jsonl`)

export const usedCodeMode = (transcript: string): boolean => readFileSync(transcript, "utf8").includes('"name":"REPL"')

const GatewayFile = Schema.fromJsonString(Schema.Struct({ url: Schema.String, apiKey: Schema.String }))

export const gatewayIn = (home: string): typeof GatewayFile.Type =>
  Schema.decodeUnknownSync(GatewayFile)(readFileSync(path.join(home, "gateway.json"), "utf8"))

/** Puts `i` and its skill from a checkout where the session finds them. */
export const installAgent = (checkout: string, directory: string, bin: string): void => {
  const agent = path.join(checkout, "apps/cli/dist/i")
  if (!existsSync(agent)) throw new Error(`${agent} is missing: run \`bun run install:local\` in ${checkout}`)
  symlinkSync(agent, path.join(bin, "i"))
  cpSync(path.join(checkout, ".agents/skills/integrations"), path.join(directory, ".claude/skills/integrations"), {
    recursive: true
  })
}

export const until = async (what: string, seconds: number, holds: () => boolean): Promise<void> => {
  const deadline = Date.now() + seconds * 1000
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(500)
  }
}

export const headless = async ({ directory, env, command, prompt }: Session): Promise<void> => {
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

/** Code Mode and permission prompts only exist in an interactive session, so it gets a terminal of its own. */
export const interactive = async (
  id: string,
  { directory, env, command, prompt, transcript }: Session
): Promise<void> => {
  const tmux = (...action: ReadonlyArray<string>): string =>
    Bun.spawnSync(["tmux", "-L", "fjel-bench", ...action]).stdout.toString()
  const name = `${id.replaceAll(".", "-")}-${crypto.randomUUID().slice(0, 8)}`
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
    const ready = () => /shift\+tab to cycle|\? for shortcuts/.test(screen())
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
  } finally {
    tmux("kill-session", "-t", name)
  }
}
