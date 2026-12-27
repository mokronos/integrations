// @vitest-environment happy-dom
import { createElement } from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ProfileSettings } from "../src/components/profiles/profile-settings.tsx"
import { answerRequests, profile, renderDashboard } from "./dashboard.ts"

describe("a profile's settings", () => {
  it("saves what was edited here and keeps what was changed elsewhere meanwhile", async () => {
    const saved: Array<unknown> = []
    answerRequests({
      "GET /v1/approval-destinations": () => Response.json({ destinations: [] }),
      "GET /v1/profiles/prof_1/approval-destinations": () => Response.json({ destinationIds: [] }),
      "POST /v1/profiles/prof_1/settings": (body) => {
        saved.push(JSON.parse(body))
        return Response.json({}, { status: 500 })
      }
    })
    const { update } = renderDashboard(createElement(ProfileSettings, { profile }))
    fireEvent.click(await screen.findByText("Also take services connected elsewhere"))

    update(createElement(ProfileSettings, { profile: { ...profile, approvalGroupWindowMinutes: 60 } }))
    expect(screen.getByLabelText<HTMLInputElement>(/Group calls/).value).toBe("60")
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }))

    await waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0]).toMatchObject({ approvalGroupWindowMinutes: 60, includeNewTools: true })
  })
})
