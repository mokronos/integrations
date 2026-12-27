import { Schema } from "effect"

const Domains = Schema.optional(Schema.Array(Schema.String))

/** The origins an MCP App view asks to reach, in `_meta.ui.csp`. */
export const ViewDomains = Schema.Struct({
  connectDomains: Domains,
  resourceDomains: Domains,
  frameDomains: Domains,
  baseUriDomains: Domains
})
export type ViewDomains = typeof ViewDomains.Type

/** Origins as CSP takes them: scheme and host only, nothing that could end the directive. */
const webOrigin = /^https?:\/\/[a-z0-9.*:-]+$/i
const connectOrigin = /^(?:https?|wss?):\/\/[a-z0-9.*:-]+$/i

const sources = (domains: ReadonlyArray<string> | undefined, origin = webOrigin): string =>
  (domains ?? []).filter((domain) => origin.test(domain)).join(" ")

/**
 * The extension's default policy, widened only by the domains the view
 * declared. A policy in the document itself can be tightened by the view's
 * own markup, never loosened.
 */
export const contentSecurityPolicy = (csp: ViewDomains | undefined): string =>
  [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${sources(csp?.resourceDomains)}`,
    `style-src 'unsafe-inline' ${sources(csp?.resourceDomains)}`,
    `img-src data: ${sources(csp?.resourceDomains)}`,
    `font-src data: ${sources(csp?.resourceDomains)}`,
    `media-src data: ${sources(csp?.resourceDomains)}`,
    `connect-src ${sources(csp?.connectDomains, connectOrigin) || "'none'"}`,
    `frame-src ${sources(csp?.frameDomains) || "'none'"}`,
    `base-uri ${sources(csp?.baseUriDomains) || "'none'"}`,
    "object-src 'none'"
  ].join("; ")
