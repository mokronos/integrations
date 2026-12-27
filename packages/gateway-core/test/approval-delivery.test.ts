import { describe, expect, test } from "@effect/vitest"
import { approvalWebhookSignature } from "../src/approvals/webhooks.ts"

describe("approval delivery", () => {
  test("signs the timestamp and exact request body", () => {
    expect(approvalWebhookSignature("igs_test", "1893456000", '{"event":"approval.pending"}')).toBe(
      "v1=d64577a6aa8abcdbaa2391e50133fb66430ebde915542dea0e9e5d93cb5f57a7"
    )
  })
})
