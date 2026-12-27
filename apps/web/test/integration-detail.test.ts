// @vitest-environment happy-dom
import { createElement } from "react"
import { fireEvent, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { IntegrationDetail } from "../src/components/integrations/integration-detail.tsx"
import { answerRequests, integration, renderDashboard } from "./dashboard.ts"

const report = { integration: "github", entries: [], checkedAt: new Date(0), baseline: false, tools: 2 }

describe("checking an integration for changes", () => {
  it("names the tools that changed, since no later check finds them again", async () => {
    const reports = [
      { ...report, baseline: true },
      { ...report, entries: [{ kind: "added", integration: "github", connection: "work", tool: "create_issue" }] },
      report
    ]
    answerRequests({ "POST /v1/drift/refresh": () => Response.json({ reports: [reports.shift()] }) })
    renderDashboard(createElement(IntegrationDetail, { integration }))
    const check = () => fireEvent.click(screen.getByRole("button", { name: "Check for changes" }))

    check()
    await screen.findByText(/^First check/)
    check()
    await screen.findByText("create_issue")
    expect(screen.getByText("added")).toBeDefined()
    expect(screen.getByText("work")).toBeDefined()
    check()
    await screen.findByText("No tool changes since the last check.")
  })
})
