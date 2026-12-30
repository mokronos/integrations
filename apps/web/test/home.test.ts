// @vitest-environment happy-dom
import { createElement } from "react"
import { fireEvent, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { HomeRoute } from "../src/routes/home.tsx"
import { answerRequests, integration, me, renderDashboard } from "./dashboard.ts"

const call = (tool: string, subject: string) => ({
  id: `audit_${tool}`,
  profileId: "prof_1",
  caller: { apiKeyId: null, oauthGrantId: null, oauthApplicationId: null, credentialName: "Claude Code", agent: null },
  authorizedBySubjectId: null,
  alias: "github__private",
  tool,
  connection: { owner: "user", subject, integration: "github", name: "private" },
  subject,
  decision: "allow",
  approval: null,
  outcome: "succeeded",
  message: null,
  argumentsPreview: "async () => { return 1 }",
  createdAt: new Date(0)
})

const overview = (recentActivity: ReadonlyArray<ReturnType<typeof call>>) => ({
  profiles: 1,
  profileTools: 1,
  keys: 0,
  pendingApprovals: 0,
  connections: 1,
  recentActivity
})

describe("the home page", () => {
  it("names whose account a call used only when it is somebody else's, and is set up without any API key", async () => {
    answerRequests({
      "GET /v1/auth/me": () => Response.json(me),
      "GET /v1/integrations": () => Response.json({ integrations: [integration] }),
      "GET /v1/approvals": () => Response.json({ approvals: [], total: 0 }),
      "GET /v1/overview": () => Response.json(overview([call("search", "me"), call("star", "zoe")]))
    })
    renderDashboard(createElement(HomeRoute))

    await screen.findByText("GitHub · private")
    screen.getByText("GitHub · private · zoe")
    expect(screen.queryByText("Get started")).toBeNull()
  })

  it("opens a call to show everything it was made with", async () => {
    const executed = call("execute", "me")
    answerRequests({
      "GET /v1/auth/me": () => Response.json(me),
      "GET /v1/integrations": () => Response.json({ integrations: [integration] }),
      "GET /v1/approvals": () => Response.json({ approvals: [], total: 0 }),
      "GET /v1/overview": () => Response.json(overview([executed])),
      "GET /v1/audit/audit_execute": () =>
        Response.json({ ...executed, arguments: { code: "async () => {\n  return 1\n}", account: "main" } })
    })
    renderDashboard(createElement(HomeRoute))

    fireEvent.click(await screen.findByRole("button", { name: /execute/ }))
    await screen.findByText("main")
    expect(document.querySelector("pre")?.textContent).toBe("async () => {\n  return 1\n}")
  })
})
