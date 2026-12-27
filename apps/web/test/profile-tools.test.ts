// @vitest-environment happy-dom
import { createElement } from "react"
import { fireEvent, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ProfileTools } from "../src/components/profiles/profile-tools.tsx"
import { answerRequests, profile, renderDashboard } from "./dashboard.ts"

const github = {
  slug: "github",
  name: "GitHub",
  description: "",
  kind: "mcp",
  requiresAuthentication: false,
  authMethods: [],
  savedOAuthClients: [],
  connections: [],
  tools: [
    {
      address: "tools.github.org.default.search",
      name: "search",
      description: "",
      integration: "github",
      owner: "org",
      connection: "default",
      defaultDecision: "allow",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false
    }
  ],
  eventTypes: []
}

describe("a profile's tools", () => {
  it("cannot be edited until they have loaded, since saving replaces them all", async () => {
    let failing = true
    answerRequests({
      "GET /v1/integrations": () => Response.json({ integrations: [github] }),
      "GET /v1/profiles/prof_1/approval-rules": () => Response.json({ rules: [] }),
      "GET /v1/profiles/prof_1/tools": () => {
        if (failing) return new Response("bad gateway", { status: 502 })
        return Response.json({
          tools: [
            {
              connection: { owner: "org", integration: "github", name: "default" },
              tool: "search",
              alias: "github",
              delegated: true,
              address: "tools.github.org.default.search",
              name: "search",
              description: "",
              decision: "allow"
            }
          ]
        })
      }
    })
    renderDashboard(createElement(ProfileTools, { profile }))

    await screen.findByText("Could not load this profile's tools")
    expect(screen.queryByText("GitHub")).toBeNull()

    failing = false
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await screen.findByText("1 of 1 on · 0 ask")
  })
})
