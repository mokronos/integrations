import path from "node:path"
import { isTelemetryEnvVar } from "@integragents/observability"

export const serviceLabel = "dev.mokronos.integrations"

export const serviceLogPath = (home: string): string => path.join(home, "logs", "integrations.log")
export const serviceErrorLogPath = (home: string): string => path.join(home, "logs", "integrations.error.log")

export interface ServiceDescriptor {
  readonly program: ReadonlyArray<string>
  readonly home: string
  readonly port: number
}

/** What the installed gateway runs with: its home, plus the telemetry settings of whoever installed it. */
export const serviceEnvironment = (home: string, environment: NodeJS.ProcessEnv) => ({
  ...Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && isTelemetryEnvVar(entry[0])
    )
  ),
  INTEGRATIONS_HOME: home
})

/** How `i` is told to run the gateway in the foreground. */
export const startArguments = ["gateway", "start"] as const

const serviceArguments = (descriptor: ServiceDescriptor): ReadonlyArray<string> => [
  ...descriptor.program,
  ...startArguments,
  "--port",
  String(descriptor.port)
]

const bareSystemdValue = /^[A-Za-z0-9_@%+=:,./-]+$/

export const systemdQuote = (value: string): string => {
  const escapedPercent = value.replaceAll("%", "%%")
  return bareSystemdValue.test(value)
    ? escapedPercent
    : `"${escapedPercent.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`
}

export const systemdUnit = (
  descriptor: ServiceDescriptor,
  environment: Readonly<Record<string, string>>
): string => `[Unit]
Description=integrations gateway
After=default.target

[Service]
Type=simple
ExecStart=${serviceArguments(descriptor).map(systemdQuote).join(" ")}
${Object.entries(environment)
  .map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`)
  .join("\n")}
WorkingDirectory=${systemdQuote(descriptor.home)}
StandardOutput=${systemdQuote(`append:${serviceLogPath(descriptor.home)}`)}
StandardError=${systemdQuote(`append:${serviceErrorLogPath(descriptor.home)}`)}
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=default.target
`

const xmlEscape = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")

export const launchdPlist = (
  descriptor: ServiceDescriptor,
  environment: Readonly<Record<string, string>>
): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${serviceLabel}</string>
  <key>ProgramArguments</key><array>
    ${serviceArguments(descriptor)
      .map((value) => `<string>${xmlEscape(value)}</string>`)
      .join("\n    ")}
  </array>
  <key>EnvironmentVariables</key><dict>${Object.entries(environment)
    .map(([key, value]) => `<key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`)
    .join("")}</dict>
  <key>WorkingDirectory</key><string>${xmlEscape(descriptor.home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(serviceLogPath(descriptor.home))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(serviceErrorLogPath(descriptor.home))}</string>
</dict></plist>
`
