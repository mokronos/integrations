// @vitest-environment happy-dom
import { act, createElement } from "react"
import { screen } from "@testing-library/react"
import { Duration, Schema } from "effect"
import { ListedApproval } from "@integragents/contracts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ApprovalList } from "../src/components/approvals/approval-list.tsx"
import { answerRequests, profile, renderDashboard } from "./dashboard.ts"

afterEach(() => void vi.useRealTimers())

const expiry = Duration.days(30)

const pending = () =>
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
    deliveries: []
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
