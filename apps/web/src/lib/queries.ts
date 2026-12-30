import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect } from "react"
import { userOwner } from "@integragents/contracts"
import type {
  AuditId,
  ConnectionOwner,
  GatewayResource,
  ProfileId,
  ToolAddress,
  ToolSummary
} from "@integragents/contracts"

import * as gateway from "@/lib/gateway"
import type { AuditQuery, PageRange } from "@/lib/gateway"

export const keys = {
  me: ["me"] as const,
  authProviders: ["auth-providers"] as const,
  integrations: ["integrations"] as const,
  /** Under `integrations`, so whatever refreshes the integrations asks their servers for skills again too. */
  integrationSkills: (slug: string) => ["integrations", slug, "skills"] as const,
  tool: (address: ToolAddress) => ["integrations", "tools", address] as const,
  overview: ["overview"] as const,
  profiles: ["profiles"] as const,
  approvalDestinations: ["approval-destinations"] as const,
  profileApprovalDestinations: (id: ProfileId) => ["profiles", id, "approval-destinations"] as const,
  profileTools: (id: ProfileId) => ["profiles", id, "tools"] as const,
  approvalRules: (id: ProfileId) => ["profiles", id, "approval-rules"] as const,
  apiKeys: (id: ProfileId) => ["profiles", id, "keys"] as const,
  approvals: ["approvals", "pending"] as const,
  decidedApprovals: (range: PageRange) => ["approvals", "decided", range] as const,
  auditedCall: (id: AuditId) => ["audited-call", id] as const,
  audit: (input: AuditQuery) => ["audit", input] as const,
  oauthSession: (id: string | undefined) => ["oauth-session", id] as const,
  oauthGrants: ["oauth-grants"] as const
}

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: gateway.fetchMe })

/** What owns the accounts of the person using the dashboard, as opposed to those everybody shares. */
export const useOwnOwner = (): ConnectionOwner | undefined => {
  const { data } = useMe()
  return data?.authenticated === true && "subjectId" in data ? userOwner(data.subjectId) : undefined
}

export const useAuthProviders = () => useQuery({ queryKey: keys.authProviders, queryFn: gateway.fetchAuthProviders })

export const useIntegrations = () =>
  useQuery({
    queryKey: keys.integrations,
    queryFn: gateway.listIntegrations,
    select: (response) => response.integrations
  })

export const useOAuthCallbackUrl = () =>
  useQuery({
    queryKey: keys.integrations,
    queryFn: gateway.listIntegrations,
    select: (response) => response.oauthCallbackUrl
  })

export const useIntegrationSkills = (slug: string, enabled: boolean) =>
  useQuery({ queryKey: keys.integrationSkills(slug), queryFn: () => gateway.listIntegrationSkills(slug), enabled })

export const useTool = (tool: ToolSummary) =>
  useQuery({ queryKey: keys.tool(tool.address), queryFn: () => gateway.describeTool(tool) })

export const useProfiles = () =>
  useQuery({
    queryKey: keys.profiles,
    queryFn: gateway.listProfiles,
    select: (response) => response.profiles
  })

export const useGatewayUrls = () =>
  useQuery({
    queryKey: keys.profiles,
    queryFn: gateway.listProfiles,
    select: ({ gatewayUrl, mcpUrl }) => ({ gatewayUrl, mcpUrl })
  })

export const useApprovalDestinations = () =>
  useQuery({ queryKey: keys.approvalDestinations, queryFn: gateway.listApprovalDestinations })

export const useProfileApprovalDestinations = (id: ProfileId) =>
  useQuery({
    queryKey: keys.profileApprovalDestinations(id),
    queryFn: () => gateway.getProfileApprovalDestinations(id)
  })

export const useOverview = () => useQuery({ queryKey: keys.overview, queryFn: gateway.fetchOverview })

export const useApiKeys = (id: ProfileId) =>
  useQuery({ queryKey: keys.apiKeys(id), queryFn: () => gateway.listKeys(id) })

export const useProfileTools = (id: ProfileId) =>
  useQuery({ queryKey: keys.profileTools(id), queryFn: () => gateway.listProfileTools(id) })

export const useApprovalRules = (id: ProfileId) =>
  useQuery({ queryKey: keys.approvalRules(id), queryFn: () => gateway.listApprovalRules(id) })

/** Every call that waits for a decision. */
export const useApprovals = () => useQuery({ queryKey: keys.approvals, queryFn: gateway.listApprovals })

export const useDecidedApprovals = (range: PageRange) =>
  useQuery({ queryKey: keys.decidedApprovals(range), queryFn: () => gateway.listDecidedApprovals(range) })

export const useAudit = (input: AuditQuery) =>
  useQuery({ queryKey: keys.audit(input), queryFn: () => gateway.listAudit(input) })

/** Never read again: a call does not change once it is recorded. */
export const useAuditedCall = (id: AuditId) =>
  useQuery({ queryKey: keys.auditedCall(id), queryFn: () => gateway.getAuditedCall(id), staleTime: Infinity })

export const useOAuthGrants = () => useQuery({ queryKey: keys.oauthGrants, queryFn: gateway.listOAuthGrants })

/** Polled while it waits, so a flow that ends without an event still shows how it ended. */
export const useOAuthSession = (id: string | undefined) =>
  useQuery({
    queryKey: keys.oauthSession(id),
    queryFn: id === undefined ? skipToken : () => gateway.getOAuthSession(id),
    refetchInterval: (query) => (query.state.data?.state.status === "pending" ? 3_000 : false)
  })

const reloadedBy = {
  approvals: [keys.overview, ["approvals"]],
  audit: [keys.overview, ["audit"], ["onboarding-activity"]],
  profiles: [keys.overview, keys.profiles, keys.oauthGrants],
  "approval-destinations": [keys.approvalDestinations, keys.profiles],
  integrations: [keys.overview, keys.integrations, ["oauth-session"], keys.profiles]
} satisfies Record<GatewayResource, ReadonlyArray<ReadonlyArray<string>>>

/** Reloads what the gateway reports changed; a fresh connection reloads everything it may have missed. */
export const useGatewayEvents = () => {
  const client = useQueryClient()
  useEffect(
    () =>
      gateway.followEvents((event) => {
        if (event._tag === "Connected") void client.invalidateQueries()
        if (event._tag === "Changed") {
          for (const queryKey of reloadedBy[event.resource]) void client.invalidateQueries({ queryKey })
        }
      }),
    [client]
  )
}

export const useInvalidate = () => {
  const client = useQueryClient()
  return useCallback(
    async (...groups: ReadonlyArray<ReadonlyArray<string | undefined>>) => {
      await Promise.all(groups.map((queryKey) => client.invalidateQueries({ queryKey })))
    },
    [client]
  )
}

export { useMutation, useQuery }
