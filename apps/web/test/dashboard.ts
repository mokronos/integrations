import { createElement, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, vi } from "vitest"
import { Schema } from "effect"
import { Profile } from "@integragents/contracts"

export const profile = Schema.decodeUnknownSync(Profile)({
  id: "prof_1",
  tenantId: "tenant_1",
  name: "Assistant",
  capabilities: [],
  approvalMethod: "link",
  mcpSurface: "tools",
  approvalGroupWindowMinutes: 5,
  includeNewTools: false,
  approvalExpiryMinutes: null,
  subjects: "any",
  createdAt: new Date(0),
  revokedAt: null
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** Answers the dashboard's requests, each under `<method> <path>`; anything else is a 404. */
export const answerRequests = (routes: Readonly<Record<string, (body: string) => Response>>) =>
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const answer = routes[`${request.method} ${new URL(request.url).pathname}`]
    return answer === undefined ? Response.json({}, { status: 404 }) : answer(await request.text())
  })

export const renderDashboard = (element: ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (content: ReactElement) =>
    createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, content))
  const view = render(wrap(element))
  return { client, update: (next: ReactElement) => view.rerender(wrap(next)) }
}
