// @vitest-environment happy-dom
import { createElement } from "react"
import { screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ApprovalsRoute } from "../src/routes/approvals.tsx"
import { HomeRoute } from "../src/routes/home.tsx"
import { IntegrationsRoute } from "../src/routes/integrations.tsx"
import { ProfileDetailRoute, ProfilesRoute } from "../src/routes/profiles.tsx"
import { answerRequests, connection, integration, me, renderDashboard } from "./dashboard.ts"

describe("a page whose data did not load", () => {
  it.each([
    ["home", HomeRoute, /Nothing is waiting for you|No calls yet/],
    ["approvals", ApprovalsRoute, /Nothing is waiting for you/],
    ["integrations", IntegrationsRoute, /No integrations yet/],
    ["profiles", ProfilesRoute, /No profiles yet/],
    ["profile", ProfileDetailRoute, /This profile does not exist/]
  ])("%s: does not claim there is nothing", async (_name, route, claim) => {
    answerRequests({})
    renderDashboard(createElement(route))
    await screen.findAllByText("Could not load this page")
    expect(screen.queryAllByText(claim)).toEqual([])
  })
})

describe("the home page", () => {
  it("asks a person to sign in again only to accounts they can", async () => {
    const lapsed = (owner: "org" | `user:${string}`, name: string) =>
      connection({ owner, name, status: "reauthorization_required" })
    answerRequests({
      "GET /v1/auth/me": () => Response.json(me),
      "GET /v1/approvals": () => Response.json({ approvals: [] }),
      "GET /v1/integrations": () =>
        Response.json({
          integrations: [
            {
              ...integration,
              connections: [lapsed("org", "team"), lapsed("user:me", "mine"), lapsed("user:zoe", "hers")]
            }
          ]
        })
    })
    renderDashboard(createElement(HomeRoute))
    await screen.findByText("mine")
    expect(screen.getByText("team")).toBeDefined()
    expect(screen.queryByText("hers")).toBeNull()
  })
})
