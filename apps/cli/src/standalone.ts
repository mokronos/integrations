#!/usr/bin/env bun
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { integrationsHome } from "@integragents/client"
import { embeddedWebAssets, embeddedWebDigest } from "integrations:embedded-web"
import { reportFailure } from "./failure.ts"
import { startArguments } from "./service-descriptors.ts"

const webDirectory = async (): Promise<string> => {
  const directory = path.join(integrationsHome(), "runtime", `web-${embeddedWebDigest}`)
  const marker = path.join(directory, ".complete")
  if (await Bun.file(marker).exists()) return directory

  for (const asset of embeddedWebAssets) {
    const destination = path.resolve(directory, asset.path)
    await mkdir(path.dirname(destination), { recursive: true })
    await Bun.write(destination, Bun.file(asset.source))
  }
  await Bun.write(marker, "")
  return directory
}

try {
  const argv = process.argv.slice(2)
  if (startArguments.every((word, index) => argv[index] === word)) {
    process.env["INTEGRATIONS_WEB_DIR"] ??= await webDirectory()
  }
  const { main } = await import("./main.ts")
  await main(argv)
} catch (error) {
  process.exitCode = reportFailure(error)
}
