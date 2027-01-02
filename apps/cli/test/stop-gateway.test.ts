import { describe, expect, it } from "@effect/vitest"
import path from "node:path"
import { chmod, mkdir } from "node:fs/promises"
import { gatewayConfigPath, readGatewayConfig } from "@integragents/client"
import { CredentialIdentity, ProfileId, whenPresent } from "@integragents/contracts"
import { Effect, FileSystem, Layer, Schema } from "effect"
import * as BunServices from "@effect/platform-bun/BunServices"
import { FetchHttpClient, HttpClient } from "effect/http"
import { serviceLabel, startArguments } from "../src/service-descriptors.ts"
import { stopGateway } from "../src/service.ts"
import { freePort, temporaryDirectory, testServices } from "./fixtures.ts"
import { entryPoints, runCli } from "./stub-gateway.ts"

const services = Layer.mergeAll(testServices, FetchHttpClient.layer, BunServices.layer)

/**
 * `stopGateway` reads the home directory from the environment, so each test
 * points it at its own and puts the previous value back afterwards.
 */
const temporaryHome = Effect.fnUntraced(function* () {
  const directory = yield* temporaryDirectory("integrations-stop-")
  const previous = process.env["INTEGRATIONS_HOME"]
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (previous === undefined) delete process.env["INTEGRATIONS_HOME"]
      else process.env["INTEGRATIONS_HOME"] = previous
    })
  )
  process.env["INTEGRATIONS_HOME"] = directory
  return directory
})

const writeConfig = Effect.fnUntraced(function* (
  home: string,
  config: { readonly port: number; readonly pid?: number }
) {
  const fs = yield* FileSystem.FileSystem
  yield* Effect.orDie(
    fs.writeFileString(
      gatewayConfigPath(home),
      JSON.stringify({
        port: config.port,
        url: `http://127.0.0.1:${config.port}`,
        apiKey: "igk_test",
        ...whenPresent("pid", config.pid)
      })
    )
  )
})

const identity = Schema.encodeSync(CredentialIdentity)({
  profile: { id: ProfileId.make("prof_1"), name: "Default" },
  credential: { kind: "key", name: "local" },
  subject: null
})

/** A process holding a port, answering every request with this body, that is not this home's gateway. */
const impostor = (home: string, body: string, args: ReadonlyArray<string> = []) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const script = path.join(home, "impostor.ts")
      await Bun.write(
        script,
        `const listener = Bun.serve({ port: 0, fetch: () => new Response(${JSON.stringify(body)}) })\n` +
          `console.log(listener.port)\n`
      )
      const child = Bun.spawn([process.execPath, script, ...args], { stdout: "pipe", stderr: "ignore" })
      const reader = child.stdout.getReader()
      const { value } = await reader.read()
      reader.releaseLock()
      return { port: Number(new TextDecoder().decode(value).trim()), pid: child.pid, child }
    }),
    ({ child }) => Effect.sync(() => child.kill("SIGKILL"))
  )

/** A gateway serving from this home. Its environment is passed on, since a spawned process does not see changes to `process.env`. */
const servingGateway = (home: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const child = Bun.spawn([process.execPath, ...entryPoints.i, ...startArguments, "--port", "0"], {
        stdout: "pipe",
        stderr: "ignore",
        env: { ...process.env, INTEGRATIONS_HOME: home }
      })
      const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
      let output = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) throw new Error(`the gateway exited before listening: ${output}`)
        output += value
        const url = /listening at (\S+)/.exec(output)?.[1]
        if (url !== undefined) return { url, pid: child.pid, child }
      }
    }),
    ({ child }) => Effect.sync(() => child.kill("SIGKILL"))
  )

describe("stopGateway", () => {
  it.live("reports nothing to stop when the recorded port is closed", () =>
    Effect.gen(function* () {
      const home = yield* temporaryHome()
      yield* writeConfig(home, { port: yield* freePort })

      expect(yield* stopGateway()).toBeUndefined()
    }).pipe(Effect.provide(services))
  )

  it.live("refuses to signal a process whose command line is not a gateway", () =>
    Effect.gen(function* () {
      const home = yield* temporaryHome()
      const other = yield* impostor(home, JSON.stringify(identity))
      yield* writeConfig(home, { port: other.port, pid: other.pid })

      const outcome = yield* Effect.result(stopGateway())

      expect(outcome._tag).toBe("Failure")
      expect(outcome._tag === "Failure" ? outcome.failure.message : "").toContain(`Refusing to stop pid ${other.pid}`)
      expect((yield* HttpClient.get(`http://127.0.0.1:${other.port}`)).status).toBe(200)
    }).pipe(Effect.provide(services))
  )

  it.live("refuses to signal another program that took the port of a gateway that is gone", () =>
    Effect.gen(function* () {
      const home = yield* temporaryHome()
      const other = yield* impostor(home, "ok", startArguments)
      yield* writeConfig(home, { port: other.port })

      const outcome = yield* Effect.result(stopGateway())

      expect(outcome._tag === "Failure" ? outcome.failure.message : outcome._tag).toContain("Refusing to stop")
      expect((yield* HttpClient.get(`http://127.0.0.1:${other.port}`)).status).toBe(200)
    }).pipe(Effect.provide(services))
  )

  it.live("stops the gateway this home started", () =>
    Effect.gen(function* () {
      const home = yield* temporaryHome()
      const gateway = yield* servingGateway(home)

      expect(yield* stopGateway()).toEqual({ pid: gateway.pid, url: gateway.url, forced: false })
    }).pipe(Effect.provide(services))
  )
})

/** A `systemctl` that notes how it was called and starts the unit's program on `restart`; the real one is not on the PATH. */
const fakeServiceManager = (home: string) =>
  Effect.promise(async () => {
    const programs = path.join(home, "bin")
    const calls = path.join(home, "calls.log")
    await mkdir(programs)
    await Bun.write(
      path.join(programs, "systemctl"),
      `#!/bin/sh
echo "$2" >> ${calls}
if [ "$2" = restart ]; then
  while read -r line; do
    case "$line" in ExecStart=*) ${Bun.which("setsid")} \${line#ExecStart=} >${home}/unit.log 2>&1 & ;; esac
  done < ${home}/.config/systemd/user/${serviceLabel}.service
  until [ -s ${home}/unit.log ]; do ${Bun.which("sleep")} 0.05; done
fi
`
    )
    await Bun.write(path.join(programs, "loginctl"), "#!/bin/sh\n")
    await chmod(path.join(programs, "systemctl"), 0o755)
    await chmod(path.join(programs, "loginctl"), 0o755)
    return { programs, calls: () => Bun.file(calls).text(), log: () => Bun.file(path.join(home, "unit.log")).text() }
  })

describe.runIf(process.platform === "linux")("i gateway install", () => {
  it.live(
    "takes over the port from the gateway this home already runs",
    () =>
      Effect.gen(function* () {
        const home = yield* temporaryHome()
        const manager = yield* fakeServiceManager(home)
        const before = yield* servingGateway(home)
        const port = new URL(before.url).port
        yield* Effect.addFinalizer(() => Effect.ignore(stopGateway()))

        const installed = yield* runCli("i", ["gateway", "install", "--port", port], before.url, {
          home,
          environment: { HOME: home, PATH: manager.programs }
        })

        const log = yield* Effect.promise(manager.log)
        expect(installed.exitCode, `${installed.stderr}\n${log}`).toBe(0)
        const config = yield* Effect.promise(() => readGatewayConfig(home))
        expect(config?.url).toBe(before.url)
        expect(config?.pid).not.toBe(before.pid)
        const calls = yield* Effect.promise(manager.calls)
        expect(
          calls
            .trim()
            .split("\n")
            .filter((call) => call === "restart")
        ).toHaveLength(1)
      }).pipe(Effect.provide(services)),
    40_000
  )
})
