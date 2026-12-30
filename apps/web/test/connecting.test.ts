// @vitest-environment happy-dom
import { createElement } from "react"
import { Schema } from "effect"
import { customHeadersTemplate, OAuthSessionState, type IntegrationOverview } from "@integragents/contracts"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { ConnectDialog } from "../src/components/integrations/connect-dialog.tsx"
import { IntegrationsRoute } from "../src/routes/integrations.tsx"
import { answerRequests, connection, integration, me, profile, renderDashboard } from "./dashboard.ts"

const StartBody = Schema.fromJsonString(
  Schema.Struct({
    template: Schema.String,
    clientId: Schema.optional(Schema.String),
    clientSecret: Schema.optional(Schema.String)
  })
)

const oauthMethod = (template: string, supportsDynamicRegistration: boolean) => ({
  id: template,
  label: template,
  kind: "oauth" as const,
  template,
  oauth: { supportsDynamicRegistration }
})

const session = (state: typeof OAuthSessionState.Encoded) =>
  Response.json({ id: "oauth_1", integration: "github", connection: "private", state }, { status: 201 })

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const authorize = () => fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }))

describe("connecting with OAuth", () => {
  it("lets a person correct the client they typed when the provider needs one of its own and refuses it", async () => {
    const started: Array<typeof StartBody.Type> = []
    const answers: Array<typeof OAuthSessionState.Encoded> = [
      { status: "needs-client", setupUrl: "https://gateway.example/setup", guidance: "" },
      { status: "failed", message: "The provider refused the client" },
      { status: "failed", message: "The provider refused it again" }
    ]
    answerRequests({
      "GET /v1/auth/me": () => Response.json(me),
      "POST /v1/connections/oauth": (body) => {
        started.push(Schema.decodeUnknownSync(StartBody)(body))
        return session(answers.shift() ?? { status: "failed", message: "Asked once too often" })
      }
    })
    renderDashboard(
      createElement(ConnectDialog, { integration: { ...integration, authMethods: [oauthMethod("oauth", true)] } })
    )
    fireEvent.click(screen.getByRole("button", { name: "Connect" }))
    authorize()
    await screen.findByLabelText("OAuth client ID")
    type("OAuth client ID", "mistyped")
    authorize()
    await screen.findByText("The provider refused the client")

    type("OAuth client ID", "correct")
    authorize()
    await screen.findByText("The provider refused it again")
    expect(started.map((start) => start.clientId)).toEqual([undefined, "mistyped", "correct"])
  })

  it("sends a client typed for one sign-in method to no other", async () => {
    const started: Array<typeof StartBody.Type> = []
    answerRequests({
      "GET /v1/auth/me": () => Response.json(me),
      "POST /v1/connections/oauth": (body) => {
        started.push(Schema.decodeUnknownSync(StartBody)(body))
        return session({ status: "failed", message: "Refused" })
      }
    })
    renderDashboard(
      createElement(ConnectDialog, {
        integration: { ...integration, authMethods: [oauthMethod("first", false), oauthMethod("second", false)] }
      })
    )
    fireEvent.click(screen.getByRole("button", { name: "Connect" }))
    type("OAuth client ID", "client-of-first")
    type("Client secret", "secret-of-first")
    fireEvent.click(screen.getByRole("radio", { name: /second/ }))
    authorize()
    await screen.findByText("Refused")
    expect(started).toEqual([{ template: "second" }])
  })
})

describe("choosing how to connect", () => {
  const bearer = {
    id: "bearer",
    label: "Bearer token",
    kind: "header" as const,
    template: "bearer",
    placements: [{ carrier: "header" as const, name: "Authorization", prefix: "Bearer " }]
  }
  const headers = { id: "headers", label: "Custom headers", kind: "header" as const, template: customHeadersTemplate }
  const open = (authMethods: IntegrationOverview["authMethods"]) => {
    answerRequests({ "GET /v1/auth/me": () => Response.json(me) })
    renderDashboard(createElement(ConnectDialog, { integration: { ...integration, authMethods } }))
    fireEvent.click(screen.getByRole("button", { name: "Connect" }))
  }
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }))

  it("asks for nothing but a sign-in where the server has one, and keeps keys a link away", () => {
    open([oauthMethod("oauth2", true), bearer, headers])
    screen.getByRole("button", { name: "Sign in with GitHub" })
    expect(screen.queryByRole("radio")).toBeNull()
    expect(screen.queryByLabelText("API key or access token")).toBeNull()
    expect(screen.queryByRole("button", { name: "Advanced: custom headers" })).toBeNull()

    press("Use an API key instead")
    screen.getByLabelText("API key or access token")
    expect(screen.queryByRole("button", { name: "Sign in with GitHub" })).toBeNull()

    press("Advanced: custom headers")
    screen.getByLabelText("Header 1 name")

    press("Sign in instead")
    screen.getByRole("button", { name: "Sign in with GitHub" })
  })

  it("goes straight to the key where the server has no sign-in", () => {
    open([bearer, headers])
    screen.getByLabelText("API key or access token")
    screen.getByRole("button", { name: "Advanced: custom headers" })
    expect(screen.queryByRole("button", { name: "Sign in instead" })).toBeNull()
  })
})

describe("the integrations page", () => {
  it("does not carry a name typed for one integration over to the next", async () => {
    answerRequests({
      "GET /v1/auth/me": () => Response.json(me),
      "GET /v1/profiles": () => Response.json({ profiles: [] }),
      "GET /v1/integrations": () =>
        Response.json({ integrations: [integration, { ...integration, slug: "linear", name: "Linear", tools: [] }] })
    })
    renderDashboard(createElement(IntegrationsRoute), {
      location: "/integrations/github",
      path: "/integrations/:slug?"
    })
    fireEvent.click(await screen.findByRole("button", { name: "Rename" }))
    type("Name", "My GitHub")
    fireEvent.click(screen.getByRole("button", { name: /Linear/ }))
    await waitFor(() => expect(screen.queryByDisplayValue("My GitHub")).toBeNull())
  })

  const allowing = (routes: Parameters<typeof answerRequests>[0]) => {
    answerRequests({ "GET /v1/auth/me": () => Response.json(me), ...routes })
    renderDashboard(createElement(IntegrationsRoute), {
      location: "/integrations/github?allow=prof_1&account=private",
      path: "/integrations/:slug?"
    })
  }
  const summary = { profile, tools: 0, approvalTools: 0, keys: 0, applications: 0 }

  it("says that an agent's link could not be checked, rather than that it is dead", async () => {
    allowing({
      "GET /v1/profiles": () => new Response("bad gateway", { status: 502 }),
      "GET /v1/integrations": () => Response.json({ integrations: [integration] })
    })
    await screen.findByText("Could not open this link")
    expect(screen.queryByText("This link no longer works")).toBeNull()
  })

  it("allows a person's own tools when the gateway lists them once, from somebody else's account of that name", async () => {
    const replaced = vi.fn()
    allowing({
      "GET /v1/profiles": () => Response.json({ profiles: [summary] }),
      "GET /v1/profiles/prof_1/tools": () => Response.json({ tools: [] }),
      "POST /v1/profiles/prof_1/tools": (body) => {
        replaced(JSON.parse(body))
        return Response.json({ tools: [] })
      },
      "GET /v1/integrations": () =>
        Response.json({
          integrations: [
            {
              ...integration,
              connections: [
                connection({ owner: "user:me", name: "private" }),
                connection({ owner: "user:zoe", name: "private" })
              ],
              tools: integration.tools.map((tool) => ({ ...tool, owner: "user:zoe", connection: "private" }))
            }
          ]
        })
    })
    const allow = await screen.findByRole("button", { name: "Allow" })
    expect(allow.hasAttribute("disabled")).toBe(false)
    fireEvent.click(allow)
    await waitFor(() =>
      expect(replaced).toHaveBeenCalledWith({
        tools: [
          {
            connection: { owner: "user", integration: "github", name: "private" },
            tool: "search",
            decision: "allow"
          }
        ]
      })
    )
  })
})
