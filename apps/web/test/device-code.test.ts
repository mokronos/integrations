// @vitest-environment happy-dom
import { createElement } from "react"
import { fireEvent, screen } from "@testing-library/react"
import { describe, it } from "vitest"
import { OAuthDeviceRoute } from "../src/routes/oauth-consent.tsx"
import { answerRequests, profile, renderDashboard } from "./dashboard.ts"

describe("entering a device's code", () => {
  it("looks the same code up again after a failure", async () => {
    let failing = true
    answerRequests({
      "GET /v1/oauth/device-request": () =>
        failing
          ? new Response("bad gateway", { status: 502 })
          : Response.json({
              request: { id: "req_1", scope: "mcp", resource: "https://gateway.example/mcp" },
              application: { id: "app_1", kind: "cimd", name: "i", clientIdentifier: "https://i.example" },
              profiles: [profile]
            })
    })
    renderDashboard(createElement(OAuthDeviceRoute))
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "BCDF-GHJK" } })
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    await screen.findByText("That code is not waiting for approval")

    failing = false
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    await screen.findByText("i wants to connect to this gateway.")
  })
})
