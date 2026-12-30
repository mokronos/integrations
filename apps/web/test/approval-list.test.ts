// @vitest-environment happy-dom
import { act, createElement } from "react"
import { fireEvent, screen } from "@testing-library/react"
import { Duration, Schema } from "effect"
import { ApprovalId, ListedApproval } from "@integragents/contracts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ApprovalList } from "../src/components/approvals/approval-list.tsx"
import { answerRequests, profile, renderDashboard } from "./dashboard.ts"

afterEach(() => void vi.useRealTimers())

const expiry = Duration.days(30)

const pending = (fields: Partial<typeof ListedApproval.Type> = {}) =>
  Schema.decodeUnknownSync(Schema.toType(ListedApproval))({
    id: "appr_1",
    groupId: "appr_1",
    profileId: profile.id,
    caller: { apiKeyId: null, oauthGrantId: null, oauthApplicationId: null, credentialName: null, agent: null },
    alias: "github",
    tool: "delete",
    subject: null,
    arguments: {},
    editedArguments: null,
    idempotencyKey: null,
    status: "pending",
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + Duration.toMillis(expiry)),
    decidedAt: null,
    decidedBy: null,
    result: null,
    attachments: [],
    error: null,
    failure: null,
    question: null,
    collectedAt: null,
    deliveries: [],
    ...fields
  })

const approveButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Approve and run" })

describe("a pending approval", () => {
  it("can be approved until it expires, however far off that is", () => {
    vi.useFakeTimers()
    answerRequests({})
    renderDashboard(createElement(ApprovalList, { approvals: [pending()] }))
    act(() => void vi.advanceTimersByTime(Duration.toMillis(Duration.days(29))))
    expect(approveButton().disabled).toBe(false)

    act(() => void vi.advanceTimersByTime(Duration.toMillis(Duration.days(1))))
    expect(approveButton().disabled).toBe(true)
    expect(screen.getByText("Expired — the invocation does not happen.")).toBeDefined()
  })
})

describe("the code an approval is asked for", () => {
  const code = (path: string) => `async () => {\n  return request("${path}")\n}`
  const shown = () => [...document.querySelectorAll("pre")].map((block) => block.textContent)

  it("is written out on its own lines, not escaped", () => {
    answerRequests({})
    renderDashboard(createElement(ApprovalList, { approvals: [pending({ arguments: { code: code("/zones") } })] }))
    expect(shown()).toEqual([code("/zones")])
  })

  it("can be read in full for each call of a group", () => {
    answerRequests({})
    const calls = ["/zones", "/accounts"].map((path, index) =>
      pending({ id: ApprovalId.make(`appr_${index}`), arguments: { code: code(path), account: "main" } })
    )
    renderDashboard(createElement(ApprovalList, { approvals: calls }))
    screen.getByText("main")
    expect(shown()).toEqual([])

    fireEvent.click(screen.getByRole("button", { name: /accounts/ }))
    expect(shown()).toEqual([code("/accounts")])
    screen.getByRole("button", { name: "Approve 2 and run" })
  })
})
