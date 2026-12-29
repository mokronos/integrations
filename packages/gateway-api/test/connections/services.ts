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

/** Services that ask for no account at all. */
export const openServices = {
  deepwiki: { speaks: "modern", signedOut: "everything" },
  "microsoft-learn": { speaks: "modern", signedOut: "everything" }
} satisfies Readonly<Record<string, ServiceBehavior>>
