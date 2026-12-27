// @vitest-environment happy-dom
import { createElement } from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import { Schema } from "effect"
import { ApprovalRule } from "@integragents/contracts"
import { describe, expect, it } from "vitest"
import { SavedApproval } from "../src/components/profiles/saved-approvals.tsx"
import { answerRequests, profile, renderDashboard } from "./dashboard.ts"

const rule = Schema.decodeUnknownSync(Schema.toType(ApprovalRule))({
  id: "rule_1",
  profileId: profile.id,
  connection: { owner: "org", integration: "github", name: "default" },
  tool: "list",
  pinned: [],
  free: [["limit"]],
  createdAt: new Date(0),
  createdBy: null
})

describe("a saved approval", () => {
  it("can pin a field that was open to a number", async () => {
    const saved: Array<unknown> = []
    answerRequests({
      "POST /v1/approval-rules/rule_1": (body) => {
        saved.push(JSON.parse(body))
        return Response.json({}, { status: 500 })
      }
    })
    renderDashboard(createElement(SavedApproval, { rule, profileId: profile.id }))
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.click(await screen.findByText("any value"))
    fireEvent.click(screen.getByRole("combobox", { name: "Type of limit" }))
    const number = await screen.findByRole("option", { name: "Number" })
    fireEvent.pointerDown(number)
    fireEvent.click(number)
    fireEvent.change(screen.getByLabelText("Value of limit"), { target: { value: "5" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(saved).toEqual([{ pinned: [{ path: ["limit"], value: 5 }], free: [] }]))
  })
})
