import { describe, expect, it } from "vitest"
import { contentSecurityPolicy } from "../src/lib/app-policy.ts"

const directive = (policy: string, name: string) => policy.split("; ").find((part) => part.startsWith(`${name} `))

describe("an MCP App's content security policy", () => {
  it("lets the app open the WebSockets it declares, and nothing else through them", () => {
    const socket = "wss://realtime.example.com"
    const policy = contentSecurityPolicy({
      connectDomains: ["https://api.example.com", socket, "wss://x.test; script-src *"],
      resourceDomains: [socket]
    })
    expect(directive(policy, "connect-src")).toBe(`connect-src https://api.example.com ${socket}`)
    expect(directive(policy, "script-src")).not.toContain("wss:")
  })
})
