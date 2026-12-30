import { Schema } from "effect"
import {
  Alias,
  ApprovalStatus,
  ConnectionName,
  ConnectionOwner,
  IntegrationSlug,
  onlyAccount,
  ProfileCapability,
  ToolName
} from "./vocabulary.ts"
import { Attachment, ToolReply } from "./attachment.ts"
import { OAuthSessionView } from "./oauth.ts"
import { ArgumentPattern } from "./argument-paths.ts"
import { InputQuestion } from "./input.ts"
import { GatewayError, InvalidInput } from "./errors.ts"

export const TenantId = Schema.String.pipe(Schema.brand("TenantId"))
export type TenantId = typeof TenantId.Type
/** A person the gateway acts for. Ids double as a segment of connection owners and tool addresses, hence the alphabet. */
export const SubjectId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)).pipe(Schema.brand("SubjectId"))
export type SubjectId = typeof SubjectId.Type
export const ProfileId = Schema.String.pipe(Schema.brand("ProfileId"))
export type ProfileId = typeof ProfileId.Type
export const ApiKeyId = Schema.String.pipe(Schema.brand("ApiKeyId"))
export type ApiKeyId = typeof ApiKeyId.Type
export const ApprovalId = Schema.String.pipe(Schema.brand("ApprovalId"))
export type ApprovalId = typeof ApprovalId.Type
export const ApprovalRuleId = Schema.String.pipe(Schema.brand("ApprovalRuleId"))
export type ApprovalRuleId = typeof ApprovalRuleId.Type
export const ApprovalDestinationId = Schema.String.pipe(Schema.brand("ApprovalDestinationId"))
export type ApprovalDestinationId = typeof ApprovalDestinationId.Type
export const ApprovalDeliveryId = Schema.String.pipe(Schema.brand("ApprovalDeliveryId"))
export type ApprovalDeliveryId = typeof ApprovalDeliveryId.Type
export const AuditId = Schema.String.pipe(Schema.brand("AuditId"))
export type AuditId = typeof AuditId.Type
export const OAuthApplicationId = Schema.String.pipe(Schema.brand("OAuthApplicationId"))
export type OAuthApplicationId = typeof OAuthApplicationId.Type
export const OAuthGrantId = Schema.String.pipe(Schema.brand("OAuthGrantId"))
export type OAuthGrantId = typeof OAuthGrantId.Type
/**
 * The caller's name for one call, the same on every retry of it, such as a
 * harness's run and tool-call ids. Printable ASCII, at most 255 characters.
 * A repeat gets the first call's outcome, or waits on its approval, instead of
 * running again, and is refused when it names another tool or other arguments.
 */
export const IdempotencyKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(255),
  Schema.isPattern(/^[\x21-\x7e]+$/)
).pipe(Schema.brand("IdempotencyKey"))
export type IdempotencyKey = typeof IdempotencyKey.Type

/**
 * A connection as policy names it. A user-owned reference without a subject is
 * a delegation template: it stands for "the calling user's own connection" and
 * resolves to a concrete one when an invocation names its subject.
 */
export const ConnectionRef = Schema.Union([
  Schema.Struct({ owner: Schema.Literal("org"), integration: IntegrationSlug, name: ConnectionName }),
  Schema.Struct({
    owner: Schema.Literal("user"),
    subject: Schema.optional(SubjectId),
    integration: IntegrationSlug,
    name: ConnectionName
  })
])
export type ConnectionRef = typeof ConnectionRef.Type
export const connectionSubject = (connection: ConnectionRef): SubjectId | undefined =>
  connection.owner === "user" ? connection.subject : undefined
export const isDelegationTemplate = (connection: ConnectionRef): boolean =>
  connection.owner === "user" && connection.subject === undefined
/** The owner key the integration host files this connection under. */
export const connectionOwner = (connection: ConnectionRef): ConnectionOwner =>
  connection.owner === "org" ? "org" : `user:${connection.subject ?? ""}`
export const userOwner = (subject: SubjectId): ConnectionOwner => `user:${subject}`
const userOwnerPrefix = "user:"
/** The reference for a connection the integration host holds. */
export const connectionRefOf = (
  owner: ConnectionOwner,
  integration: IntegrationSlug,
  name: ConnectionName
): ConnectionRef =>
  owner === "org"
    ? { owner: "org", integration, name }
    : { owner: "user", subject: SubjectId.make(owner.slice(userOwnerPrefix.length)), integration, name }
/** The connection a reference stands for when `subject` calls; none for a template and a caller that is no person. */
export const connectionFor = (connection: ConnectionRef, subject: SubjectId | undefined): ConnectionRef | undefined =>
  isDelegationTemplate(connection)
    ? subject === undefined
      ? undefined
      : connectionRefOf(userOwner(subject), connection.integration, connection.name)
    : connection
/** The template with the subject removed, which is how policy names a delegated tool. */
export const delegationTemplateOf = (connection: ConnectionRef): ConnectionRef =>
  connection.owner === "org"
    ? connection
    : { owner: "user", integration: connection.integration, name: connection.name }
/** How a profile names a connection the integration host holds: a person's own by its template. */
export const profileConnectionRef = (
  owner: ConnectionOwner,
  integration: IntegrationSlug,
  name: ConnectionName
): ConnectionRef => delegationTemplateOf(connectionRefOf(owner, integration, name))
export const connectionRefKey = (connection: ConnectionRef): string =>
  [connection.owner, connectionSubject(connection) ?? "", connection.integration, connection.name].join("\u0000")
export const sameConnectionRef = (left: ConnectionRef, right: ConnectionRef): boolean =>
  connectionRefKey(left) === connectionRefKey(right)
const utf8 = new TextEncoder()
const aliasJoiner = "__"
/** Subject ids come from an identity provider, so nothing about them is assumed. */
const aliasSubjectPart = (value: string): string =>
  Array.from(utf8.encode(value), (byte) =>
    (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39)
      ? String.fromCharCode(byte)
      : `_${byte.toString(16).padStart(2, "0")}`
  ).join("")
const aliasPrefix = (connection: ConnectionRef): ReadonlyArray<string> => {
  if (connection.owner === "org") return ["shared"]
  return connection.subject === undefined ? [] : ["user", aliasSubjectPart(connection.subject)]
}
/**
 * `<service>__<account>` for the caller's own account, `shared__` in front of
 * one everyone uses, and the bare service when everyone uses its only account.
 * How many parts there are tells the forms apart, so no two connections share
 * an alias.
 */
export const aliasForConnection = (connection: ConnectionRef): Alias =>
  Alias.make(
    connection.owner === "org" && connection.name === onlyAccount
      ? connection.integration
      : [...aliasPrefix(connection), connection.integration, connection.name].join(aliasJoiner)
  )

export const ApprovalMethod = Schema.Literals(["elicitation", "link", "none"])
export type ApprovalMethod = typeof ApprovalMethod.Type
/** How a profile treats one enabled tool. A tool that is off has no decision at all. */
export const ToolDecision = Schema.Literals(["allow", "require_approval"])
export type ToolDecision = typeof ToolDecision.Type

/** Minutes after a group's first call during which calls to the same tool join it; 0 turns grouping off. */
export const ApprovalGroupWindowMinutes = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 }))
export type ApprovalGroupWindowMinutes = typeof ApprovalGroupWindowMinutes.Type
export const defaultApprovalGroupWindowMinutes = 30

/** How long a call waits for a decision before it expires, at most a year. A profile with none waits until someone decides. */
export const ApprovalExpiryMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 525_600 }))
export type ApprovalExpiryMinutes = typeof ApprovalExpiryMinutes.Type
export const defaultApprovalExpiryMinutes = 1440

/** Who a profile may act for: anyone the invocation names, or only these people. */
export const ProfileSubjects = Schema.Union([Schema.Literal("any"), Schema.Array(SubjectId)])
export type ProfileSubjects = typeof ProfileSubjects.Type

/**
 * What a set of AI apps may do through the gateway: its tools, how each is
 * decided, and how approvals reach a human. Every app connects with its own
 * key or OAuth grant, so calls stay attributable and revocable one by one.
 */
export const Profile = Schema.Struct({
  id: ProfileId,
  tenantId: TenantId,
  name: Schema.String,
  capabilities: Schema.Array(ProfileCapability),
  approvalMethod: ApprovalMethod,
  approvalGroupWindowMinutes: ApprovalGroupWindowMinutes,
  /** Tools of newly connected services are enabled with their default decision. */
  includeNewTools: Schema.Boolean,
  approvalExpiryMinutes: Schema.NullOr(ApprovalExpiryMinutes),
  subjects: ProfileSubjects,
  createdAt: Schema.Date,
  revokedAt: Schema.NullOr(Schema.Date)
})
export type Profile = typeof Profile.Type
/** Whether a credential for `subject` may use the profile at all. */
export const profileActsFor = (profile: Profile, subject: SubjectId): boolean =>
  profile.subjects === "any" || profile.subjects.includes(subject)

/** Who a credential is to the gateway: the profile it acts as, and the person it acts for. */
export const CredentialIdentity = Schema.Struct({
  profile: Schema.Struct({ id: ProfileId, name: Schema.String }),
  credential: Schema.Struct({ kind: Schema.Literals(["key", "login"]), name: Schema.String }),
  subject: Schema.NullOr(SubjectId)
})
export type CredentialIdentity = typeof CredentialIdentity.Type

export const ApiKeyView = Schema.Struct({
  id: ApiKeyId,
  profileId: ProfileId,
  name: Schema.String,
  subject: Schema.NullOr(SubjectId),
  createdAt: Schema.Date,
  lastUsedAt: Schema.NullOr(Schema.Date),
  revokedAt: Schema.NullOr(Schema.Date)
})
export type ApiKeyView = typeof ApiKeyView.Type

export const ProfileTool = Schema.Struct({
  profileId: ProfileId,
  connection: ConnectionRef,
  tool: ToolName,
  decision: ToolDecision
})
export type ProfileTool = typeof ProfileTool.Type

/** The credential a call arrived with, and what the calling app said about itself. */
export const Caller = Schema.Struct({
  apiKeyId: Schema.NullOr(ApiKeyId),
  oauthGrantId: Schema.NullOr(OAuthGrantId),
  oauthApplicationId: Schema.NullOr(OAuthApplicationId),
  /** The key's or OAuth application's name when the call was made. */
  credentialName: Schema.NullOr(Schema.String),
  /** Self-reported, such as an MCP client's name and version. */
  agent: Schema.NullOr(Schema.String)
})
export type Caller = typeof Caller.Type

export const ApprovalDestination = Schema.Struct({
  id: ApprovalDestinationId,
  tenantId: TenantId,
  name: Schema.String,
  type: Schema.Literal("webhook"),
  url: Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+$/)),
  createdAt: Schema.Date
})
export type ApprovalDestination = typeof ApprovalDestination.Type
export const ApprovalDeliveryStatus = Schema.Literals(["pending", "retrying", "delivered", "failed"])
export type ApprovalDeliveryStatus = typeof ApprovalDeliveryStatus.Type
export const ApprovalDeliveryAttempt = Schema.Struct({
  id: ApprovalDeliveryId,
  approvalId: ApprovalId,
  destinationId: ApprovalDestinationId,
  destinationName: Schema.String,
  status: ApprovalDeliveryStatus,
  attempts: Schema.Number,
  nextAttemptAt: Schema.NullOr(Schema.Date),
  deliveredAt: Schema.NullOr(Schema.Date),
  lastError: Schema.NullOr(Schema.String)
})
export type ApprovalDeliveryAttempt = typeof ApprovalDeliveryAttempt.Type

export const PendingApproval = Schema.Struct({
  id: ApprovalId,
  groupId: ApprovalId,
  profileId: ProfileId,
  caller: Caller,
  alias: Schema.String,
  tool: ToolName,
  /** Who the call acts for, when the invocation named someone. */
  subject: Schema.NullOr(SubjectId),
  arguments: Schema.Json,
  /** What the approver ran instead of `arguments`, when they edited the call. */
  editedArguments: Schema.NullOr(Schema.Json),
  /** The caller's key for the call; a keyed call is never merged with another one. */
  idempotencyKey: Schema.NullOr(IdempotencyKey),
  status: ApprovalStatus,
  createdAt: Schema.Date,
  /** Null when the profile lets calls wait until someone decides. */
  expiresAt: Schema.NullOr(Schema.Date),
  decidedAt: Schema.NullOr(Schema.Date),
  decidedBy: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.Json),
  /** What the approved call returned beside its result. */
  attachments: Schema.Array(Attachment),
  /** The answer as an MCP server gave it, whether the call succeeded or failed. */
  reply: Schema.optional(ToolReply),
  /** Why the call failed or was denied, as a person reads it. */
  error: Schema.NullOr(Schema.String),
  /** The failure behind `error` when the approved call failed, with its hint and fields. */
  failure: Schema.NullOr(GatewayError),
  /** What the approved call asked its caller and still waits to hear; the answer finishes this approval. */
  question: Schema.NullOr(InputQuestion),
  collectedAt: Schema.NullOr(Schema.Date)
})
export type PendingApproval = typeof PendingApproval.Type
export const ListedApproval = Schema.Struct({
  ...PendingApproval.fields,
  deliveries: Schema.Array(ApprovalDeliveryAttempt)
})
export type ListedApproval = typeof ListedApproval.Type
export const ApprovalRule = Schema.Struct({
  id: ApprovalRuleId,
  profileId: ProfileId,
  connection: ConnectionRef,
  tool: ToolName,
  ...ArgumentPattern.fields,
  createdAt: Schema.Date,
  createdBy: Schema.NullOr(Schema.String)
})
export type ApprovalRule = typeof ApprovalRule.Type
export const ApprovalVerdict = Schema.Literals(["approve", "deny"])
export type ApprovalVerdict = typeof ApprovalVerdict.Type
export const DecidedApproval = Schema.Union([
  Schema.Struct({ id: ApprovalId, status: Schema.Literal("decided"), approval: PendingApproval }),
  /** `error` is `failure`'s message. */
  Schema.Struct({ id: ApprovalId, status: Schema.Literal("refused"), error: Schema.String, failure: GatewayError })
])
export type DecidedApproval = typeof DecidedApproval.Type

/** What changed, so a dashboard knows which of its views to reload. */
export const GatewayResource = Schema.Literals([
  "approvals",
  "audit",
  "profiles",
  "approval-destinations",
  "integrations"
])
export type GatewayResource = typeof GatewayResource.Type
export const GatewayEvent = Schema.Union([
  Schema.TaggedStruct("Connected", {}),
  Schema.TaggedStruct("Heartbeat", {}),
  /** `ids` names the records that changed when they are known, such as the approvals a decision touched. */
  Schema.TaggedStruct("Changed", { resource: GatewayResource, ids: Schema.optional(Schema.Array(Schema.String)) })
])
export type GatewayEvent = typeof GatewayEvent.Type
export const AppSessionId = Schema.String.pipe(Schema.brand("AppSessionId"))
export type AppSessionId = typeof AppSessionId.Type

/**
 * Where a human opens the MCP App a call's result renders in, for a caller
 * with no host of its own, such as the `i` CLI. Only a person signed in to the
 * dashboard can open it; the key that made the call cannot.
 */
export const AppSessionLink = Schema.Struct({
  session: AppSessionId,
  /** The dashboard page that hosts the view; absent when the gateway knows no dashboard URL. */
  url: Schema.optional(Schema.String),
  resourceUri: Schema.String
})
export type AppSessionLink = typeof AppSessionLink.Type

/** What a view asked to put in front of the model, as MCP Apps' `ui/update-model-context` carries it. */
export const AppContext = Schema.Struct({
  content: Schema.optional(Schema.Array(Schema.Json)),
  structuredContent: Schema.optional(Schema.Json)
})
export type AppContext = typeof AppContext.Type

/** A message a view asked to send the agent, as `ui/message` carries it. */
export const AppMessage = Schema.Struct({
  role: Schema.Literal("user"),
  content: Schema.Array(Schema.Json),
  sentAt: Schema.Date
})
export type AppMessage = typeof AppMessage.Type

/** One rendering of a tool's result in its MCP App, hosted by the dashboard for a person. */
export const AppSession = Schema.Struct({
  id: AppSessionId,
  profileId: ProfileId,
  alias: Alias,
  tool: ToolName,
  arguments: Schema.Json,
  /** The tool's result as MCP carries it, handed to the view. */
  result: Schema.Json,
  resourceUri: Schema.String,
  createdAt: Schema.Date,
  expiresAt: Schema.Date,
  context: Schema.NullOr(AppContext),
  messages: Schema.Array(AppMessage)
})
export type AppSession = typeof AppSession.Type

/** What the agent that made the call may read back: what the view told it. */
export const AppSessionNotes = Schema.Struct({
  session: AppSessionId,
  context: Schema.NullOr(AppContext),
  messages: Schema.Array(AppMessage)
})
export type AppSessionNotes = typeof AppSessionNotes.Type

export const InvocationSucceeded = Schema.Struct({
  status: Schema.Literal("succeeded"),
  result: Schema.Json,
  /** Media, files and resources the tool returned beside its result. */
  attachments: Schema.optional(Schema.Array(Attachment)),
  /** The answer as an MCP server gave it; absent for every other kind of tool. */
  reply: Schema.optional(ToolReply),
  /** The MCP App its result renders in, for a human to open. */
  app: Schema.optional(AppSessionLink)
})
export type InvocationSucceeded = typeof InvocationSucceeded.Type
export const InvocationPending = Schema.Struct({
  status: Schema.Literal("pending"),
  approvalId: ApprovalId,
  /** Null when the call waits until someone decides. */
  expiresAt: Schema.NullOr(Schema.Date),
  approvalUrl: Schema.optional(Schema.String)
})
export type InvocationPending = typeof InvocationPending.Type
export const InvocationDenied = Schema.Struct({ status: Schema.Literal("denied"), reason: Schema.String })
export type InvocationDenied = typeof InvocationDenied.Type
export const InvocationFailed = Schema.Struct({
  status: Schema.Literal("failed"),
  message: Schema.String,
  error: Schema.optional(GatewayError),
  /** What an MCP server answered along with saying the call failed. */
  reply: Schema.optional(ToolReply)
})
export type InvocationFailed = typeof InvocationFailed.Type
/** The longest a read of an approval is held open for its decision. */
export const longestApprovalWaitSeconds = 50

export const InvocationInvalid = Schema.Struct({ status: Schema.Literal("invalid"), error: InvalidInput })
export type InvocationInvalid = typeof InvocationInvalid.Type
/**
 * The call needs a human to authorize the integration first: a delegated
 * tool's user who has not connected yet, or a connection the provider wants
 * more scopes on. The flow is started and waits for their browser.
 */
export const InvocationAuthorizationRequired = Schema.Struct({
  status: Schema.Literal("authorization-required"),
  integration: IntegrationSlug,
  connection: ConnectionName,
  /** The person the flow is bound to; absent for a connection the organization holds. */
  subject: Schema.optional(SubjectId),
  /** The scopes the flow asks for, when the provider said the call needs more than the connection has. */
  scopes: Schema.optional(Schema.Array(Schema.String)),
  session: OAuthSessionView
})
export type InvocationAuthorizationRequired = typeof InvocationAuthorizationRequired.Type
/** The tool asked for input before it can finish: answer the requests and call again with the same arguments and `requestState`. */
export const InvocationInputRequired = Schema.Struct({
  status: Schema.Literal("input-required"),
  ...InputQuestion.fields
})
export type InvocationInputRequired = typeof InvocationInputRequired.Type
export const InvocationOutcome = Schema.Union([
  InvocationSucceeded,
  InvocationPending,
  InvocationDenied,
  InvocationFailed,
  InvocationInvalid,
  InvocationAuthorizationRequired,
  InvocationInputRequired
])
export type InvocationOutcome = typeof InvocationOutcome.Type
export const AuditOutcome = Schema.Literals(["succeeded", "failed", "denied", "pending"])
export type AuditOutcome = typeof AuditOutcome.Type
/** How a call that asked got to run: a human approved it once, approved it and saved the pattern, or a saved approval matched. */
export const AuditApproval = Schema.Literals(["approved", "approved_always", "saved_approval"])
export type AuditApproval = typeof AuditApproval.Type
export const AuditRecord = Schema.Struct({
  id: AuditId,
  profileId: Schema.NullOr(ProfileId),
  caller: Caller,
  authorizedBySubjectId: Schema.NullOr(SubjectId),
  alias: Schema.NullOr(Schema.String),
  tool: Schema.NullOr(ToolName),
  connection: Schema.NullOr(ConnectionRef),
  subject: Schema.NullOr(SubjectId),
  decision: Schema.NullOr(ToolDecision),
  approval: Schema.NullOr(AuditApproval),
  outcome: AuditOutcome,
  message: Schema.NullOr(Schema.String),
  /** The arguments on one short line; null once they are no longer kept. */
  argumentsPreview: Schema.NullOr(Schema.String),
  createdAt: Schema.Date
})
export type AuditRecord = typeof AuditRecord.Type

export const AuditedCall = Schema.Struct({
  ...AuditRecord.fields,
  /** What the call was made with; null once it is no longer kept. */
  arguments: Schema.NullOr(Schema.Json)
})
export type AuditedCall = typeof AuditedCall.Type

export const OAuthApplicationKind = Schema.Literals(["cimd", "dcr"])
export type OAuthApplicationKind = typeof OAuthApplicationKind.Type
export const OAuthGrantView = Schema.Struct({
  id: OAuthGrantId,
  applicationId: OAuthApplicationId,
  applicationKind: OAuthApplicationKind,
  applicationName: Schema.String,
  profileId: ProfileId,
  profileName: Schema.String,
  subjectId: SubjectId,
  subjectEmail: Schema.String,
  scope: Schema.Literal("mcp"),
  createdAt: Schema.Date,
  lastUsedAt: Schema.NullOr(Schema.Date),
  revokedAt: Schema.NullOr(Schema.Date)
})
export type OAuthGrantView = typeof OAuthGrantView.Type
export const OAuthConsentView = Schema.Struct({
  request: Schema.Struct({
    id: Schema.String,
    scope: Schema.Literal("mcp"),
    resource: Schema.String,
    /** Where the browser goes with the answer; a device that polls for it has none. */
    redirect: Schema.optional(
      Schema.Struct({
        hostname: Schema.String,
        /** The person's own computer, where any program can claim to be the application. */
        local: Schema.Boolean
      })
    )
  }),
  application: Schema.Struct({
    id: OAuthApplicationId,
    kind: OAuthApplicationKind,
    name: Schema.String,
    clientIdentifier: Schema.String
  }),
  profiles: Schema.Array(Profile)
})
export type OAuthConsentView = typeof OAuthConsentView.Type
export const OAuthConsentDecision = Schema.Union([
  Schema.Struct({ decision: Schema.Literal("deny") }),
  Schema.Struct({ decision: Schema.Literal("approve"), profileId: ProfileId })
])
export type OAuthConsentDecision = typeof OAuthConsentDecision.Type
export const ProfileToolInput = Schema.Struct({ connection: ConnectionRef, tool: ToolName, decision: ToolDecision })
export type ProfileToolInput = typeof ProfileToolInput.Type
export const ToolSnapshot = Schema.Struct({
  integration: IntegrationSlug,
  connection: ConnectionName,
  tool: ToolName,
  /** Stands for the tool's schemas; null when they were last looked at before fingerprints were kept. */
  fingerprint: Schema.NullOr(Schema.String),
  syncedAt: Schema.Date
})
export type ToolSnapshot = typeof ToolSnapshot.Type
export const DriftKind = Schema.Literals(["added", "removed", "changed"])
export type DriftKind = typeof DriftKind.Type
export const DriftEntry = Schema.Struct({
  kind: DriftKind,
  integration: IntegrationSlug,
  connection: ConnectionName,
  tool: ToolName
})
export type DriftEntry = typeof DriftEntry.Type
export const DriftReport = Schema.Struct({
  integration: Schema.String,
  entries: Schema.Array(DriftEntry),
  checkedAt: Schema.Date,
  baseline: Schema.Boolean,
  tools: Schema.Number
})
export type DriftReport = typeof DriftReport.Type

export const MaintenanceResult = Schema.Struct({
  expiredApprovals: Schema.Number,
  interruptedApprovals: Schema.Number,
  /** Keyed calls that never recorded an outcome, settled as unknown. */
  interruptedInvocations: Schema.Number,
  expiredInvocationKeys: Schema.Number,
  expiredAuditArguments: Schema.Number,
  deletedSessions: Schema.Number,
  expiredIdentityFlows: Schema.Number,
  expiredOAuthState: Schema.Number,
  expiredBlobs: Schema.Number,
  expiredAppSessions: Schema.Number
})
export type MaintenanceResult = typeof MaintenanceResult.Type
