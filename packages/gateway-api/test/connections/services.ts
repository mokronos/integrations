import type { ServiceBehavior } from "./simulator.ts"

const ownApp = { clientId: "app-made-by-hand", clientSecret: "secret:with/odd+characters" }

/**
 * What cannot be recorded without an account: how each service treats a client that signs in, from its documentation.
 * Which protocol it speaks behind the sign-in is not documented, so the dialects are spread over the services.
 */
export const oauthServices = {
  airtable: { speaks: "sessions" },
  asana: { speaks: "sessions", ownApp },
  atlassian: { speaks: "sessions" },
  "atlassian-sse": { speaks: "sse" },
  cloudflare: { speaks: "modern" },
  context7: { speaks: "modern", signedOut: "everything" },
  exa: { speaks: "sessions", signedOut: "everything" },
  figma: { speaks: "sessions", registration: "refused", ownApp },
  github: { speaks: "sessions", ownApp, tokens: { lifetime: 28_800, refresh: "rotating", github: true } },
  gmail: {
    speaks: "modern",
    signedOut: "listing",
    ownApp,
    tokens: { lifetime: 3599, refresh: "lasting", refreshNeeds: ["access_type", "offline"] }
  },
  granola: { speaks: "sessions" },
  hubspot: { speaks: "sessions", ownApp },
  huggingface: { speaks: "modern", signedOut: "everything" },
  linear: { speaks: "sessions" },
  miro: { speaks: "sessions" },
  monday: { speaks: "modern" },
  notion: { speaks: "sessions", tokens: { lifetime: 28_800, refresh: "rotating" } },
  sentry: { speaks: "modern" },
  slack: { speaks: "sessions", ownApp, tokens: { lifetime: 43_200, refresh: "rotating", slack: true } },
  stripe: { speaks: "sessions" },
  supabase: { speaks: "modern", registersAs: "client_secret_post" },
  vercel: { speaks: "sessions" }
} satisfies Readonly<Record<string, ServiceBehavior>>

/** API keys the services document as an alternative to signing in, and the headers each has to arrive in. */
export const keyedServices = {
  atlassian: {
    template: "headers",
    values: { Authorization: `Basic ${btoa("someone@example.com:api-token")}` },
    behavior: { speaks: "sessions", key: { authorization: `Basic ${btoa("someone@example.com:api-token")}` } }
  },
  context7: {
    template: "headers",
    values: { CONTEXT7_API_KEY: "ctx7sk-key" },
    behavior: { speaks: "modern", key: { context7_api_key: "ctx7sk-key" } }
  },
  github: {
    template: "headers",
    values: { Authorization: "Bearer github_pat_key", "X-MCP-Toolsets": "repos,issues" },
    behavior: {
      speaks: "sessions",
      key: { authorization: "Bearer github_pat_key", "x-mcp-toolsets": "repos,issues" }
    }
  },
  linear: {
    template: "bearer",
    values: { token: "lin_api_key" },
    behavior: { speaks: "sessions", key: { authorization: "Bearer lin_api_key" } }
  },
  stripe: {
    template: "bearer",
    values: { token: "rk_test_key" },
    behavior: { speaks: "sessions", key: { authorization: "Bearer rk_test_key" } }
  }
} satisfies Readonly<
  Record<
    string,
    {
      readonly template: string
      readonly values: Readonly<Record<string, string>>
      readonly behavior: ServiceBehavior
    }
  >
>

/** Services that ask for no account at all. */
export const openServices = {
  deepwiki: { speaks: "modern", signedOut: "everything" },
  "microsoft-learn": { speaks: "modern", signedOut: "everything" }
} satisfies Readonly<Record<string, ServiceBehavior>>
