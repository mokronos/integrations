import { closeSync, openSync } from "node:fs"
import { mkdir, readlink, rm, writeFile } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import path from "node:path"
import { Data, Duration, Effect, Result, Schedule } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { CredentialIdentity } from "@integragents/contracts"
import { defaultGatewayPort, gatewayConfigPath, integrationsHome, readGatewayConfig } from "@integragents/client"

export class ServiceError extends Data.TaggedError("ServiceError")<{
  readonly message: string
}> {}

export {
  launchdPlist,
  serviceEnvironment,
  serviceArguments,
  serviceErrorLogPath,
  serviceLabel,
  serviceLogPath,
  systemdQuote,
  systemdUnit,
  type ServiceDescriptor,
  type SystemdUnitOptions
} from "./service-descriptors.ts"
import {
  launchdPlist,
  serviceArguments,
  serviceEnvironment,
  serviceErrorLogPath,
  serviceLabel,
  serviceLogPath,
  systemdUnit,
  type ServiceDescriptor
} from "./service-descriptors.ts"

export const serviceIsRegistered = async (): Promise<boolean> => {
  const definition =
    process.platform === "darwin"
      ? path.join(homedir(), "Library", "LaunchAgents", `${serviceLabel}.plist`)
      : path.join(homedir(), ".config", "systemd", "user", `${serviceLabel}.service`)
  return await Bun.file(definition).exists()
}

/** How much of a failed command's output to quote back. */
const outputLimit = 800

const bounded = (details: string): string =>
  details.length <= outputLimit ? details : `${details.slice(0, outputLimit)}… (+${details.length - outputLimit} chars)`

/**
 * Runs a service-manager command, failing with whatever it said if it refuses.
 * Under --verbose its output goes straight to the terminal instead.
 */
const command = Effect.fn("Service.command")(function* (
  program: string,
  arguments_: ReadonlyArray<string>,
  verbose: boolean
): Effect.fn.Return<void, ServiceError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const invocation = ChildProcess.make(program, arguments_, {
    stdout: verbose ? "inherit" : "pipe",
    stderr: verbose ? "inherit" : "pipe"
  })
  const outcome = yield* Effect.result(
    verbose
      ? Effect.map(spawner.exitCode(invocation), (code) => ({ code, output: "" }))
      : Effect.map(
          Effect.all([spawner.exitCode(invocation), spawner.string(invocation, { includeStderr: true })]),
          ([code, output]) => ({ code, output })
        )
  )
  if (Result.isFailure(outcome)) {
    return yield* new ServiceError({
      message: `${program} ${arguments_.join(" ")} could not be run: ${outcome.failure.message}`
    })
  }
  if (outcome.success.code !== 0) {
    const details = bounded(outcome.success.output.trim())
    return yield* new ServiceError({
      message: `${program} ${arguments_.join(" ")} failed${details.length === 0 ? "" : `:\n${details}`}`
    })
  }
})

const launchdTarget = (): string => `gui/${process.getuid?.() ?? userInfo().uid}`

const unsupportedPlatform = (verb: string): ServiceError =>
  new ServiceError({
    message: `ii ${verb} currently supports Linux systemd --user and macOS launchd (this is ${process.platform})`
  })

const attempt = <A>(work: () => Promise<A>): Effect.Effect<A, ServiceError> =>
  Effect.tryPromise({
    try: work,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters
    catch: (cause: unknown) => new ServiceError({ message: cause instanceof Error ? cause.message : String(cause) })
  })

const installedAndReady = Effect.fn("Service.installedAndReady")(function* (
  descriptor: ServiceDescriptor,
  previousKey: string | undefined,
  statusCommand: string
): Effect.fn.Return<ServiceDescriptor, ServiceError, ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient> {
  const ready = yield* waitUntilReady({
    home: descriptor.home,
    base: probeBase("127.0.0.1", descriptor.port),
    previousKey
  })
  if (ready) return descriptor
  return yield* new ServiceError({
    message: `${serviceLabel} was registered but did not answer within ${Duration.toSeconds(readyTimeout)}s.\nCheck: ${statusCommand}\nLog: ${serviceErrorLogPath(descriptor.home)}`
  })
})

export interface InstallOptions {
  readonly program: ReadonlyArray<string>
  readonly port?: number
  readonly verbose?: boolean
}

export const installService = Effect.fn("Service.install")(function* (
  options: InstallOptions
): Effect.fn.Return<ServiceDescriptor, ServiceError, ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient> {
  const home = integrationsHome()
  const verbose = options.verbose ?? false
  const descriptor: ServiceDescriptor = {
    program: options.program,
    home,
    port: options.port ?? defaultGatewayPort
  }
  const previousKey = yield* attempt(async () => {
    await mkdir(path.join(home, "logs"), { recursive: true })
    return await recordedKey(home)
  })
  if (process.platform === "linux") {
    yield* attempt(async () => {
      const unitDirectory = path.join(homedir(), ".config", "systemd", "user")
      await mkdir(unitDirectory, { recursive: true })
      await writeFile(
        path.join(unitDirectory, `${serviceLabel}.service`),
        systemdUnit({
          program: serviceArguments(descriptor),
          environment: serviceEnvironment(home, process.env),
          workingDirectory: home,
          stdoutPath: serviceLogPath(home),
          stderrPath: serviceErrorLogPath(home)
        }),
        { mode: 0o600 }
      )
    })
    yield* command("systemctl", ["--user", "daemon-reload"], verbose)
    yield* command("systemctl", ["--user", "enable", `${serviceLabel}.service`], verbose)
    yield* command("systemctl", ["--user", "restart", `${serviceLabel}.service`], verbose)
    // Lingering is what keeps the unit running after logout; a host that
    // refuses it still has a working gateway for this session.
    yield* Effect.ignore(command("loginctl", ["enable-linger", userInfo().username], verbose))
    return yield* installedAndReady(descriptor, previousKey, `systemctl --user status ${serviceLabel}`)
  }
  if (process.platform === "darwin") {
    const plist = path.join(homedir(), "Library", "LaunchAgents", `${serviceLabel}.plist`)
    yield* attempt(async () => {
      await mkdir(path.dirname(plist), { recursive: true })
      await writeFile(plist, launchdPlist(descriptor, serviceEnvironment(home, process.env)), { mode: 0o600 })
    })
    // Booting out an agent that was never loaded is not a failure.
    yield* Effect.ignore(command("launchctl", ["bootout", `${launchdTarget()}/${serviceLabel}`], verbose))
    yield* command("launchctl", ["bootstrap", launchdTarget(), plist], verbose)
    return yield* installedAndReady(descriptor, previousKey, `launchctl print ${launchdTarget()}/${serviceLabel}`)
  }
  return yield* unsupportedPlatform("install")
})

export const stopService = Effect.fn("Service.stop")(function* (
  verbose = false
): Effect.fn.Return<void, ServiceError, ChildProcessSpawner.ChildProcessSpawner> {
  // Stopping something already stopped is the outcome asked for either way.
  if (process.platform === "linux") {
    return yield* Effect.ignore(command("systemctl", ["--user", "stop", `${serviceLabel}.service`], verbose))
  }
  if (process.platform === "darwin") {
    return yield* Effect.ignore(command("launchctl", ["bootout", `${launchdTarget()}/${serviceLabel}`], verbose))
  }
  return yield* unsupportedPlatform("stop")
})

export const uninstallService = Effect.fn("Service.uninstall")(function* (
  verbose = false
): Effect.fn.Return<void, ServiceError, ChildProcessSpawner.ChildProcessSpawner> {
  if (process.platform === "linux") {
    yield* Effect.ignore(command("systemctl", ["--user", "disable", "--now", `${serviceLabel}.service`], verbose))
    yield* Effect.promise(() =>
      Bun.file(path.join(homedir(), ".config", "systemd", "user", `${serviceLabel}.service`))
        .delete()
        .catch(() => undefined)
    )
    return yield* command("systemctl", ["--user", "daemon-reload"], verbose)
  }
  if (process.platform === "darwin") {
    yield* Effect.ignore(command("launchctl", ["bootout", `${launchdTarget()}/${serviceLabel}`], verbose))
    return yield* Effect.promise(() =>
      Bun.file(path.join(homedir(), "Library", "LaunchAgents", `${serviceLabel}.plist`))
        .delete()
        .catch(() => undefined)
    )
  }
  return yield* unsupportedPlatform("uninstall")
})

const isStandalone = (): boolean => Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:\\~BUN\\")

export const serviceProgram = (): ReadonlyArray<string> =>
  isStandalone() ? [process.execPath] : [process.execPath, Bun.main]

/** The standalone executable and the `i`/`ii` links the installer put beside it. */
const installedFiles = async (): Promise<ReadonlyArray<string>> => {
  if (!isStandalone()) return []
  const executable = process.execPath
  const links = await Promise.all(
    ["i", "ii"].map(async (name) => {
      const link = path.join(path.dirname(executable), name)
      const target = await readlink(link).catch(() => undefined)
      return target === path.basename(executable) ? [link] : []
    })
  )
  return [executable, ...links.flat()]
}

export interface Uninstalled {
  readonly deregistered: boolean
  readonly gateway: StoppedGateway | undefined
  readonly removed: ReadonlyArray<string>
  readonly home: string
  readonly purged: boolean
}

export const uninstall = Effect.fn("Service.uninstallProgram")(function* (options: {
  readonly purge: boolean
  readonly verbose: boolean
}): Effect.fn.Return<Uninstalled, ServiceError, ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient> {
  const deregistered = yield* Effect.promise(serviceIsRegistered)
  if (deregistered) yield* uninstallService(options.verbose)
  const gateway = yield* stopGateway()
  const home = integrationsHome()
  if (options.purge) yield* attempt(() => rm(home, { recursive: true, force: true }))
  const removed = yield* attempt(async () => {
    const files = await installedFiles()
    await Promise.all(files.map((file) => rm(file, { force: true })))
    return files
  })
  return { deregistered, gateway, removed, home, purged: options.purge }
})

const probeBase = (host: string, port: number): string =>
  `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`

const responds = Effect.fn("Service.responds")((base: string) =>
  HttpClient.get(base).pipe(Effect.timeout(1_000), Effect.match({ onFailure: () => false, onSuccess: () => true }))
)

/** Whether the gateway that wrote this key is the one answering; any other program or gateway refuses it. */
const acceptsKey = Effect.fn("Service.acceptsKey")((base: string, apiKey: string) =>
  HttpClient.get(`${base}/v1/whoami`, { headers: { authorization: `Bearer ${apiKey}` } }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(CredentialIdentity)),
    Effect.timeout(Duration.seconds(5)),
    Effect.isSuccess
  )
)

const isReady = Effect.fn("Service.isReady")(function* (
  home: string,
  base: string,
  previousKey: string | undefined
): Effect.fn.Return<boolean, never, HttpClient.HttpClient> {
  const config = yield* Effect.promise(() => readGatewayConfig(home))
  if (config === undefined || config.apiKey === previousKey) return false
  return yield* HttpClient.get(`${base}/v1/integrations`, {
    headers: { authorization: `Bearer ${config.apiKey}` }
  }).pipe(
    Effect.timeout(1_000),
    Effect.match({ onFailure: () => false, onSuccess: (response) => response.status === 200 })
  )
})

const logTail = async (location: string, lines = 15): Promise<string> => {
  const text = await Bun.file(location)
    .text()
    .catch(() => "")
  return text.trimEnd().split("\n").slice(-lines).join("\n")
}

const readyTimeout = Duration.seconds(20)
const readyInterval = Duration.millis(150)

interface WaitOptions {
  readonly home: string
  readonly base: string
  readonly previousKey: string | undefined
  readonly exitCode?: () => number | undefined
}

/** Polls until the predicate holds, giving up after the timeout. */
const pollUntil = (
  settled: Effect.Effect<boolean, never, HttpClient.HttpClient>,
  timeout: Duration.Input
): Effect.Effect<boolean, never, HttpClient.HttpClient> =>
  settled.pipe(
    Effect.repeat({
      schedule: Schedule.spaced(readyInterval),
      while: (done) => !done
    }),
    Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(false) })
  )

const waitUntilReady = Effect.fn("Service.waitUntilReady")(function* (
  options: WaitOptions
): Effect.fn.Return<boolean, never, HttpClient.HttpClient> {
  // A gateway that has already exited will never become ready, so settle the
  // poll on either outcome and let the exit code decide which one it was.
  const settled = yield* pollUntil(
    Effect.suspend(() =>
      options.exitCode?.() === undefined
        ? isReady(options.home, options.base, options.previousKey)
        : Effect.succeed(true)
    ),
    readyTimeout
  )
  return settled && options.exitCode?.() === undefined
})

const recordedKey = async (home: string): Promise<string | undefined> => (await readGatewayConfig(home))?.apiKey

export interface DetachOptions {
  readonly program: ReadonlyArray<string>
  readonly port: number
  readonly host: string
}

export interface DetachedGateway {
  readonly pid: number
  readonly url: string
  readonly logPath: string
}

export const startDetachedGateway = Effect.fn("Service.startDetached")(function* (
  options: DetachOptions
): Effect.fn.Return<DetachedGateway, ServiceError, HttpClient.HttpClient> {
  const home = integrationsHome()
  const base = probeBase(options.host, options.port)
  if (yield* responds(base)) {
    return yield* new ServiceError({
      message: `Something is already listening at ${base}. Stop it, or pass a different --port.`
    })
  }
  const logPath = serviceLogPath(home)
  const errorPath = serviceErrorLogPath(home)
  // Not ChildProcess: the detached gateway has to keep writing to its log
  // files after this process is gone, and ChildProcess routes stdout and
  // stderr through Sinks that die with the parent fiber. Handing the child
  // raw file descriptors is the only way to outlive us.
  const spawned = yield* attempt(async () => {
    const previousKey = await recordedKey(home)
    await mkdir(path.join(home, "logs"), { recursive: true })
    const stdout = openSync(logPath, "a")
    const stderr = openSync(errorPath, "a")
    const child = Bun.spawn([...options.program, "serve", "--port", String(options.port), "--host", options.host], {
      cwd: home,
      stdin: "ignore",
      stdout,
      stderr
    })
    closeSync(stdout)
    closeSync(stderr)
    child.unref()
    return { child, previousKey }
  })
  let exitCode: number | undefined
  void spawned.child.exited.then((code) => {
    exitCode = code
  })
  const ready = yield* waitUntilReady({
    home,
    base,
    previousKey: spawned.previousKey,
    exitCode: () => exitCode
  })
  if (ready) return { pid: spawned.child.pid, url: base, logPath }
  if (exitCode !== undefined) {
    const tail = yield* Effect.promise(() => logTail(errorPath))
    return yield* new ServiceError({
      message: `The gateway exited immediately (code ${exitCode}).${tail.length === 0 ? "" : `\n${tail}`}`
    })
  }
  return yield* new ServiceError({
    message: `The gateway did not become ready within ${Duration.toSeconds(readyTimeout)}s. It is still running as pid ${spawned.child.pid}; see ${logPath}`
  })
})

export interface StoppedGateway {
  readonly pid: number
  readonly url: string
  readonly forced: boolean
}

const stopTimeout = Duration.seconds(10)

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Reads a probe command's output, treating any refusal as "nothing to say". */
const capture = Effect.fn("Service.capture")(function* (
  program: string,
  arguments_: ReadonlyArray<string>
): Effect.fn.Return<string | undefined, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const invocation = ChildProcess.make(program, arguments_, {
    stdout: "pipe",
    stderr: "ignore"
  })
  const outcome = yield* Effect.result(Effect.all([spawner.exitCode(invocation), spawner.string(invocation)]))
  if (Result.isFailure(outcome)) return undefined
  const [code, output] = outcome.success
  return code === 0 ? output : undefined
})

const processCommand = Effect.fn("Service.processCommand")(function* (
  pid: number
): Effect.fn.Return<string | undefined, never, ChildProcessSpawner.ChildProcessSpawner> {
  if (process.platform === "linux") {
    const raw = yield* Effect.promise(() =>
      Bun.file(`/proc/${pid}/cmdline`)
        .text()
        .catch(() => undefined)
    )
    return raw === undefined ? undefined : raw.replaceAll("\0", " ").trim()
  }
  return (yield* capture("ps", ["-o", "command=", "-p", String(pid)]))?.trim()
})

const listeningPid = Effect.fn("Service.listeningPid")(function* (
  port: number
): Effect.fn.Return<number | undefined, never, ChildProcessSpawner.ChildProcessSpawner> {
  const fromLsof = yield* capture("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"])
  const firstLine = fromLsof?.trim().split("\n")[0]?.trim()
  if (firstLine !== undefined && /^\d+$/.test(firstLine)) return Number(firstLine)
  const fromSs = yield* capture("ss", ["-tlnpH", `sport = :${port}`])
  const matched = fromSs?.match(/pid=(\d+)/)?.[1]
  return matched === undefined ? undefined : Number(matched)
})

const waitUntilStopped = Effect.fn("Service.waitUntilStopped")(function* (
  base: string
): Effect.fn.Return<boolean, never, HttpClient.HttpClient> {
  return yield* pollUntil(
    Effect.map(responds(base), (alive) => !alive),
    stopTimeout
  )
})

export const stopGateway = Effect.fn("Service.stopGateway")(function* (): Effect.fn.Return<
  StoppedGateway | undefined,
  ServiceError,
  ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
> {
  const home = integrationsHome()
  const config = yield* Effect.promise(() => readGatewayConfig(home))
  if (config === undefined) return undefined
  const { port, url: base } = config
  if (!(yield* responds(base))) return undefined

  if (!(yield* acceptsKey(base, config.apiKey))) {
    return yield* new ServiceError({
      message: `Refusing to stop what answers at ${base}: it does not accept the key in ${gatewayConfigPath(home)}, so it is not known to be this gateway. If it is another program, delete that file and run this again.`
    })
  }

  const recorded = config.pid
  const pid = recorded !== undefined && isAlive(recorded) ? recorded : yield* listeningPid(port)
  if (pid === undefined) {
    return yield* new ServiceError({
      message: `A gateway is answering at ${base}, but nothing on this machine could say which process it is. Stop it where you started it, then run this again.`
    })
  }
  const command = yield* processCommand(pid)
  if (command !== undefined && !command.split(/\s+/).includes("serve")) {
    return yield* new ServiceError({
      message: `Refusing to stop pid ${pid}: its command line is not a gateway (${command}).`
    })
  }

  yield* Effect.try({
    try: () => process.kill(pid, "SIGTERM"),
    // oxlint-disable-next-line anti-slop/no-unknown-parameters
    catch: (cause: unknown) =>
      new ServiceError({
        message: `Could not signal pid ${pid}: ${cause instanceof Error ? cause.message : String(cause)}`
      })
  })
  if (yield* waitUntilStopped(base)) return { pid, url: base, forced: false }

  if (isAlive(pid)) process.kill(pid, "SIGKILL")
  if (yield* waitUntilStopped(base)) return { pid, url: base, forced: true }
  return yield* new ServiceError({
    message: `Pid ${pid} was signalled but ${base} is still answering after ${Duration.toSeconds(stopTimeout)}s.`
  })
})
