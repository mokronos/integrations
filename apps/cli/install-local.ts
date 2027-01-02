import { chmod, lstat, mkdir, readlink, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { buildRelease, CompileTarget } from "../../scripts/build-release.ts"

interface InstallOptions {
  readonly directory: string
}

const packageDirectory = import.meta.dirname
export const repositoryDirectory = path.resolve(packageDirectory, "../..")

const executable = path.join(packageDirectory, "dist", "i")

/** Runs `i` from this checkout's sources. */
export const sourceProgram = (): ReadonlyArray<string> => [
  process.execPath,
  path.join(packageDirectory, "src", "main.ts")
]

export const usage = `Install this working tree's i onto PATH.

Usage:
  bun run install:local [--dir <directory>]

It is the executable a release ships, so re-run this after changing its sources
or the dashboard. The default directory is the first existing directory of
~/.bun/bin or ~/.local/bin, falling back to ~/.local/bin.
`

const hostTarget = Schema.decodeUnknownSync(CompileTarget)(
  `bun-${process.platform}-${process.arch}${process.platform === "linux" && process.arch === "x64" ? "-baseline" : ""}`
)

const candidateDirectories = (): ReadonlyArray<string> => [
  path.join(homedir(), ".bun", "bin"),
  path.join(homedir(), ".local", "bin")
]

const directoryExists = async (location: string): Promise<boolean> => {
  try {
    return (await lstat(location)).isDirectory()
  } catch {
    return false
  }
}

const defaultDirectory = async (): Promise<string> => {
  for (const candidate of candidateDirectories()) {
    if (await directoryExists(candidate)) return candidate
  }
  return path.join(homedir(), ".local", "bin")
}

export const parseInstallOptions = async (argv: ReadonlyArray<string>): Promise<InstallOptions> => {
  let directory: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument !== "--dir") throw new Error(`Unknown option: ${argument}\n\n${usage}`)
    const value = argv[index + 1]
    if (value === undefined) throw new Error("--dir requires a directory")
    directory = path.resolve(value)
    index += 1
  }
  return { directory: directory ?? (await defaultDirectory()) }
}

const managedShim = (contents: string): boolean =>
  contents.includes("Local development install of") && contents.includes("written by: bun run install:local")

const clearTarget = async (target: string): Promise<void> => {
  let existing: Awaited<ReturnType<typeof lstat>>
  try {
    existing = await lstat(target)
  } catch {
    return
  }
  if (!existing.isFile()) {
    throw new Error(`Refusing to replace ${target}: not a file`)
  }
  if (!managedShim(await Bun.file(target).text())) {
    throw new Error(`Refusing to replace ${target}: not a local integrations install`)
  }
  await rm(target)
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`

const shim = `#!/usr/bin/env sh
# Local development install of i, written by: bun run install:local
# Runs the working tree at ${repositoryDirectory}. Re-run after moving it.
exec ${shellQuote(executable)} "$@"
`

const shellPathEntries = (): ReadonlyArray<string> => {
  const injected = `node_modules${path.sep}.bin`
  return (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .filter((entry) => entry.length > 0 && !entry.endsWith(injected))
}

const resolvesToTarget = async (candidate: string, target: string): Promise<boolean> =>
  candidate === target ||
  (await readlink(candidate)
    .then((value) => path.resolve(path.dirname(candidate), value) === target)
    .catch(() => false))

const shadowingWarning = async (target: string): Promise<string | undefined> => {
  const name = path.basename(target)
  for (const entry of shellPathEntries()) {
    const candidate = path.join(entry, name)
    if (!(await Bun.file(candidate).exists())) continue
    if (await resolvesToTarget(candidate, target)) return undefined
    return `PATH resolves ${name} to ${candidate}, which shadows this install.`
  }
  return `${path.dirname(target)} is not on PATH; add it to use ${name}.`
}

export const installLocal = async (options: InstallOptions): Promise<void> => {
  await mkdir(options.directory, { recursive: true })
  const target = path.join(options.directory, "i")
  await clearTarget(target)
  await buildRelease(hostTarget, executable)
  await writeFile(target, shim, { mode: 0o755 })
  await chmod(target, 0o755)
  console.log(`installed i -> ${target}`)
  const warning = await shadowingWarning(target)
  if (warning !== undefined) console.warn(`warning: ${warning}`)
}

const main = async (): Promise<void> => {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(usage)
    return
  }
  await installLocal(await parseInstallOptions(process.argv.slice(2)))
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : "install:local failed"}`)
    process.exitCode = 1
  }
}
