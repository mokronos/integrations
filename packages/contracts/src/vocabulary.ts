import { Schema } from "effect"

/** Separators are single and internal: two underscores join the parts of an alias, so no part may hold two. */
const Slug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:[_-][a-z0-9]+)*$/, {
    message: "use lowercase letters and digits, with single - or _ between them"
  })
)

export const IntegrationSlug = Slug.pipe(Schema.brand("IntegrationSlug"))
export type IntegrationSlug = typeof IntegrationSlug.Type

export const ConnectionName = Slug.pipe(Schema.brand("ConnectionName"))
export type ConnectionName = typeof ConnectionName.Type

/** The only account of a service without a login, which everyone uses. Its alias leaves it out. */
export const onlyAccount = ConnectionName.make("default")
/** The account of a person who has one and gave it no name. */
export const privateAccount = ConnectionName.make("private")

export const ToolName = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("ToolName"))
export type ToolName = typeof ToolName.Type

/** Who a connection belongs to: the organisation, or one person by subject id. */
export const ConnectionOwner = Schema.Union([
  Schema.Literal("org"),
  Schema.TemplateLiteral(["user:", Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/))])
])
export type ConnectionOwner = typeof ConnectionOwner.Type

/** Aliases begin the names of MCP tools, so they stay within the characters every model provider takes. */
export const Alias = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/)).pipe(Schema.brand("Alias"))
export type Alias = typeof Alias.Type

/** What a call is once it stopped waiting for a decision. */
export const DecidedApprovalStatus = Schema.Literals(["executing", "approved", "denied", "expired"])
export type DecidedApprovalStatus = typeof DecidedApprovalStatus.Type
export const ApprovalStatus = Schema.Literals(["pending", ...DecidedApprovalStatus.literals])
export type ApprovalStatus = typeof ApprovalStatus.Type

export const ParameterLocation = Schema.Literals(["path", "query", "header", "cookie", "body"])
export type ParameterLocation = typeof ParameterLocation.Type

export const HttpMethod = Schema.Literals(["get", "put", "post", "delete", "patch", "head", "options", "trace"])
export type HttpMethod = typeof HttpMethod.Type

export const ProfileCapability = Schema.Literals(["provision_connections", "administer_gateway"])
export type ProfileCapability = typeof ProfileCapability.Type
