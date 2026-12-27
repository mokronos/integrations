import path from "node:path"
import { Effect } from "effect"
import { temporaryDirectory } from "./fixtures.ts"

const sources = path.resolve(import.meta.dirname, "../src")

export const entryPoints = {
  i: [path.join(sources, "agent.ts")],
  ii: [path.join(sources, "main.ts")],
  standalone: [
    "--preload",
    path.join(import.meta.dirname, "embedded-web-preload.ts"),
    path.join(sources, "standalone.ts")
  ]
} as const

/** Nothing listens on the discard port, so a gateway there is unreachable. */
export const unreachableGateway = "http://127.0.0.1:9"

/** An HTTP server answering for a gateway, closed with the test's scope. */
export const stubGateway = (answer: (request: Request) => Response | Promise<Response>) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer })),
      (server) => Effect.sync(() => void server.stop(true))
    ),
    (server) => `http://127.0.0.1:${server.port}`
  )

/** Runs a CLI in an integrations home of its own, holding keys for the gateway at `url`. */
export const runCli = Effect.fnUntraced(function* (
  entry: keyof typeof entryPoints,
  args: ReadonlyArray<string>,
  url: string,
  options: { readonly home?: string; readonly environment?: Readonly<Record<string, string | undefined>> } = {}
) {
  const home = options.home ?? (yield* temporaryDirectory("integrations-cli-"))
  const result = yield* Effect.promise(async () => {
    const subprocess = Bun.spawn({
      cmd: [process.execPath, ...entryPoints[entry], ...args],
      cwd: home,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        INTEGRATIONS_HOME: home,
        INTEGRATIONS_URL: url,
        INTEGRATIONS_API_KEY: "igk_test",
        INTEGRATIONS_ADMIN_API_KEY: "igk_test",
        NO_COLOR: "1",
        ...options.environment
      }
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text()
    ])
    return { exitCode, stdout, stderr }
  })
  return { ...result, home }
})
