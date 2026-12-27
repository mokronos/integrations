import { describe, expect, test } from "@effect/vitest"
import { verifyApprovalWebhookSignature } from "../src/approvals/webhooks.ts"

describe("approval delivery", () => {
  test("signs the timestamp and exact request body", () => {
    const input = { secret: "igs_test", timestamp: "1893456000", body: '{"event":"approval.pending"}' }
    const signature = "v1=d64577a6aa8abcdbaa2391e50133fb66430ebde915542dea0e9e5d93cb5f57a7"
    expect(verifyApprovalWebhookSignature({ ...input, signature })).toBe(true)
    expect(verifyApprovalWebhookSignature({ ...input, body: `${input.body} `, signature })).toBe(false)
  })
})
