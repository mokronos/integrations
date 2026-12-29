// @vitest-environment happy-dom
import { createElement } from "react"
import { fireEvent, screen, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ProfileTools } from "../src/components/profiles/profile-tools.tsx"
import { answerRequests, integration, profile, renderDashboard } from "./dashboard.ts"

const search = {
  connection: { owner: "org", integration: "github", name: "default" },
  tool: "search",
  alias: "github",
  delegated: true,
  address: "tools.github.org.default.search",
  name: "search",
  description: "",
  decision: "allow"
}

describe("a profile's tools", () => {
  it("cannot be edited until they have loaded, since saving replaces them all", async () => {
    let failing = true
    answerRequests({
      "GET /v1/integrations": () => Response.json({ integrations: [integration] }),
      "GET /v1/profiles/prof_1/approval-rules": () => Response.json({ rules: [] }),
      "GET /v1/profiles/prof_1/tools": () => {
        if (failing) return new Response("bad gateway", { status: 502 })
        return Response.json({ tools: [search] })
      }
    })
    renderDashboard(createElement(ProfileTools, { profile }))

    await screen.findByText("Could not load this profile's tools")
    expect(screen.queryByText("GitHub")).toBeNull()

    failing = false
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await screen.findByText("1 of 1 on · 0 ask")
  })

  it("keep a choice nobody saved yet when another change to them arrives", async () => {
    let stored = [search]
    answerRequests({
      "GET /v1/integrations": () => Response.json({ integrations: [integration] }),
      "GET /v1/profiles/prof_1/approval-rules": () => Response.json({ rules: [] }),
      "GET /v1/profiles/prof_1/tools": () => Response.json({ tools: stored })
    })
    const { client } = renderDashboard(createElement(ProfileTools, { profile }))
    fireEvent.click(await screen.findByRole("button", { name: /1 of 1 on/ }))
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "All GitHub tools" })).getByText("Off"))
    await screen.findByText("1 unsaved change")

    stored = [search, { ...search, tool: "create_issue", name: "create_issue" }]
    await client.invalidateQueries()
    await screen.findByText("1 of 2 on · 0 ask")
    expect(screen.getByText("1 unsaved change")).toBeDefined()
  })
})
